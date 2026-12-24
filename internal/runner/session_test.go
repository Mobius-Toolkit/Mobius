package runner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func tempSocket(t *testing.T) (string, string) {
	t.Helper()
	dir, err := os.MkdirTemp("", "rsock-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return dir, filepath.Join(dir, "b.sock")
}

func TestConfigureWaitsForUpdatesBeforeReturning(t *testing.T) {
	t.Parallel()
	dir, socket := tempSocket(t)
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })

	sendUpdates := make(chan struct{})
	mux := http.NewServeMux()
	mux.HandleFunc("POST /internal/sessions", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprint(w, `{"id":"sess-1","images":false,"steering":false}`)
	})
	mux.HandleFunc("GET /internal/sessions/sess-1/updates", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/x-ndjson")
		flusher, _ := w.(http.Flusher)
		_, _ = fmt.Fprintln(w, `{"type":"open"}`)
		if flusher != nil {
			flusher.Flush()
		}
		select {
		case <-sendUpdates:
		case <-r.Context().Done():
			return
		}
		_, _ = fmt.Fprintln(w, `{"type":"update","params":{"update":{"sessionUpdate":"config_option_update","step":1}},"late":false}`)
		_, _ = fmt.Fprintln(w, `{"type":"update","params":{"update":{"sessionUpdate":"config_option_update","step":2}},"late":false}`)
		if flusher != nil {
			flusher.Flush()
		}
		<-r.Context().Done()
	})
	mux.HandleFunc("POST /internal/sessions/sess-1/configure", func(w http.ResponseWriter, _ *http.Request) {
		go func() {
			time.Sleep(25 * time.Millisecond)
			close(sendUpdates)
		}()
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprint(w, `{"updates":2}`)
	})
	mux.HandleFunc("DELETE /internal/sessions/sess-1", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprint(w, `{}`)
	})

	server := &http.Server{Handler: mux, ReadHeaderTimeout: time.Second}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })

	var mu sync.Mutex
	var got []string
	session, err := Start(context.Background(), socket, 1, "claude-code", 0, false, false, dir, dir, "", nil, "", "", "", func(params json.RawMessage, _ bool, _ string, _ bool) {
		mu.Lock()
		got = append(got, string(params))
		mu.Unlock()
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(session.Close)

	if err := session.Configure(context.Background(), "sonnet", ""); err != nil {
		t.Fatal(err)
	}

	mu.Lock()
	count := len(got)
	mu.Unlock()
	if count != 2 {
		t.Fatalf("updates before Configure returned = %d, want 2", count)
	}
}

func TestConfigureWaitsForUpdatesBeforeReturningAnError(t *testing.T) {
	t.Parallel()
	dir, socket := tempSocket(t)
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })

	sendUpdates := make(chan struct{})
	mux := http.NewServeMux()
	mux.HandleFunc("POST /internal/sessions", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprint(w, `{"id":"sess-2","images":false,"steering":false}`)
	})
	mux.HandleFunc("GET /internal/sessions/sess-2/updates", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/x-ndjson")
		flusher, _ := w.(http.Flusher)
		_, _ = fmt.Fprintln(w, `{"type":"open"}`)
		if flusher != nil {
			flusher.Flush()
		}
		select {
		case <-sendUpdates:
		case <-r.Context().Done():
			return
		}
		_, _ = fmt.Fprintln(w, `{"type":"update","params":{"update":{"sessionUpdate":"config_option_update","step":1}},"late":false}`)
		if flusher != nil {
			flusher.Flush()
		}
		<-r.Context().Done()
	})
	mux.HandleFunc("POST /internal/sessions/sess-2/configure", func(w http.ResponseWriter, _ *http.Request) {
		go func() {
			time.Sleep(25 * time.Millisecond)
			close(sendUpdates)
		}()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadGateway)
		_, _ = fmt.Fprint(w, `{"error":"bad effort","updates":1}`)
	})
	mux.HandleFunc("DELETE /internal/sessions/sess-2", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprint(w, `{}`)
	})

	server := &http.Server{Handler: mux, ReadHeaderTimeout: time.Second}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })

	var mu sync.Mutex
	var got []string
	session, err := Start(context.Background(), socket, 1, "claude-code", 0, false, false, dir, dir, "", nil, "", "", "", func(params json.RawMessage, _ bool, _ string, _ bool) {
		mu.Lock()
		got = append(got, string(params))
		mu.Unlock()
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(session.Close)

	err = session.Configure(context.Background(), "sonnet", "bad")
	var refused *SessionError
	if !errors.As(err, &refused) {
		t.Fatalf("err = %v, want *SessionError", err)
	}

	mu.Lock()
	count := len(got)
	mu.Unlock()
	if count != 1 {
		t.Fatalf("updates before Configure error returned = %d, want 1", count)
	}
}
