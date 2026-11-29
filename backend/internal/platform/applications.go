package platform

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/customer-fabric/customer-fabric/backend/internal/identity"
)

const operatorApplicationsPath = "/v1/operator/applications"

// applicationScopes are the scopes an application may be registered for (ADR 0012).
var applicationScopes = []string{"openid", "offline_access", "email", "profile.read", "profile.write"}

var clientID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$`)

// Application is a registered OAuth client as operators see it.
type Application struct {
	ClientID     string   `json:"client_id"`
	Name         string   `json:"name"`
	Type         string   `json:"type"`
	RedirectURIs []string `json:"redirect_uris"`
	// PostLogoutRedirectURIs are where the application may send a customer after an OIDC logout.
	PostLogoutRedirectURIs []string `json:"post_logout_redirect_uris"`
	Scopes                 []string `json:"scopes"`
	// AccessTokenLifetime and RefreshTokenLifetime are seconds; absent means the provider's default.
	AccessTokenLifetime  *int      `json:"access_token_lifetime,omitempty"`
	RefreshTokenLifetime *int      `json:"refresh_token_lifetime,omitempty"`
	CreatedAt            time.Time `json:"created_at"`
	// ClientSecret is returned once: when a confidential application is registered or its secret rotated.
	ClientSecret string `json:"client_secret,omitempty"`
}

type applicationRequest struct {
	Name                   string   `json:"name"`
	Type                   string   `json:"type"`
	RedirectURIs           []string `json:"redirect_uris"`
	PostLogoutRedirectURIs []string `json:"post_logout_redirect_uris"`
	Scopes                 []string `json:"scopes"`
	AccessTokenLifetime    *int     `json:"access_token_lifetime"`
	RefreshTokenLifetime   *int     `json:"refresh_token_lifetime"`
}

// Token lifetime bounds, in seconds. Access tokens are verified locally and cannot be revoked before they
// expire (ADR 0012), so an application may shorten them but never exceed the provider's hour; refresh
// tokens never exceed the provider's 30 days either.
const (
	minAccessTokenLifetime  = 5 * 60
	maxAccessTokenLifetime  = 60 * 60
	minRefreshTokenLifetime = 60 * 60
	maxRefreshTokenLifetime = 30 * 24 * 60 * 60
)

// exactURI accepts an absolute https URI, or http on a loopback address, without credentials or a fragment.
// Any "#" is refused, even an empty fragment, as Hydra does.
func exactURI(raw string) bool {
	u, err := url.Parse(raw)
	loopback := u != nil && u.Scheme == "http" && (u.Hostname() == "127.0.0.1" || u.Hostname() == "localhost" || u.Hostname() == "::1")
	return err == nil && len(raw) <= 512 && !strings.Contains(raw, "#") && u.User == nil && u.Host != "" && (u.Scheme == "https" || loopback)
}

// sameOrigin reports whether raw shares scheme, host and port with one of the redirect URIs, which Hydra
// requires of a post-logout redirect URI.
func sameOrigin(raw string, redirects []string) bool {
	u, err := url.Parse(raw)
	if err != nil {
		return false
	}
	return slices.ContainsFunc(redirects, func(r string) bool {
		v, err := url.Parse(r)
		return err == nil && v.Scheme == u.Scheme && v.Hostname() == u.Hostname() && v.Port() == u.Port()
	})
}

// validate enforces the registration policy: a name, a public (PKCE) or confidential client, at most ten
// exact redirect URIs and at most ten exact post-logout redirect URIs that use https or a loopback http
// address, and known scopes including openid.
func (req applicationRequest) validate() error {
	if strings.TrimSpace(req.Name) == "" || len(req.Name) > 100 {
		return fmt.Errorf("name is required and at most 100 characters")
	}
	if req.Type != "public" && req.Type != "confidential" {
		return fmt.Errorf("type must be public (PKCE) or confidential")
	}
	if len(req.RedirectURIs) == 0 || len(req.RedirectURIs) > 10 {
		return fmt.Errorf("redirect_uris lists between 1 and 10 exact URIs")
	}
	for _, raw := range req.RedirectURIs {
		if !exactURI(raw) {
			return fmt.Errorf("each redirect URI must be an absolute https URI, or http on a loopback address, without a fragment")
		}
	}
	if len(req.PostLogoutRedirectURIs) > 10 {
		return fmt.Errorf("post_logout_redirect_uris lists at most 10 exact URIs")
	}
	for _, raw := range req.PostLogoutRedirectURIs {
		if !exactURI(raw) {
			return fmt.Errorf("each post-logout redirect URI must be an absolute https URI, or http on a loopback address, without a fragment")
		}
		if !sameOrigin(raw, req.RedirectURIs) {
			return fmt.Errorf("each post-logout redirect URI must share scheme, host and port with a redirect URI")
		}
	}
	if !slices.Contains(req.Scopes, "openid") {
		return fmt.Errorf("scopes must include openid")
	}
	if l := req.AccessTokenLifetime; l != nil && (*l < minAccessTokenLifetime || *l > maxAccessTokenLifetime) {
		return fmt.Errorf("access_token_lifetime is between %d and %d seconds", minAccessTokenLifetime, maxAccessTokenLifetime)
	}
	if l := req.RefreshTokenLifetime; l != nil {
		if !slices.Contains(req.Scopes, "offline_access") {
			return fmt.Errorf("refresh_token_lifetime needs the offline_access scope")
		}
		if *l < minRefreshTokenLifetime || *l > maxRefreshTokenLifetime {
			return fmt.Errorf("refresh_token_lifetime is between %d and %d seconds", minRefreshTokenLifetime, maxRefreshTokenLifetime)
		}
	}
	for _, s := range req.Scopes {
		if !slices.Contains(applicationScopes, s) {
			return fmt.Errorf("scopes are limited to %s", strings.Join(applicationScopes, ", "))
		}
	}
	return nil
}

type hydraClient struct {
	ClientID        string    `json:"client_id,omitempty"`
	ClientName      string    `json:"client_name"`
	ClientSecret    string    `json:"client_secret,omitempty"`
	RedirectURIs    []string  `json:"redirect_uris"`
	PostLogout      []string  `json:"post_logout_redirect_uris"`
	GrantTypes      []string  `json:"grant_types"`
	ResponseTypes   []string  `json:"response_types"`
	Scope           string    `json:"scope"`
	Audience        []string  `json:"audience"`
	TokenAuthMethod string    `json:"token_endpoint_auth_method"`
	CreatedAt       time.Time `json:"created_at,omitempty"`
	// Per-client lifespans, as Go duration strings. Each Customer Fabric lifetime sets the authorization
	// code grant's and the refresh grant's lifespan alike.
	CodeAccess     *string `json:"authorization_code_grant_access_token_lifespan,omitempty"`
	RefreshAccess  *string `json:"refresh_token_grant_access_token_lifespan,omitempty"`
	CodeRefresh    *string `json:"authorization_code_grant_refresh_token_lifespan,omitempty"`
	RefreshRefresh *string `json:"refresh_token_grant_refresh_token_lifespan,omitempty"`
}

// lifespan renders seconds as a provider duration; nil stays nil, meaning the default.
func lifespan(seconds *int) *string {
	if seconds == nil {
		return nil
	}
	d := (time.Duration(*seconds) * time.Second).String()
	return &d
}

// lifetime reads a provider duration back as seconds; nil or unreadable means the default.
func lifetime(d *string) *int {
	if d == nil {
		return nil
	}
	parsed, err := time.ParseDuration(*d)
	if err != nil || parsed <= 0 {
		return nil
	}
	s := int(parsed / time.Second)
	return &s
}

func applicationFrom(c hydraClient) Application {
	kind := "confidential"
	if c.TokenAuthMethod == "none" {
		kind = "public"
	}
	postLogout := c.PostLogout
	if postLogout == nil {
		postLogout = []string{}
	}
	return Application{ClientID: c.ClientID, Name: c.ClientName, Type: kind, RedirectURIs: c.RedirectURIs, PostLogoutRedirectURIs: postLogout,
		Scopes: strings.Fields(c.Scope), CreatedAt: c.CreatedAt, ClientSecret: c.ClientSecret,
		AccessTokenLifetime: lifetime(c.CodeAccess), RefreshTokenLifetime: lifetime(c.CodeRefresh)}
}

// hydra calls Hydra's admin API.
func (a *API) hydra(r *http.Request, method, path string, body, out any) (int, error) {
	var payload io.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		payload = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(r.Context(), method, strings.TrimSuffix(a.Config.HydraAdminURL, "/")+path, payload)
	if err != nil {
		return 0, err
	}
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	client := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{Proxy: nil},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Do(req)
	if err != nil {
		return 0, err
	}
	defer res.Body.Close()
	if out != nil && res.StatusCode < 300 {
		err = json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(out)
	}
	return res.StatusCode, err
}

// client builds the Hydra client a validated request registers: authorization code, plus refresh tokens
// when offline_access is granted; a public client authenticates with PKCE only.
func (req applicationRequest) client() hydraClient {
	postLogout := req.PostLogoutRedirectURIs
	if postLogout == nil {
		postLogout = []string{}
	}
	c := hydraClient{ClientName: strings.TrimSpace(req.Name), RedirectURIs: req.RedirectURIs, PostLogout: postLogout, GrantTypes: []string{"authorization_code"},
		ResponseTypes: []string{"code"}, Scope: strings.Join(req.Scopes, " "), Audience: []string{"customer-fabric-api"}, TokenAuthMethod: "client_secret_basic"}
	if slices.Contains(req.Scopes, "offline_access") {
		c.GrantTypes = append(c.GrantTypes, "refresh_token")
	}
	if req.Type == "public" {
		c.TokenAuthMethod = "none"
	}
	c.CodeAccess, c.RefreshAccess = lifespan(req.AccessTokenLifetime), lifespan(req.AccessTokenLifetime)
	c.CodeRefresh, c.RefreshRefresh = lifespan(req.RefreshTokenLifetime), lifespan(req.RefreshTokenLifetime)
	return c
}

// newClientSecret is a confidential client's secret: 32 random bytes, base64url encoded.
func newClientSecret() (string, error) {
	var b [32]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b[:]), nil
}

// serveApplications registers, lists, updates, rotates and deletes OAuth applications for operators with
// application_admin. An update replaces the name, redirect URIs and scopes but never the client type or
// secret; a rotation replaces a confidential client's secret, returned once, and the old secret stops
// working at once.
func (a *API) serveApplications(w http.ResponseWriter, r *http.Request) {
	if a.Config.HydraAdminURL == "" {
		writeProblem(w, problem(404, "Not found", "OAuth applications are not configured."))
		return
	}
	id := strings.TrimPrefix(strings.TrimPrefix(r.URL.Path, operatorApplicationsPath), "/")
	methods := []string{http.MethodGet, http.MethodPost}
	rotate := false
	if id != "" {
		methods = []string{http.MethodPut, http.MethodDelete}
		if before, ok := strings.CutSuffix(id, "/secret"); ok {
			id, rotate, methods = before, true, []string{http.MethodPost}
		}
		if !clientID.MatchString(id) {
			writeProblem(w, problem(404, "Not found", "Unknown API resource."))
			return
		}
	}
	// Registered clients and their redirect URIs are administrative data, so reading them needs the role too.
	if !allow(w, r, methods...) || !a.authorizeConsent(w, r, identity.RoleApplicationAdmin) {
		return
	}
	if r.URL.RawQuery != "" {
		writeProblem(w, problem(400, "Invalid query", "This resource does not accept query parameters."))
		return
	}
	unavailable := func() {
		writeProblem(w, problem(503, "Authorization service unavailable", "The OAuth provider could not be reached."))
	}
	if r.Method == http.MethodPut || rotate {
		a.changeApplication(w, r, id, rotate, unavailable)
		return
	}
	switch r.Method {
	case http.MethodGet:
		var clients []hydraClient
		if status, err := a.hydra(r, http.MethodGet, "/admin/clients?page_size=500", nil, &clients); err != nil || status != http.StatusOK {
			unavailable()
			return
		}
		items := make([]Application, 0, len(clients))
		for _, c := range clients {
			c.ClientSecret = ""
			items = append(items, applicationFrom(c))
		}
		writeJSON(w, 200, map[string]any{"items": items})
	case http.MethodDelete:
		status, err := a.hydra(r, http.MethodDelete, "/admin/clients/"+url.PathEscape(id), nil, nil)
		switch {
		case err != nil || status >= 500:
			unavailable()
		case status == http.StatusNotFound:
			writeProblem(w, problem(404, "Not found", "Unknown application."))
		default:
			w.WriteHeader(http.StatusNoContent)
		}
	default:
		var req applicationRequest
		if !decodeJSON(w, r, &req) {
			return
		}
		if err := req.validate(); err != nil {
			writeProblem(w, problem(422, "Invalid application", err.Error()))
			return
		}
		var created hydraClient
		if status, err := a.hydra(r, http.MethodPost, "/admin/clients", req.client(), &created); err != nil || status != http.StatusCreated {
			unavailable()
			return
		}
		writeJSON(w, 201, applicationFrom(created))
	}
}

// changeApplication updates an application's registration or rotates its secret with a JSON Patch, so
// each touches only the fields it owns: a rotation replaces only the secret and an update only the name,
// redirect URIs, scopes and grants. Neither can undo the other, and Hydra settings Customer Fabric does
// not manage survive. Hydra's patch allows only add, remove and replace, so nothing pins the client
// between the read and the patch; clients using an authentication method Customer Fabric does not
// register are managed elsewhere and refused when read.
func (a *API) changeApplication(w http.ResponseWriter, r *http.Request, id string, rotate bool, unavailable func()) {
	path := "/admin/clients/" + url.PathEscape(id)
	var current hydraClient
	status, err := a.hydra(r, http.MethodGet, path, nil, &current)
	switch {
	case err != nil || status >= 500:
		unavailable()
		return
	case status == http.StatusNotFound:
		writeProblem(w, problem(404, "Not found", "Unknown application."))
		return
	case status != http.StatusOK:
		unavailable()
		return
	}
	if current.TokenAuthMethod != "client_secret_basic" && current.TokenAuthMethod != "none" {
		writeProblem(w, problem(409, "Application managed elsewhere", "This client uses an authentication method Customer Fabric does not register."))
		return
	}
	existing := applicationFrom(current)
	type op struct {
		Op    string `json:"op"`
		Path  string `json:"path"`
		Value any    `json:"value"`
	}
	var ops []op
	secret := ""
	if rotate {
		if n, _ := io.ReadFull(http.MaxBytesReader(w, r.Body, 1), make([]byte, 1)); n > 0 {
			writeProblem(w, problem(400, "Invalid request", "A secret rotation takes no request body."))
			return
		}
		if existing.Type != "confidential" {
			writeProblem(w, problem(409, "Not a confidential application", "Public applications use PKCE and have no secret."))
			return
		}
		if secret, err = newClientSecret(); err != nil {
			fail(w, err)
			return
		}
		ops = append(ops, op{"replace", "/client_secret", secret})
	} else {
		// An update replaces the whole registration, so every field is required.
		var req applicationRequest
		if !decodeJSON(w, r, &req) {
			return
		}
		if req.Type != existing.Type {
			writeProblem(w, problem(422, "Invalid application", "type cannot change; register a new application instead"))
			return
		}
		if err := req.validate(); err != nil {
			writeProblem(w, problem(422, "Invalid application", err.Error()))
			return
		}
		c := req.client()
		ops = append(ops, op{"replace", "/client_name", c.ClientName}, op{"replace", "/redirect_uris", c.RedirectURIs},
			op{"replace", "/post_logout_redirect_uris", c.PostLogout},
			op{"replace", "/scope", c.Scope}, op{"replace", "/grant_types", c.GrantTypes},
			// A lifetime the update omits returns to the provider's default.
			op{"replace", "/authorization_code_grant_access_token_lifespan", c.CodeAccess},
			op{"replace", "/refresh_token_grant_access_token_lifespan", c.RefreshAccess},
			op{"replace", "/authorization_code_grant_refresh_token_lifespan", c.CodeRefresh},
			op{"replace", "/refresh_token_grant_refresh_token_lifespan", c.RefreshRefresh})
	}
	var updated hydraClient
	status, err = a.hydra(r, http.MethodPatch, path, ops, &updated)
	switch {
	case err == nil && status == http.StatusOK:
	case status == http.StatusNotFound:
		writeProblem(w, problem(404, "Not found", "Unknown application."))
		return
	default:
		// Customer Fabric validated the change first, so any other answer is the provider's failure.
		unavailable()
		return
	}
	app := applicationFrom(updated)
	// Hydra's patch response may report the time of the change; the registration time is the stored one.
	app.CreatedAt, app.ClientSecret = current.CreatedAt, secret
	writeJSON(w, 200, app)
}
