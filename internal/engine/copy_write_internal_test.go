package engine

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

func copyWriteEngine(t *testing.T) *Engine {
	t.Helper()
	db, err := store.Open(t.Context(), filepath.Join(t.TempDir(), "mobius.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return New(db, nil, &config.Config{}, Agents{})
}

// serveLeafSubtree answers the subtree read of the Bun server program for an issue with no child.
func serveLeafSubtree(t *testing.T, e *Engine) {
	t.Helper()
	dir, err := os.MkdirTemp("", "bun")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	socket := filepath.Join(dir, "b.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /internal/tree/subtree", func(w http.ResponseWriter, r *http.Request) {
		var request struct{ Root int64 }
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		_, _ = fmt.Fprintf(w, `{"ids":[%d]}`, request.Root)
	})
	server := &http.Server{Handler: mux, ReadHeaderTimeout: time.Minute}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })
	e.bunSocket.Store(&socket)
}

func setEtag(e *Engine, etag string) error {
	return e.writeRead(context.Background(), copySnapshots{}, nil, func(q *store.Queries) error {
		return q.SetSyncCursor(context.Background(), store.SetSyncCursorParams{
			Repository: "owner/shop", Endpoint: issuesEndpoint, Etag: sql.NullString{String: etag, Valid: true},
		})
	})
}

func TestTwoConcurrentWritersOfTheSameRowGiveOneOfTheirValues(t *testing.T) {
	t.Parallel()
	e := copyWriteEngine(t)
	var wg sync.WaitGroup
	errs := make([]error, 8)
	for i := range errs {
		wg.Go(func() { errs[i] = setEtag(e, strconv.Itoa(i)) })
	}
	wg.Wait()
	for _, err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	cursor, err := e.queries.GetSyncCursor(t.Context(), store.GetSyncCursorParams{Repository: "owner/shop", Endpoint: issuesEndpoint})
	if err != nil {
		t.Fatal(err)
	}
	if len(cursor.Etag.String) != 1 || cursor.Etag.String[0] < '0' || cursor.Etag.String[0] > '7' {
		t.Errorf("etag = %q", cursor.Etag.String)
	}
}

func TestTwoConcurrentBlockerRemovalsOfTheSameIssueBothSucceed(t *testing.T) {
	t.Parallel()
	e := copyWriteEngine(t)
	serveLeafSubtree(t, e)
	var root int64
	err := e.inTx(t.Context(), func(q *store.Queries) error {
		var err error
		root, err = q.AddCopiedBlockerIssue(t.Context(), store.AddCopiedBlockerIssueParams{Repository: "owner/shop", Number: 1, Title: "t", State: "open", Kind: "task", Github: "{}"})
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	errs := make([]error, 8)
	for i := range errs {
		wg.Go(func() { errs[i] = e.detachIssueSubtree(t.Context(), root) })
	}
	wg.Wait()
	for _, err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	if _, err := e.queries.GetTreeIssue(t.Context(), store.GetTreeIssueParams{Repository: "owner/shop", Number: 1}); !errors.Is(err, sql.ErrNoRows) {
		t.Errorf("unused issue stays: %v", err)
	}
}
