package api

import (
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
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
	req := httptest.NewRequest(http.MethodGet, target, nil)
	if cookie != "" {
		req.Header.Set("Cookie", cookie)
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return rec
}

func TestUsageRoutesNeedADeviceLoginAndDoNotReachTheBunProgramWithout(t *testing.T) {
	reached := make(chan string, 1)
	socket := serveBun(t, http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		reached <- r.URL.Path
	}))
	mux, _, _ := newMuxBun(t, newRecordings(t), &config.Config{}, socket)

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
	mux, _, a := newMuxBun(t, newRecordings(t), &config.Config{}, socket)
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

func TestUsageRoutesAnswer502WhenTheBunProgramDoesNotAnswer(t *testing.T) {
	mux, _, a := newMuxBun(t, newRecordings(t), &config.Config{}, socketPath(t))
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
