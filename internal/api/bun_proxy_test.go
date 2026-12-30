package api

import (
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/engine"
)

// socketPath gives the path of a Unix socket in a new directory. The path of a Unix socket has at most 104 bytes on
// macOS, and the directory of t.TempDir has the name of the test.
func socketPath(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "bun")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return filepath.Join(dir, "bun.sock")
}

// serveBun serves handler on a new Unix socket, as the Bun server program does, and gives the path of the socket.
func serveBun(t *testing.T, handler http.Handler) string {
	t.Helper()
	socket := socketPath(t)
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: handler, ReadHeaderTimeout: 10 * time.Second}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })
	return socket
}

func get(t *testing.T, mux http.Handler, target, cookie string) *httptest.ResponseRecorder {
	t.Helper()
	return request(t, mux, http.MethodGet, target, cookie, nil)
}

func request(t *testing.T, mux http.Handler, method, target, cookie string, header http.Header) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, target, nil)
	for name, values := range header {
		req.Header[name] = values
	}
	if cookie != "" {
		req.Header.Set("Cookie", cookie)
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return rec
}

var bunRoutes = []struct{ method, target string }{
	{http.MethodGet, "/api/usage"},
	{http.MethodGet, "/api/devices"},
	{http.MethodDelete, "/api/devices/1"},
	{http.MethodGet, "/api/voice/language"},
	{http.MethodPut, "/api/voice/language"},
	{http.MethodPost, "/api/voice/transcriptions"},
	{http.MethodPost, "/api/voice/recordings"},
	{http.MethodPost, "/api/voice/recordings/abc/chunks?sequence=0"},
	{http.MethodPost, "/api/voice/recordings/abc/finish"},
	{http.MethodGet, "/api/voice/conversions/abc"},
	{http.MethodGet, "/api/agents"},
	{http.MethodGet, "/api/agents/1/transcript?before=5"},
	{http.MethodGet, "/api/organizations/owner/mcp-servers"},
	{http.MethodPost, "/api/organizations/owner/mcp-servers"},
	{http.MethodPut, "/api/organizations/owner/mcp-servers/1"},
	{http.MethodDelete, "/api/organizations/owner/mcp-servers/1"},
	{http.MethodPost, "/api/organizations/owner/mcp-servers/1/oauth"},
	{http.MethodDelete, "/api/organizations/owner/mcp-servers/1/oauth"},
	{http.MethodPut, "/api/workstreams/owner/shop/12/mcp-servers"},
	{http.MethodGet, "/api/mcp-oauth/callback?state=s&code=c"},
}

func TestDeviceAndVoiceRoutesNeedADeviceLoginAndDoNotReachTheBunProgramWithout(t *testing.T) {
	reached := make(chan string, 1)
	socket := serveBun(t, http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		reached <- r.URL.Path
	}))
	mux, _, _ := newMuxBun(t, socket)

	for _, route := range bunRoutes {
		for _, cookie := range []string{"", sessionCookie + "=" + strings.Repeat("0", 64)} {
			rec := request(t, mux, route.method, route.target, cookie, nil)
			if rec.Code != http.StatusUnauthorized {
				t.Errorf("%s %s with cookie %q: status = %d, want %d", route.method, route.target, cookie, rec.Code, http.StatusUnauthorized)
			}
			if got, want := rec.Body.String(), `{"error":"`+noDeviceLogin+`"}`+"\n"; got != want {
				t.Errorf("%s %s: body = %q, want %q", route.method, route.target, got, want)
			}
		}
	}
	select {
	case path := <-reached:
		t.Errorf("the Bun program got %s with no device login", path)
	default:
	}
}

func TestTheProxySetsTheDeviceHeaderToTheDeviceLoginAndDropsAnIncomingCopy(t *testing.T) {
	type seen struct {
		method, path string
		devices      []string
	}
	reached := make(chan seen, len(bunRoutes))
	socket := serveBun(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reached <- seen{r.Method, r.URL.Path, r.Header.Values(deviceHeader)}
		w.WriteHeader(http.StatusNoContent)
	}))
	mux, db, a := newMuxBun(t, socket)
	if _, _, err := a.Login(t.Context(), password, "first"); err != nil {
		t.Fatal(err)
	}
	token, _, err := a.Login(t.Context(), password, "second")
	if err != nil {
		t.Fatal(err)
	}
	var id string
	if err := db.QueryRow("SELECT id FROM device_logins WHERE user_agent = 'second'").Scan(&id); err != nil {
		t.Fatal(err)
	}

	for _, route := range bunRoutes {
		header := http.Header{deviceHeader: {"999", "1000"}}
		rec := request(t, mux, route.method, route.target, sessionCookie+"="+token, header)
		if rec.Code != http.StatusNoContent {
			t.Errorf("%s %s: status = %d", route.method, route.target, rec.Code)
		}
		want, err := url.Parse(route.target)
		if err != nil {
			t.Fatal(err)
		}
		if got := <-reached; got.method != route.method || got.path != want.Path || !slices.Equal(got.devices, []string{id}) {
			t.Errorf("%s %s: the Bun program got %+v, want device header %q", route.method, route.target, got, id)
		}
	}
}

func TestUsageRoutesNeedADeviceLoginAndDoNotReachTheBunProgramWithout(t *testing.T) {
	reached := make(chan string, 1)
	socket := serveBun(t, http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		reached <- r.URL.Path
	}))
	mux, _, _ := newMuxBun(t, socket)

	for _, target := range []string{"/api/usage", "/api/usage/times", "/api/usage/skills?from=x", "/api/usage/quality"} {
		for _, cookie := range []string{"", sessionCookie + "=" + "0000000000000000000000000000000000000000000000000000000000000000"} {
			rec := get(t, mux, target, cookie)
			if rec.Code != http.StatusUnauthorized {
				t.Errorf("%s with cookie %q: status = %d, want %d", target, cookie, rec.Code, http.StatusUnauthorized)
			}
			if got, want := rec.Body.String(), `{"error":"`+noDeviceLogin+`"}`+"\n"; got != want {
				t.Errorf("%s: body = %q, want %q", target, got, want)
			}
		}
	}
	select {
	case path := <-reached:
		t.Errorf("the Bun program got %s with no device login", path)
	default:
	}
}

func TestUsageRoutesGoToTheBunProgramWithADeviceLogin(t *testing.T) {
	type seen struct{ path, query string }
	reached := make(chan seen, 4)
	socket := serveBun(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reached <- seen{r.URL.Path, r.URL.RawQuery}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusTeapot)
		_, _ = io.WriteString(w, `{"data":"from bun"}`)
	}))
	mux, _, a := newMuxBun(t, socket)
	token, _, err := a.Login(t.Context(), password, "Go test")
	if err != nil {
		t.Fatal(err)
	}

	for _, target := range []string{"/api/usage?harness=devin&group=role", "/api/usage/times", "/api/usage/skills", "/api/usage/quality"} {
		rec := get(t, mux, target, sessionCookie+"="+token)
		if rec.Code != http.StatusTeapot || rec.Body.String() != `{"data":"from bun"}` {
			t.Errorf("%s: status = %d, body = %q, want the answer of the Bun program", target, rec.Code, rec.Body.String())
		}
		want, err := url.Parse(target)
		if err != nil {
			t.Fatal(err)
		}
		if got := <-reached; got != (seen{want.Path, want.RawQuery}) {
			t.Errorf("%s: the Bun program got %+v, want path %q and query %q", target, got, want.Path, want.RawQuery)
		}
	}
}

func TestTheClientDocumentOfMcpOAuthGoesToTheBunProgramWithNoDeviceLoginAndWithNoDeviceHeader(t *testing.T) {
	type seen struct {
		path    string
		devices []string
	}
	reached := make(chan seen, 1)
	socket := serveBun(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reached <- seen{r.URL.Path, r.Header.Values(deviceHeader)}
		w.WriteHeader(http.StatusNoContent)
	}))
	mux, _, _ := newMuxBun(t, socket)

	rec := request(t, mux, http.MethodGet, "/api/mcp-oauth/client", "", http.Header{deviceHeader: {"999"}})

	if rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusNoContent)
	}
	if got := <-reached; got.path != "/api/mcp-oauth/client" || len(got.devices) != 0 {
		t.Errorf("the Bun program got %+v, want no device header", got)
	}
}

func TestTheListTheTranscriptReadAndTheStartOfTheCheckOfTheAgentsGoToTheBunProgram(t *testing.T) {
	mux, _, _ := newMuxBun(t, socketPath(t))

	for target, want := range map[string]string{
		"/api/agents/1/transcript":        "GET /api/agents/{id}/transcript",
		"/api/agents/1/transcript/events": "/api/",
		"/api/agents":                     "GET /api/agents",
		"/api/agents/1/start-check":       "POST /api/agents/{id}/start-check",
	} {
		method := http.MethodGet
		if strings.HasSuffix(target, "/start-check") {
			method = http.MethodPost
		}
		_, pattern := mux.Handler(httptest.NewRequest(method, target, nil))
		if pattern != want {
			t.Errorf("%s: pattern = %q, want %q", target, pattern, want)
		}
	}
}

func TestUsageRoutesAnswer502WhenTheBunProgramDoesNotAnswer(t *testing.T) {
	mux, _, a := newMuxBun(t, socketPath(t))
	token, _, err := a.Login(t.Context(), password, "Go test")
	if err != nil {
		t.Fatal(err)
	}

	rec := get(t, mux, "/api/usage", sessionCookie+"="+token)

	if rec.Code != http.StatusBadGateway {
		t.Errorf("status = %d, want %d", rec.Code, http.StatusBadGateway)
	}
	if got, want := rec.Body.String(), `{"error":"The Bun server program does not answer."}`+"\n"; got != want {
		t.Errorf("body = %q, want %q", got, want)
	}
	if got := rec.Header().Get("Content-Type"); got != "application/json" {
		t.Errorf("content type = %q, want application/json", got)
	}
}

func TestTheProxyAnswers503ForAnotherReleaseAndPassesForTheSameRelease(t *testing.T) {
	previous := engine.Release
	t.Cleanup(func() { engine.Release = previous })

	reached := make(chan string, 2)
	socket := serveBun(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reached <- r.URL.Path
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusTeapot)
		_, _ = io.WriteString(w, `{"data":"from bun"}`)
	}))

	_, _, a := newMuxBun(t, socket)
	token, _, err := a.Login(t.Context(), password, "Go test")
	if err != nil {
		t.Fatal(err)
	}
	h := &handlers{auth: a}
	bunRel := "v0.1.1"
	mux := http.NewServeMux()
	mux.Handle("/api/usage", h.guard(BunProxy(socket, func() (string, bool) { return bunRel, true })))

	engine.Release = "v0.1.2"
	rec := get(t, mux, "/api/usage", sessionCookie+"="+token)
	if rec.Code != http.StatusServiceUnavailable {
		t.Errorf("mismatch status = %d, want %d", rec.Code, http.StatusServiceUnavailable)
	}
	wantErr := `{"error":"mobius-bun has release v0.1.1, and mobius has release v0.1.2. Upgrade Mobius again, or install both programs of one release."}` + "\n"
	if got := rec.Body.String(); got != wantErr {
		t.Errorf("mismatch body = %q, want %q", got, wantErr)
	}
	if got := rec.Header().Get("Content-Type"); got != "application/json" {
		t.Errorf("mismatch content type = %q, want application/json", got)
	}
	select {
	case path := <-reached:
		t.Errorf("the Bun program got %s on release mismatch", path)
	default:
	}

	bunRel = "v0.1.2"
	rec = get(t, mux, "/api/usage", sessionCookie+"="+token)
	if rec.Code != http.StatusTeapot || rec.Body.String() != `{"data":"from bun"}` {
		t.Errorf("same release: status = %d, body = %q", rec.Code, rec.Body.String())
	}
	if got := <-reached; got != "/api/usage" {
		t.Errorf("same release: Bun got %q", got)
	}

	engine.Release = ""
	bunRel = "v0.1.1"
	rec = get(t, mux, "/api/usage", sessionCookie+"="+token)
	if rec.Code != http.StatusTeapot || rec.Body.String() != `{"data":"from bun"}` {
		t.Errorf("empty engine release: status = %d, body = %q", rec.Code, rec.Body.String())
	}
	if got := <-reached; got != "/api/usage" {
		t.Errorf("empty engine release: Bun got %q", got)
	}
}

func TestAgentRoutesGoToTheBunProgramWithNoDeviceLogin(t *testing.T) {
	type seen struct{ method, path string }
	reached := make(chan seen, 3)
	socket := serveBun(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reached <- seen{r.Method, r.URL.Path}
		w.WriteHeader(http.StatusNoContent)
	}))
	mux := http.NewServeMux()
	AgentRoutes(mux, socket, nil)

	for _, route := range []seen{
		{http.MethodPost, "/mcp/ABC"},
		{http.MethodGet, "/gh-token/ABC"},
		{http.MethodPost, "/ports/ABC"},
	} {
		rec := request(t, mux, route.method, route.path, "", nil)
		if rec.Code != http.StatusNoContent {
			t.Errorf("%s %s: status = %d, want %d", route.method, route.path, rec.Code, http.StatusNoContent)
		}
		if got := <-reached; got != route {
			t.Errorf("%s %s: Bun got %+v", route.method, route.path, got)
		}
	}
}
