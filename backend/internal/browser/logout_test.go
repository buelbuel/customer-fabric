package browser

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
)

// fakeLogoutAdmin answers Hydra's logout request endpoints and records the decisions made.
func fakeLogoutAdmin(t *testing.T, rpInitiated bool) (*gateway, *[]string) {
	t.Helper()
	var mu sync.Mutex
	calls := []string{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		calls = append(calls, r.Method+" "+r.URL.Path+" "+r.URL.Query().Get("logout_challenge"))
		mu.Unlock()
		switch r.URL.Path {
		case "/admin/oauth2/auth/requests/logout":
			if rpInitiated {
				_, _ = w.Write([]byte(`{"challenge":"c1","rp_initiated":true}`))
			} else {
				_, _ = w.Write([]byte(`{"challenge":"c1","rp_initiated":false}`))
			}
		case "/admin/oauth2/auth/requests/logout/accept":
			_, _ = w.Write([]byte(`{"redirect_to":"http://127.0.0.1:4433/oauth2/sessions/logout?logout_verifier=v1"}`))
		case "/admin/oauth2/auth/requests/logout/reject":
			w.WriteHeader(http.StatusNoContent)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)
	admin, _ := url.Parse(srv.URL)
	return &gateway{client: srv.Client(), oauth: &oauth{admin: admin}}, &calls
}

func TestRPInitiatedLogoutCompletesAtOnce(t *testing.T) {
	g, calls := fakeLogoutAdmin(t, true)
	w := httptest.NewRecorder()
	g.oauthLogout(w, httptest.NewRequest("GET", "/account/oauth/logout?logout_challenge=c1", nil))
	if w.Code != http.StatusFound || !strings.Contains(w.Header().Get("Location"), "logout_verifier=v1") {
		t.Fatalf("%d %s", w.Code, w.Header().Get("Location"))
	}
	if strings.Join(*calls, ",") != "GET /admin/oauth2/auth/requests/logout c1,PUT /admin/oauth2/auth/requests/logout/accept c1" {
		t.Fatalf("calls %v", *calls)
	}
}

// A logout any page could trigger asks the customer, and only a same-origin form decides it.
func TestOtherLogoutsAskTheCustomer(t *testing.T) {
	g, calls := fakeLogoutAdmin(t, false)
	w := httptest.NewRecorder()
	g.oauthLogout(w, httptest.NewRequest("GET", "/account/oauth/logout?logout_challenge=c1", nil))
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "Sign out of applications?") || !strings.Contains(w.Body.String(), `value="c1"`) {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
	if len(*calls) != 1 {
		t.Fatalf("a logout was decided without the customer: %v", *calls)
	}
	post := func(origin, form string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", "http://127.0.0.1:4433/account/oauth/logout", strings.NewReader(form))
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		if origin != "" {
			r.Header.Set("Origin", origin)
		}
		w := httptest.NewRecorder()
		g.oauthLogout(w, r)
		return w
	}
	for _, origin := range []string{"", "null", "https://evil.example.test"} {
		if w := post(origin, "logout_challenge=c1&decision=logout"); w.Code != http.StatusForbidden {
			t.Fatalf("origin %q: %d", origin, w.Code)
		}
	}
	if w := post("http://127.0.0.1:4433", "logout_challenge=c1&decision=maybe"); w.Code != http.StatusBadRequest {
		t.Fatalf("unknown decision: %d", w.Code)
	}
	if w := post("http://127.0.0.1:4433", "logout_challenge=bad challenge&decision=logout"); w.Code != http.StatusBadRequest {
		t.Fatalf("invalid challenge: %d", w.Code)
	}
	if len(*calls) != 1 {
		t.Fatalf("a refused form reached the provider: %v", *calls)
	}
	if w := post("http://127.0.0.1:4433", "logout_challenge=c1&decision=stay"); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `url=/account`) {
		t.Fatalf("stay: %d %s", w.Code, w.Body.String())
	}
	if w := post("http://127.0.0.1:4433", "logout_challenge=c1&decision=logout"); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "logout_verifier=v1") {
		t.Fatalf("logout: %d %s", w.Code, w.Body.String())
	}
	want := "GET /admin/oauth2/auth/requests/logout c1,PUT /admin/oauth2/auth/requests/logout/reject c1,PUT /admin/oauth2/auth/requests/logout/accept c1"
	if strings.Join(*calls, ",") != want {
		t.Fatalf("calls %v", *calls)
	}
}
