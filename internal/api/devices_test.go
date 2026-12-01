package api

import (
	"net/http"
	"net/http/httptest"
	"reflect"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/gork-labs/gork/pkg/api"
)

func send(mux http.Handler, method, path, cookie string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, nil)
	if cookie != "" {
		req.Header.Set("Cookie", cookie)
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return rec
}

func TestLoginSetsTheSessionCookieThatOpensTheAPI(t *testing.T) {
	mux, db, _ := newMux(t)
	started := time.Now()

	req := httptest.NewRequest(http.MethodPost, "/api/login", strings.NewReader(`{"password":"correct horse"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "Firefox")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	if rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d: %s", rec.Code, rec.Body)
	}
	setCookie := rec.Header().Get("Set-Cookie")
	if !regexp.MustCompile(`^mobius_session=[0-9a-f]{64}; Path=/; Max-Age=34560000; HttpOnly; Secure; SameSite=Lax$`).MatchString(setCookie) {
		t.Errorf("Set-Cookie = %q", setCookie)
	}

	if rec := send(mux, http.MethodGet, "/api/health", strings.SplitN(setCookie, ";", 2)[0]); rec.Code != http.StatusOK {
		t.Errorf("health status with the cookie = %d", rec.Code)
	}
	var userAgent, createdAt string
	if err := db.QueryRow("SELECT user_agent, created_at FROM device_logins").Scan(&userAgent, &createdAt); err != nil {
		t.Fatal(err)
	}
	logged, err := time.Parse(time.RFC3339Nano, createdAt)
	if userAgent != "Firefox" || err != nil || logged.Before(started.Add(-time.Second)) || logged.After(time.Now()) {
		t.Errorf("device login = %q, %q, %v", userAgent, createdAt, err)
	}
}

func TestLoginWithAWrongPasswordGives401AndTheMessage(t *testing.T) {
	mux, _, _ := newMux(t)
	started := time.Now()

	req := httptest.NewRequest(http.MethodPost, "/api/login", strings.NewReader(`{"password":"wrong horse"}`))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	if rec.Code != http.StatusUnauthorized {
		t.Errorf("status = %d", rec.Code)
	}
	if got, want := rec.Body.String(), `{"error":"`+wrongPassword+`"}`+"\n"; got != want {
		t.Errorf("body = %q, want %q", got, want)
	}
	if cookie := rec.Header().Get("Set-Cookie"); cookie != "" {
		t.Errorf("Set-Cookie = %q", cookie)
	}
	if elapsed := time.Since(started); elapsed < time.Second {
		t.Errorf("the wrong password took %v, want at least one second", elapsed)
	}
}

func TestEachAPIRouteButLoginAndTheClientDocumentNeedsTheSessionCookie(t *testing.T) {
	mux, _, _ := newMux(t)
	router := Routes(http.NewServeMux(), nil, nil, nil, nil, "")
	routes := router.GetRegistry().GetRoutes()
	if len(routes) < 2 {
		t.Fatalf("routes = %d", len(routes))
	}

	for _, route := range routes {
		if route.Method == http.MethodPost && route.Path == "/api/login" || route.Method == http.MethodGet && route.Path == "/api/mcp-oauth/client" {
			continue
		}
		path := strings.ReplaceAll(route.Path, "{id}", "1")
		for _, cookie := range []string{"", sessionCookie + "=" + strings.Repeat("0", 64)} {
			rec := send(mux, route.Method, path, cookie)
			if rec.Code != http.StatusUnauthorized {
				t.Errorf("%s %s with cookie %q: status = %d", route.Method, path, cookie, rec.Code)
			}
			if got, want := rec.Body.String(), `{"error":"`+noDeviceLogin+`"}`+"\n"; got != want {
				t.Errorf("%s %s: body = %q, want %q", route.Method, path, got, want)
			}
		}
	}
}

func TestSpecGivesTheSessionCookieAnd401ToEachRouteButLoginAndTheClientDocument(t *testing.T) {
	router := Routes(http.NewServeMux(), nil, nil, nil, nil, "")
	spec := api.GenerateOpenAPI(router.GetRegistry())

	want := &api.SecurityScheme{Type: "apiKey", In: "cookie", Name: sessionCookie}
	if got := spec.Components.SecuritySchemes[sessionCookie]; !reflect.DeepEqual(got, want) {
		t.Errorf("security scheme = %+v, want %+v", got, want)
	}
	for _, route := range router.GetRegistry().GetRoutes() {
		if route.Method == http.MethodGet && route.Path == "/api/mcp-oauth/client" {
			continue
		}
		item := spec.Paths[route.Path]
		operation := map[string]*api.Operation{http.MethodGet: item.Get, http.MethodPost: item.Post, http.MethodPut: item.Put, http.MethodDelete: item.Delete}[route.Method]
		unauthorized := operation.Responses["401"]
		if unauthorized == nil || unauthorized.Content["application/json"].Schema.Ref != "#/components/schemas/ErrorResponse" {
			t.Errorf("%s %s: 401 response = %+v", route.Method, route.Path, unauthorized)
		}
		var wantSecurity []map[string][]string
		if route.Method != http.MethodPost || route.Path != "/api/login" {
			wantSecurity = []map[string][]string{{sessionCookie: {}}}
		}
		if !reflect.DeepEqual(operation.Security, wantSecurity) {
			t.Errorf("%s %s: security = %v, want %v", route.Method, route.Path, operation.Security, wantSecurity)
		}
	}
}
