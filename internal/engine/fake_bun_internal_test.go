package engine

import (
	"context"
	"database/sql"
	"encoding/json"

	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

func researchEngine(t *testing.T) *Engine {
	t.Helper()
	db, err := store.Open(t.Context(), filepath.Join(t.TempDir(), "mobius.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	queries := store.New(db)
	gh, err := github.New(queries, "http://127.0.0.1", "http://127.0.0.1", nil)
	if err != nil {
		t.Fatal(err)
	}
	cfg := limits(t)
	cfg.DataDir = t.TempDir()
	e := New(db, gh, cfg, Agents{})
	e.SetBunSocket(fakeSlots(t, queries))
	return e
}

// fakeSlots serves the slot routes of the Bun server program with a free slot for each session, and the end routes that
// end the row of the session. It gives the path of its socket.
func fakeSlots(t *testing.T, queries *store.Queries) string {
	t.Helper()
	// The path of a Unix socket has a limit of about 100 bytes, and the data directory of a test can be longer.
	dir, err := os.MkdirTemp("", "mb")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	socket := filepath.Join(dir, "bun.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	answers := map[string]string{
		"/internal/drain/track":     `{"counted":true}`,
		"/internal/drain/try-track": `{"counted":true}`,
	}
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if id, ok := strings.CutPrefix(r.URL.Path, "/internal/sessions/"); ok {
			if id, ok := strings.CutSuffix(id, "/end"); ok {
				var body struct{ Reason string }
				_ = json.NewDecoder(r.Body).Decode(&body)
				endFake(t, queries, id, body.Reason)
			}
			if id, ok := strings.CutSuffix(id, "/fail"); ok {
				endFake(t, queries, id, "failed")
			}
		}
		if r.URL.Path == "/internal/sessions/add" {
			addFake(t, queries, w, r)
			return
		}
		answer, ok := answers[r.URL.Path]
		if !ok {
			answer = `{}`
		}
		_, _ = w.Write([]byte(answer))
	}), ReadHeaderTimeout: time.Minute}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })
	return socket
}

func addFake(t *testing.T, queries *store.Queries, w http.ResponseWriter, r *http.Request) {
	var body struct {
		Spec struct {
			OpenRequest
			Issue  *int64 `json:"issue"`
			Parent *int64 `json:"parent"`
		} `json:"spec"`
		Binding openBindingJSON `json:"binding"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		t.Error(err)
		return
	}
	queuedAt := time.Now().UTC().Format(time.RFC3339Nano)
	session, err := queries.AddSession(context.Background(), store.AddSessionParams{
		Role: body.Spec.Role, Harness: string(body.Binding.Harness), Model: body.Binding.Model,
		Effort:       sql.NullString{String: body.Binding.Effort, Valid: body.Binding.Effort != ""},
		Organization: body.Spec.Organization, Repository: body.Spec.Repository, WorkstreamRepository: body.Spec.WorkstreamRepository,
		Workstream: body.Spec.Workstream, Issue: sql.NullInt64{Int64: nullableValue(body.Spec.Issue), Valid: body.Spec.Issue != nil},
		Parent: sql.NullInt64{Int64: nullableValue(body.Spec.Parent), Valid: body.Spec.Parent != nil}, StartedAt: queuedAt,
	})
	if err != nil {
		t.Error(err)
		return
	}
	_ = json.NewEncoder(w).Encode(map[string]any{"refused": false, "session": session.ID})
}

func nullableValue(v *int64) int64 {
	if v == nil {
		return 0
	}
	return *v
}

func endFake(t *testing.T, queries *store.Queries, id, reason string) {
	number, err := strconv.ParseInt(id, 10, 64)
	if err != nil {
		t.Error(err)
		return
	}
	if _, err := queries.EndSession(context.Background(), endParams(number, reason)); err != nil {
		t.Error(err)
	}
}
