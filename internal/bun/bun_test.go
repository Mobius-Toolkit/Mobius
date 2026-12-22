package bun_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/bun"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
)

func TestMain(m *testing.M) {
	if os.Getenv("MOBIUS_TEST_BUN_HELPER") == "1" {
		os.Exit(runFakeHealthServer())
	}
	os.Exit(m.Run())
}

func runFakeHealthServer() int {
	root, err := os.OpenRoot(os.Getenv("MOBIUS_TEST_DIR"))
	if err != nil {
		return 2
	}
	defer func() { _ = root.Close() }()

	n := 1
	if data, err := root.ReadFile("run"); err == nil {
		if prev, err := strconv.Atoi(strings.TrimSpace(string(data))); err == nil {
			n = prev + 1
		}
	}
	if err := root.WriteFile("run", []byte(strconv.Itoa(n)), 0o600); err != nil {
		return 2
	}
	relData, err := root.ReadFile("release-" + strconv.Itoa(n))
	if err != nil {
		return 3
	}
	release := strings.TrimSpace(string(relData))

	listener, err := net.Listen("unix", os.Getenv("MOBIUS_SOCKET"))
	if err != nil {
		return 4
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /internal/health", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": map[string]any{"ok": true, "release": release},
		})
	})
	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	go func() {
		if err := srv.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
			os.Exit(5)
		}
	}()

	signals := make(chan os.Signal, 1)
	signal.Notify(signals, syscall.SIGTERM, os.Interrupt)
	exitTrigger := "exit-" + strconv.Itoa(n)
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-signals:
			_ = srv.Close()
			return 0
		case <-ticker.C:
			if _, err := root.Stat(exitTrigger); err == nil {
				_ = srv.Close()
				return 1
			}
		}
	}
}

type syncLogBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncLogBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncLogBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// fakeProgramMode makes the shell script of a fake program executable.
const fakeProgramMode = 0o700

// fakeProgram writes a shell script that appends a line with its MOBIUS_DB, MOBIUS_SOCKET, MOBIUS_GITHUB_API_URL,
// MOBIUS_AGENT_PATH, MOBIUS_POLL_SECONDS and MOBIUS_HOUSEKEEPER_SECONDS to the file started in dir, and then runs body.
// It gives the path of the script and of the file started.
func fakeProgram(t *testing.T, body string) (string, string) {
	t.Helper()
	dir := t.TempDir()
	started := filepath.Join(dir, "started")
	script := "#!/bin/sh\necho \"$MOBIUS_DB $MOBIUS_SOCKET $MOBIUS_GITHUB_API_URL $MOBIUS_AGENT_PATH $MOBIUS_POLL_SECONDS $MOBIUS_HOUSEKEEPER_SECONDS\" >> " + started + "\n" + body + "\n"
	path := filepath.Join(dir, "mobius-bun")
	// A write in place can fail with ETXTBSY when another test starts a process, so the script is moved.
	if err := os.WriteFile(path+".new", []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path+".new", fakeProgramMode); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(path+".new", path); err != nil {
		t.Fatal(err)
	}
	return path, started
}

// starts gives the lines of the file started, or none while the file does not exist.
func starts(t *testing.T, started string) []string {
	t.Helper()
	text, err := os.ReadFile(filepath.Clean(started))
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	return strings.Split(strings.TrimSpace(string(text)), "\n")
}

func startFake(t *testing.T, path, db, socket string) *bun.Server {
	t.Helper()
	server, err := bun.Start(path, db, socket, "https://api.github.com", "/agents/bin", 90*time.Second, 2*time.Hour, "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(server.Stop)
	return server
}

func TestTheHostStartsTheProgramWithTheDatabaseTheSocketTheGitHubAPITheAgentPathAndTheIntervals(t *testing.T) {
	t.Parallel()
	path, started := fakeProgram(t, "")

	startFake(t, path, "/data/mobius.db", "/data/bun.sock")

	got := testkit.WaitForValue(t, func() ([]string, bool) { lines := starts(t, started); return lines, len(lines) > 0 })
	if got[0] != "/data/mobius.db /data/bun.sock https://api.github.com /agents/bin 90 7200" {
		t.Errorf("environment of the program = %q", got[0])
	}
}

func TestTheHostStartsTheProgramAgainAfterItExits(t *testing.T) {
	t.Parallel()
	path, started := fakeProgram(t, "")

	startFake(t, path, "/data/mobius.db", "/data/bun.sock")

	testkit.WaitFor(t, func() bool { return len(starts(t, started)) >= 2 })
}

func TestAStopEndsTheProgramAndStartsItNoMore(t *testing.T) {
	t.Parallel()
	path, started := fakeProgram(t, "exec /bin/sleep 60")
	server := startFake(t, path, "/data/mobius.db", "/data/bun.sock")
	testkit.WaitFor(t, func() bool { return len(starts(t, started)) == 1 })

	server.Stop()

	if got := len(starts(t, started)); got != 1 {
		t.Errorf("starts = %d, want 1", got)
	}
}

func TestAStartWithNoProgramFailsWithTheNameOfTheFile(t *testing.T) {
	t.Parallel()
	path := filepath.Join(t.TempDir(), "mobius-bun")

	_, err := bun.Start(path, "/data/mobius.db", "/data/bun.sock", "https://api.github.com", "/agents/bin", 90*time.Second, 2*time.Hour, "")

	if err == nil || !strings.Contains(err.Error(), path) {
		t.Errorf("error = %v", err)
	}
}

// Serial: it sets the output of the log package.
func TestTheHostReadsTheReleaseAfterStartAndRestartAndLogsAMismatch(t *testing.T) {
	dir := t.TempDir()
	socketDir, err := os.MkdirTemp("", "bun")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(socketDir) })
	socket := filepath.Join(socketDir, "bun.sock")

	if err := os.WriteFile(filepath.Join(dir, "release-1"), []byte("v0.1.0"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "release-2"), []byte("v0.2.0"), 0o600); err != nil {
		t.Fatal(err)
	}

	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	logged := &syncLogBuffer{}
	log.SetOutput(logged)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })

	server, err := bun.Start(
		exe,
		filepath.Join(dir, "mobius.db"),
		socket,
		"https://api.github.com",
		"/agents/bin",
		90*time.Second,
		2*time.Hour,
		"v0.2.0",
		"MOBIUS_TEST_BUN_HELPER=1",
		"MOBIUS_TEST_DIR="+dir,
	)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(server.Stop)

	testkit.WaitFor(t, func() bool {
		rel, ok := server.Release()
		return ok && rel == "v0.1.0"
	})
	if count := strings.Count(logged.String(), "mobius-bun has release"); count != 1 {
		t.Fatalf("mismatch log lines = %d, logs:\n%s", count, logged.String())
	}
	if !strings.Contains(logged.String(), "v0.1.0") || !strings.Contains(logged.String(), "v0.2.0") {
		t.Errorf("logs = %q, want both releases", logged.String())
	}

	if err := os.WriteFile(filepath.Join(dir, "exit-1"), nil, 0o600); err != nil {
		t.Fatal(err)
	}

	testkit.WaitFor(t, func() bool {
		rel, ok := server.Release()
		return ok && rel == "v0.2.0"
	})
	if count := strings.Count(logged.String(), "mobius-bun has release"); count != 1 {
		t.Errorf("mismatch log lines after matching restart = %d, logs:\n%s", count, logged.String())
	}
}

func TestWaitReadyHoldsUntilTheProgramAnswersTheHealthRoute(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	socketDir, err := os.MkdirTemp("", "bun")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(socketDir) })
	if err := os.WriteFile(filepath.Join(dir, "release-1"), []byte("v0.1.0"), 0o600); err != nil {
		t.Fatal(err)
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	server, err := bun.Start(exe, filepath.Join(dir, "mobius.db"), filepath.Join(socketDir, "bun.sock"), "https://api.github.com", "/agents/bin", 90*time.Second, 2*time.Hour, "",
		"MOBIUS_TEST_BUN_HELPER=1", "MOBIUS_TEST_DIR="+dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(server.Stop)

	if err := server.WaitReady(t.Context()); err != nil {
		t.Fatal(err)
	}

	if _, ok := server.Release(); !ok {
		t.Error("the program has not answered")
	}
}

func TestWaitReadyEndsWithTheContextWhenTheProgramDoesNotAnswer(t *testing.T) {
	t.Parallel()
	path, _ := fakeProgram(t, "exec /bin/sleep 60")
	server := startFake(t, path, "/other/mobius.db", "/other/bun.sock")
	ctx, cancel := context.WithTimeout(t.Context(), 200*time.Millisecond)
	defer cancel()

	err := server.WaitReady(ctx)

	if !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("error = %v", err)
	}
}
