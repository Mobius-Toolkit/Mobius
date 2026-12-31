package engine

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
)

func TestCloseTodoToolAndDoneTodoKeepRunningWhenTheCallerContextEnds(t *testing.T) {
	t.Parallel()
	dir, err := os.MkdirTemp("", "mb")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	socket := filepath.Join(dir, "bun.sock")
	listener, err := (&net.ListenConfig{}).Listen(t.Context(), "unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	started := make(chan struct{}, 2)
	release := make(chan struct{})
	server := &http.Server{
		ReadHeaderTimeout: time.Second,
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			started <- struct{}{}
			select {
			case <-release:
			case <-r.Context().Done():
				w.WriteHeader(http.StatusRequestTimeout)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			var answer any
			switch r.URL.Path {
			case "/internal/deployment-todos/close-tool":
				answer = map[string]string{"text": "Closed the todo 1.", "refused": ""}
			case "/internal/deployment-todos/done":
				answer = map[string]string{"status": "ok", "refused": ""}
			default:
				w.WriteHeader(http.StatusNotFound)
				return
			}
			_ = json.NewEncoder(w).Encode(answer)
		}),
	}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() {
		_ = server.Shutdown(context.Background())
	})

	e := &Engine{}
	e.SetBunSocket(socket)

	ctx, cancel := context.WithCancel(t.Context())
	type callResult struct {
		text string
		err  error
	}
	toolDone := make(chan callResult, 1)
	go func() {
		text, callErr := e.closeTodoTool(ctx, caller{repository: "acme/shop", workstream: 20}, github.Repository{}, closeTodoInput{
			Todo:   1,
			Action: "done",
			Note:   "Checked.",
		})
		toolDone <- callResult{text: text, err: callErr}
	}()

	<-started
	cancel()

	doneCtx, cancelDone := context.WithCancel(t.Context())
	doneErr := make(chan error, 1)
	go func() {
		doneErr <- e.doneTodo(doneCtx, 1, "Checked.")
	}()

	<-started
	cancelDone()
	close(release)

	tool := <-toolDone
	if tool.err != nil || tool.text != "Closed the todo 1." {
		t.Errorf("closeTodoTool = (%q, %v)", tool.text, tool.err)
	}
	if err := <-doneErr; err != nil {
		t.Errorf("doneTodo = %v", err)
	}
}
