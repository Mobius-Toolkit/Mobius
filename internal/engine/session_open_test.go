package engine

import (
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestASlotWaitThatTheBunRestartEndedCallsTheRouteAgainWithTheSameSince(t *testing.T) {
	t.Parallel()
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
	var mu sync.Mutex
	var sinces []string
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Since string }
		_ = json.NewDecoder(r.Body).Decode(&body)
		mu.Lock()
		sinces = append(sinces, body.Since)
		first := len(sinces) == 1
		mu.Unlock()
		if first {
			connection, _, err := w.(http.Hijacker).Hijack()
			if err == nil {
				_ = connection.Close()
			}
			return
		}
		_, _ = w.Write([]byte(`{"left":false}`))
	}), ReadHeaderTimeout: time.Minute}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })
	e := researchEngine(t)
	e.SetBunSocket(socket)
	a := &Agent{engine: e, id: 1, spec: OpenRequest{Role: ImplementerRole}, queuedAt: "2026-10-05T00:00:00.000Z"}

	if err := a.waitForSlot(t.Context()); err != nil {
		t.Fatal(err)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(sinces) != 2 || sinces[0] == "" || sinces[0] != sinces[1] {
		t.Errorf("sinces = %v", sinces)
	}
}
