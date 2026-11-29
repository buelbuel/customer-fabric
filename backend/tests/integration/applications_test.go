package integration

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/customer-fabric/customer-fabric/backend/internal/platform"
)

// fakeHydra is a minimal Hydra admin API: clients by ID, patched with JSON Patch replace operations,
// where replacing client_secret replaces the stored secret. Like Hydra v26, any op other than add,
// remove or replace fails the whole patch with 500. Like Hydra, a patched client is
// reported with a fresh created_at. It records the last patch so tests see exactly what was sent.
type fakeHydra struct {
	mu        sync.Mutex
	clients   map[string]map[string]any
	secrets   map[string]string
	lastPatch []map[string]any
	next      int
}

func newFakeHydra(t *testing.T) (*fakeHydra, string) {
	f := &fakeHydra{clients: map[string]map[string]any{}, secrets: map[string]string{}}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		id := strings.TrimPrefix(r.URL.Path, "/admin/clients/")
		raw, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		public := func(c map[string]any) map[string]any {
			out := map[string]any{}
			for k, v := range c {
				if k != "client_secret" {
					out[k] = v
				}
			}
			return out
		}
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/admin/clients":
			f.next++
			id := "app-" + string(rune('a'+f.next))
			body["client_id"], body["created_at"] = id, "2026-11-29T00:00:00Z"
			if s, _ := body["client_secret"].(string); s == "" && body["token_endpoint_auth_method"] != "none" {
				body["client_secret"] = "generated-" + id
			}
			f.secrets[id], _ = body["client_secret"].(string)
			f.clients[id] = public(body)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(body)
		case r.Method == http.MethodGet && r.URL.Path == "/admin/clients":
			list := []map[string]any{}
			for _, c := range f.clients {
				list = append(list, c)
			}
			_ = json.NewEncoder(w).Encode(list)
		case f.clients[id] == nil:
			w.WriteHeader(http.StatusNotFound)
		case r.Method == http.MethodGet:
			_ = json.NewEncoder(w).Encode(f.clients[id])
		case r.Method == http.MethodPatch:
			var ops []map[string]any
			_ = json.Unmarshal(raw, &ops)
			f.lastPatch = ops
			next := public(f.clients[id])
			for _, op := range ops {
				if op["op"] != "add" && op["op"] != "remove" && op["op"] != "replace" {
					w.WriteHeader(http.StatusInternalServerError)
					return
				}
			}
			for _, op := range ops {
				field := strings.TrimPrefix(op["path"].(string), "/")
				switch op["op"] {
				case "replace":
					if field == "client_secret" {
						f.secrets[id] = op["value"].(string)
					} else {
						next[field] = op["value"]
					}
				}
			}
			f.clients[id] = next
			reported := public(next)
			reported["created_at"] = "2030-01-01T00:00:00Z"
			_ = json.NewEncoder(w).Encode(reported)
		default:
			w.WriteHeader(http.StatusMethodNotAllowed)
		}
	}))
	t.Cleanup(srv.Close)
	return f, srv.URL
}

func (f *fakeHydra) state(id string) (map[string]any, string, []map[string]any) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.clients[id], f.secrets[id], f.lastPatch
}

// add stores a client registered outside Customer Fabric.
func (f *fakeHydra) add(id string, client map[string]any) {
	f.mu.Lock()
	defer f.mu.Unlock()
	client["client_id"] = id
	f.clients[id] = client
}

// patched reports the fields a patch replaced.
func patched(ops []map[string]any) (fields []string) {
	for _, op := range ops {
		fields = append(fields, op["op"].(string)+" "+op["path"].(string))
	}
	return fields
}

// Application administrators update a registration and rotate a confidential client's secret. An
// update replaces name, redirect URIs and scopes but never the type or the secret; a rotation returns
// the new secret once. Both need application_admin, are audited without the secret, and are refused
// for unknown, public or malformed requests.
func TestApplicationsUpdateAndRotateSecrets(t *testing.T) {
	s := consentSetup(t)
	issuer := newRolesIssuer(t, "application_admin")
	hydra, hydraURL := newFakeHydra(t)
	h, err := platform.NewAPI(platform.Store{Pool: s.pool}, platform.Config{Mode: "development", OperatorKratosPublicURL: issuer.url,
		KratosPublicURL: "http://customer-kratos.invalid:4433", HydraAdminURL: hydraURL, Tokens: map[string]string{"console": tokenA, "importer": tokenB}})
	if err != nil {
		t.Fatal(err)
	}
	const apps = "/v1/operator/applications"
	decode := func(w *httptest.ResponseRecorder) platform.Application {
		t.Helper()
		var a platform.Application
		if err := json.Unmarshal(w.Body.Bytes(), &a); err != nil {
			t.Fatal(err)
		}
		return a
	}
	expect := func(w *httptest.ResponseRecorder, status int) *httptest.ResponseRecorder {
		t.Helper()
		if w.Code != status {
			t.Fatalf("got %d, want %d: %s", w.Code, status, w.Body.String())
		}
		return w
	}
	shop := decode(expect(operatorSession(h, "POST", apps, `{"name":"Synthetic shop","type":"confidential","redirect_uris":["https://shop.example.test/cb"],"post_logout_redirect_uris":["https://shop.example.test/bye"],"scopes":["openid","profile.read"]}`), 201))
	spa := decode(expect(operatorSession(h, "POST", apps, `{"name":"Synthetic SPA","type":"public","redirect_uris":["http://127.0.0.1:5173/cb"],"scopes":["openid"]}`), 201))
	if shop.ClientSecret == "" || len(shop.PostLogoutRedirectURIs) != 1 || shop.PostLogoutRedirectURIs[0] != "https://shop.example.test/bye" {
		t.Fatalf("registration %+v", shop)
	}
	if spa.PostLogoutRedirectURIs == nil || len(spa.PostLogoutRedirectURIs) != 0 {
		t.Fatalf("an application without post-logout URIs must list none: %+v", spa)
	}

	// The update replaces the registration; offline_access adds refresh tokens. No secret is sent or returned.
	updated := decode(expect(operatorSession(h, "PUT", apps+"/"+shop.ClientID,
		`{"name":"Synthetic shop EU","type":"confidential","redirect_uris":["https://shop.example.test/cb","https://shop.example.test/cb2"],"post_logout_redirect_uris":["https://shop.example.test/signed-out"],"scopes":["openid","profile.read","offline_access"]}`), 200))
	if updated.Name != "Synthetic shop EU" || len(updated.RedirectURIs) != 2 || updated.ClientSecret != "" || updated.ClientID != shop.ClientID ||
		!updated.CreatedAt.Equal(shop.CreatedAt) {
		t.Fatalf("updated %+v", updated)
	}
	client, secret, ops := hydra.state(shop.ClientID)
	if fields := patched(ops); strings.Join(fields, ",") != "replace /client_name,replace /redirect_uris,replace /post_logout_redirect_uris,replace /scope,replace /grant_types,"+
		"replace /authorization_code_grant_access_token_lifespan,replace /refresh_token_grant_access_token_lifespan,"+
		"replace /authorization_code_grant_refresh_token_lifespan,replace /refresh_token_grant_refresh_token_lifespan" || secret != shop.ClientSecret {
		t.Fatalf("an update patched %v, secret kept %v", fields, secret == shop.ClientSecret)
	}
	if updated.PostLogoutRedirectURIs[0] != "https://shop.example.test/signed-out" {
		t.Fatalf("post-logout URIs %v", updated.PostLogoutRedirectURIs)
	}
	if grants, _ := json.Marshal(client["grant_types"]); string(grants) != `["authorization_code","refresh_token"]` || client["audience"] == nil {
		t.Fatalf("updated client %v", client)
	}
	// Refused updates leave the registration alone.
	for _, c := range []struct {
		path, body string
		status     int
	}{
		{apps + "/" + shop.ClientID, `{"name":"Shop","type":"public","redirect_uris":["https://shop.example.test/cb"],"scopes":["openid"]}`, 422},
		{apps + "/" + shop.ClientID, `{"name":"Shop","type":"confidential","redirect_uris":["http://shop.example.test/cb"],"scopes":["openid"]}`, 422},
		{apps + "/" + shop.ClientID, `{"name":"Shop","type":"confidential","redirect_uris":["https://shop.example.test/cb"]}`, 422},
		{apps + "/" + shop.ClientID, `{"name":"Shop","type":"confidential","redirect_uris":["https://shop.example.test/cb"],"post_logout_redirect_uris":["https://shop.example.test/bye#x"],"scopes":["openid"]}`, 422},
		{apps + "/" + shop.ClientID, `{"name":"Shop","type":"confidential","redirect_uris":["https://shop.example.test/cb#"],"scopes":["openid"]}`, 422},
		{apps + "/" + shop.ClientID, `{"name":"Shop","type":"confidential","redirect_uris":["https://shop.example.test/cb"],"post_logout_redirect_uris":["https://www.example.test/bye"],"scopes":["openid"]}`, 422},
		{apps + "/" + shop.ClientID, `{"name":"Shop","type":"confidential","redirect_uris":["https://shop.example.test/cb"],"post_logout_redirect_uris":["https://shop.example.test:8443/bye"],"scopes":["openid"]}`, 422},
		{apps + "/" + shop.ClientID, `{"name":"Shop","type":"confidential","redirect_uris":["http://127.0.0.1:5173/cb"],"post_logout_redirect_uris":["http://localhost:5173/bye"],"scopes":["openid"]}`, 422},
		{apps + "/" + shop.ClientID, `{"name":"Shop","type":"confidential","redirect_uris":["https://shop.example.test/cb"],"post_logout_redirect_uris":["http://shop.example.test/bye"],"scopes":["openid"]}`, 422},
		{apps + "/" + shop.ClientID, `{"name":"Shop","type":"confidential","redirect_uris":["https://shop.example.test/cb"],"post_logout_redirect_uris":["https://u:p@shop.example.test/bye"],"scopes":["openid"]}`, 422},
		{apps + "/" + shop.ClientID, `{"name":"Shop","type":"confidential","redirect_uris":["https://shop.example.test/cb"],"post_logout_redirect_uris":["https://shop.example.test/1","https://shop.example.test/2","https://shop.example.test/3","https://shop.example.test/4","https://shop.example.test/5","https://shop.example.test/6","https://shop.example.test/7","https://shop.example.test/8","https://shop.example.test/9","https://shop.example.test/10","https://shop.example.test/11"],"scopes":["openid"]}`, 422},
		{apps + "/" + shop.ClientID, `{"name":"Shop","type":"confidential","redirect_uris":["https://shop.example.test/cb"],"scopes":["openid"],"client_secret":"chosen"}`, 400},
		{apps + "/unknown-app", `{"name":"Shop","type":"confidential","redirect_uris":["https://shop.example.test/cb"],"scopes":["openid"]}`, 404},
	} {
		expect(operatorSession(h, "PUT", c.path, c.body), c.status)
	}
	if client, _, _ := hydra.state(shop.ClientID); client["client_name"] != "Synthetic shop EU" {
		t.Fatalf("a refused update changed the client: %v", client)
	}
	// An update that omits post-logout URIs clears them, as it replaces the whole registration.
	spaUpdate := decode(expect(operatorSession(h, "PUT", apps+"/"+spa.ClientID, `{"name":"Synthetic SPA","type":"public","redirect_uris":["http://127.0.0.1:5173/cb"],"post_logout_redirect_uris":["http://127.0.0.1:5173/bye"],"scopes":["openid"]}`), 200))
	if len(spaUpdate.PostLogoutRedirectURIs) != 1 {
		t.Fatalf("post-logout URI not set: %+v", spaUpdate)
	}
	spaCleared := decode(expect(operatorSession(h, "PUT", apps+"/"+spa.ClientID, `{"name":"Synthetic SPA","type":"public","redirect_uris":["http://127.0.0.1:5173/cb"],"scopes":["openid"]}`), 200))
	if _, _, ops := hydra.state(spa.ClientID); spaCleared.PostLogoutRedirectURIs == nil || len(spaCleared.PostLogoutRedirectURIs) != 0 ||
		!strings.Contains(func() string { b, _ := json.Marshal(ops); return string(b) }(), `"path":"/post_logout_redirect_uris","value":[]`) {
		t.Fatalf("omitting post-logout URIs did not clear them: %+v %v", spaCleared, ops)
	}

	// Rotation returns a new secret once; the provider now holds only that one.
	rotated := decode(expect(operatorSession(h, "POST", apps+"/"+shop.ClientID+"/secret", ""), 200))
	if rotated.ClientSecret == "" || rotated.ClientSecret == shop.ClientSecret || len(rotated.ClientSecret) < 43 {
		t.Fatalf("rotation returned %q", rotated.ClientSecret)
	}
	client, secret, ops = hydra.state(shop.ClientID)
	if fields := patched(ops); strings.Join(fields, ",") != "replace /client_secret" || secret != rotated.ClientSecret ||
		client["client_name"] != "Synthetic shop EU" || len(rotated.RedirectURIs) != 2 || !rotated.CreatedAt.Equal(shop.CreatedAt) {
		t.Fatalf("rotation patched %v, changed the registration or kept the old secret: %v", fields, client)
	}
	list := expect(operatorSession(h, "GET", apps, ""), 200)
	if strings.Contains(list.Body.String(), rotated.ClientSecret) {
		t.Fatal("the list disclosed a secret")
	}
	expect(operatorSession(h, "POST", apps+"/"+spa.ClientID+"/secret", ""), 409)
	expect(operatorSession(h, "POST", apps+"/unknown-app/secret", ""), 404)
	expect(operatorSession(h, "POST", apps+"/"+shop.ClientID+"/secret", `{"client_secret":"chosen"}`), 400)
	expect(operatorSession(h, "GET", apps+"/"+shop.ClientID+"/secret", ""), 405)
	expect(operatorSession(h, "PUT", apps+"/bad%20id", `{}`), 404)
	// A client registered elsewhere with another authentication method is left alone.
	hydra.add("cli-app", map[string]any{"client_name": "CLI", "token_endpoint_auth_method": "private_key_jwt", "redirect_uris": []any{"https://cli.example.test/cb"}, "scope": "openid"})
	expect(operatorSession(h, "POST", apps+"/cli-app/secret", ""), 409)
	expect(operatorSession(h, "PUT", apps+"/cli-app", `{"name":"CLI","type":"confidential","redirect_uris":["https://cli.example.test/cb"],"scopes":["openid"]}`), 409)

	// Writes are audited by path and outcome, never with the secret.
	var audited int
	if err := s.pool.QueryRow(context.Background(), `SELECT count(*) FROM operator_audit WHERE resource = $1 OR resource = $2`,
		apps+"/"+shop.ClientID, apps+"/"+shop.ClientID+"/secret").Scan(&audited); err != nil || audited != 2 {
		t.Fatalf("audited %d: %v", audited, err)
	}
	var leaked int
	if err := s.pool.QueryRow(context.Background(), `SELECT count(*) FROM operator_audit WHERE strpos(resource, $1) > 0`, rotated.ClientSecret).Scan(&leaked); err != nil || leaked != 0 {
		t.Fatalf("the audit trail holds a secret: %d %v", leaked, err)
	}

	// Token lifetimes: bounded, refresh only with offline_access, read back in seconds, and reset to the
	// provider's default when an update omits them.
	for _, body := range []string{
		`{"name":"Shop","type":"confidential","redirect_uris":["https://shop.example.test/cb"],"scopes":["openid"],"access_token_lifetime":299}`,
		`{"name":"Shop","type":"confidential","redirect_uris":["https://shop.example.test/cb"],"scopes":["openid"],"access_token_lifetime":3601}`,
		`{"name":"Shop","type":"confidential","redirect_uris":["https://shop.example.test/cb"],"scopes":["openid"],"refresh_token_lifetime":86400}`,
		`{"name":"Shop","type":"confidential","redirect_uris":["https://shop.example.test/cb"],"scopes":["openid","offline_access"],"refresh_token_lifetime":3599}`,
		`{"name":"Shop","type":"confidential","redirect_uris":["https://shop.example.test/cb"],"scopes":["openid","offline_access"],"refresh_token_lifetime":2592001}`,
	} {
		expect(operatorSession(h, "PUT", apps+"/"+shop.ClientID, body), 422)
	}
	timed := decode(expect(operatorSession(h, "PUT", apps+"/"+shop.ClientID,
		`{"name":"Synthetic shop EU","type":"confidential","redirect_uris":["https://shop.example.test/cb"],"scopes":["openid","offline_access"],"access_token_lifetime":600,"refresh_token_lifetime":86400}`), 200))
	client, _, _ = hydra.state(shop.ClientID)
	if timed.AccessTokenLifetime == nil || *timed.AccessTokenLifetime != 600 || timed.RefreshTokenLifetime == nil || *timed.RefreshTokenLifetime != 86400 ||
		client["authorization_code_grant_access_token_lifespan"] != "10m0s" || client["refresh_token_grant_access_token_lifespan"] != "10m0s" ||
		client["authorization_code_grant_refresh_token_lifespan"] != "24h0m0s" || client["refresh_token_grant_refresh_token_lifespan"] != "24h0m0s" {
		t.Fatalf("lifetimes %+v stored %v", timed, client)
	}
	reset := decode(expect(operatorSession(h, "PUT", apps+"/"+shop.ClientID,
		`{"name":"Synthetic shop EU","type":"confidential","redirect_uris":["https://shop.example.test/cb"],"scopes":["openid","offline_access"]}`), 200))
	client, _, _ = hydra.state(shop.ClientID)
	if reset.AccessTokenLifetime != nil || reset.RefreshTokenLifetime != nil || client["authorization_code_grant_access_token_lifespan"] != nil ||
		client["refresh_token_grant_access_token_lifespan"] != nil || client["authorization_code_grant_refresh_token_lifespan"] != nil ||
		client["refresh_token_grant_refresh_token_lifespan"] != nil {
		t.Fatalf("an omitted lifetime was not reset: %+v %v", reset, client)
	}

	// Only application administrators may change applications.
	issuer.assign("profile_reader", "consent_admin")
	expect(operatorSession(h, "PUT", apps+"/"+shop.ClientID, `{"name":"X","type":"confidential","redirect_uris":["https://x.example.test/cb"],"scopes":["openid"]}`), 403)
	expect(operatorSession(h, "POST", apps+"/"+shop.ClientID+"/secret", ""), 403)
	if _, secret, _ := hydra.state(shop.ClientID); secret != rotated.ClientSecret {
		t.Fatal("a refused rotation changed the secret")
	}
}
