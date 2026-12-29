package engine

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func tempSocket(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "rsock-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return filepath.Join(dir, "b.sock")
}

func TestWaitForUpdatesHoldsUntilTheAttachedSessionHandledTheUpdates(t *testing.T) {
	t.Parallel()
	socket := tempSocket(t)
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })

	sendUpdates := make(chan struct{})
	mux := http.NewServeMux()
	mux.HandleFunc("GET /internal/sessions/sess-1/updates", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/x-ndjson")
		flusher, _ := w.(http.Flusher)
		_, _ = fmt.Fprintln(w, `{"type":"open"}`)
		flusher.Flush()
		select {
		case <-sendUpdates:
		case <-r.Context().Done():
			return
		}
		_, _ = fmt.Fprintln(w, `{"type":"update","params":{"update":{"sessionUpdate":"config_option_update","step":1}},"late":false}`)
		_, _ = fmt.Fprintln(w, `{"type":"update","params":{"update":{"sessionUpdate":"config_option_update","step":2}},"late":false}`)
		flusher.Flush()
		<-r.Context().Done()
	})
	mux.HandleFunc("DELETE /internal/sessions/sess-1", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprint(w, `{}`)
	})
	server := &http.Server{Handler: mux, ReadHeaderTimeout: time.Second}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })

	session, err := attachSession(socket, "sess-1", true, false)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(session.Close)
	if !session.ImagesSupported() || session.Steering() || session.ID() != "sess-1" {
		t.Fatalf("session = %q images %v steering %v", session.ID(), session.ImagesSupported(), session.Steering())
	}
	time.AfterFunc(25*time.Millisecond, func() { close(sendUpdates) })

	if err := session.WaitForUpdates(context.Background(), 2); err != nil {
		t.Fatal(err)
	}
	session.mu.Lock()
	count := session.received
	session.mu.Unlock()
	if count != 2 {
		t.Fatalf("updates before WaitForUpdates returned = %d, want 2", count)
	}
}
