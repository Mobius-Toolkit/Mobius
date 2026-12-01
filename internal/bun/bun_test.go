package bun_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/bun"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
)

// fakeProgramMode makes the shell script of a fake program executable.
const fakeProgramMode = 0o700

// fakeProgram writes a shell script that appends a line with its MOBIUS_DB, MOBIUS_SOCKET, MOBIUS_GITHUB_API_URL,
// MOBIUS_AGENT_PATH and MOBIUS_POLL_SECONDS to the file started in dir, and then runs body. It gives the path of the
// script and of the file started.
func fakeProgram(t *testing.T, body string) (string, string) {
	t.Helper()
	dir := t.TempDir()
	started := filepath.Join(dir, "started")
	script := "#!/bin/sh\necho \"$MOBIUS_DB $MOBIUS_SOCKET $MOBIUS_GITHUB_API_URL $MOBIUS_AGENT_PATH $MOBIUS_POLL_SECONDS\" >> " + started + "\n" + body + "\n"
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
	server, err := bun.Start(path, db, socket, "https://api.github.com", "/agents/bin", 90*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(server.Stop)
	return server
}

func TestTheHostStartsTheProgramWithTheDatabaseTheSocketTheGitHubAPITheAgentPathAndThePollInterval(t *testing.T) {
	t.Parallel()
	path, started := fakeProgram(t, "")

	startFake(t, path, "/data/mobius.db", "/data/bun.sock")

	got := testkit.WaitForValue(t, func() ([]string, bool) { lines := starts(t, started); return lines, len(lines) > 0 })
	if got[0] != "/data/mobius.db /data/bun.sock https://api.github.com /agents/bin 90" {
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

	_, err := bun.Start(path, "/data/mobius.db", "/data/bun.sock", "https://api.github.com", "/agents/bin", 90*time.Second)

	if err == nil || !strings.Contains(err.Error(), path) {
		t.Errorf("error = %v", err)
	}
}
