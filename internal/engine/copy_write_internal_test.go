package engine

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/github"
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

func setEtag(e *Engine, etag string) error {
	return e.writeRead(context.Background(), copySnapshots{}, nil, func(q *store.Queries) error {
		return q.SetSyncCursor(context.Background(), store.SetSyncCursorParams{
			Repository: "owner/shop", Endpoint: issuesEndpoint, Etag: sql.NullString{String: etag, Valid: true},
		})
	})
}

func TestACopyWriteRunsWhileAnotherSectionHoldsTheMutexAndWaitsForTheTransaction(t *testing.T) {
	t.Parallel()
	e := copyWriteEngine(t)
	done := make(chan error, 2)
	e.copyWrite.Lock()
	go func() { done <- setEtag(e, "a") }()
	go func() {
		e.copyWrite.Lock()
		defer e.copyWrite.Unlock()
		done <- e.inTx(t.Context(), func(q *store.Queries) error {
			return q.SetSyncCursor(t.Context(), store.SetSyncCursorParams{Repository: "owner/shop", Endpoint: issuesEndpoint, Etag: sql.NullString{String: "b", Valid: true}})
		})
	}()
	e.copyWrite.Unlock()
	for range 2 {
		select {
		case err := <-done:
			if err != nil {
				t.Fatal(err)
			}
		case <-time.After(10 * time.Second):
			t.Fatal("deadlock")
		}
	}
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

func TestTheDispatchEndsAndAgentsSectionsDoNotWaitForCopyWrite(t *testing.T) {
	t.Parallel()
	e := copyWriteEngine(t)
	err := e.inTx(t.Context(), func(q *store.Queries) error {
		issueID, err := q.AddCopiedBlockerIssue(t.Context(), store.AddCopiedBlockerIssueParams{Repository: "owner/shop", Number: 1, Title: "t", State: "open", Kind: "task", Github: "{}"})
		if err != nil {
			return err
		}
		blockerID, err := q.AddCopiedBlockerIssue(t.Context(), store.AddCopiedBlockerIssueParams{Repository: "owner/shop", Number: 2, Title: "b", State: "open", Kind: "task", Github: "{}"})
		if err != nil {
			return err
		}
		return q.AddCopiedBlocker(t.Context(), store.AddCopiedBlockerParams{Issue: issueID, Blocker: blockerID})
	})
	if err != nil {
		t.Fatal(err)
	}
	e.copyWrite.Lock()
	defer e.copyWrite.Unlock()
	done := make(chan error, 1)
	go func() {
		if err := e.restoreIssueStart(t.Context(), "owner/shop", 1, store.GetIssueStartRow{
			StartRequestedAt: sql.NullString{String: "2026-01-01T00:00:00Z", Valid: true},
			StartRequestedBy: "owner",
		}, true); err != nil {
			done <- err
			return
		}
		if _, err := e.setTaskStateClearStart(t.Context(), store.SetTaskStateParams{State: "working", ID: 999, FromState: "dispatched"}, "owner/shop", 1); err != nil {
			done <- err
			return
		}
		_, err := e.endBlockedDispatch(t.Context(), github.Repository{}, store.Task{ID: 999, Repository: "owner/shop", Issue: 1, State: "dispatched"})
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("blocked on copyWrite")
	}
}
