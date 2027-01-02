package api

import (
	"database/sql"
	"io"
	"net/http"
	"path/filepath"
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/auth"
	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

const password = "correct horse"

// fakeBun serves the internal Bun endpoints that Go API handlers call in package tests.
func fakeBun(t *testing.T) string {
	t.Helper()
	return serveBun(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/internal/labels":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"labels":[{"name":"mobius:maintenance","color":"BFDADC","description":""},{"name":"mobius:evergreen","color":"0052CC","description":""}]}`)
		case "/internal/workstream-close/closing":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"workstreams":[]}`)
		default:
			http.NotFound(w, r)
		}
	}))
}

// newMux gives the API with a new database and the access password "correct horse".
func newMux(t *testing.T) (*http.ServeMux, *sql.DB, *auth.Auth) {
	t.Helper()
	return newMuxBun(t, "")
}

// newMuxBun gives newMux with the Bun server program on the Unix socket bunSocket.
func newMuxBun(t *testing.T, bunSocket string) (*http.ServeMux, *sql.DB, *auth.Auth) {
	t.Helper()
	db, err := store.Open(t.Context(), filepath.Join(t.TempDir(), "mobius.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	queries := store.New(db)
	a, err := auth.Start(t.Context(), queries, password)
	if err != nil {
		t.Fatal(err)
	}
	e := engine.New(db, nil, &config.Config{}, engine.Agents{})
	if bunSocket == "" {
		e.SetBunSocket(fakeBun(t))
	}
	mux := http.NewServeMux()
	Routes(mux, queries, a, nil, e, bunSocket)
	return mux, db, a
}

// testGoSocket gives the internal API of the Go host with a new database.
func testGoSocket(t *testing.T) (http.Handler, *sql.DB) {
	t.Helper()
	db, err := store.Open(t.Context(), filepath.Join(t.TempDir(), "mobius.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	e := engine.New(db, nil, &config.Config{}, engine.Agents{})
	e.SetBunSocket(fakeBun(t))
	return GoSocketHandler(e), db
}

// testMux gives the API with a handler that adds the cookie of a device login to each request.
func testMux(t *testing.T) (http.Handler, *sql.DB) {
	t.Helper()
	mux, db, a := newMux(t)
	token, _, err := a.Login(t.Context(), password, "Go test")
	if err != nil {
		t.Fatal(err)
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.Header.Set("Cookie", sessionCookie+"="+token)
		mux.ServeHTTP(w, r)
	}), db
}

func exec(t *testing.T, db *sql.DB, query string) {
	t.Helper()
	if _, err := db.Exec(query); err != nil {
		t.Fatal(err)
	}
}
