package runner

import (
	"context"
	"encoding/base64"
	"errors"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
)

func gitIn(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", "-c", "user.name=Test", "-c", "user.email=test@example.com")
	cmd.Args = append(cmd.Args, args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v: %s", args, err, out)
	}
}

func remove(t *testing.T, path string) {
	t.Helper()
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
}

func TestRemoveWorktreeRemovesTheWorktreeThatAKilledAddLeft(t *testing.T) {
	tests := []struct {
		name  string
		leave func(t *testing.T, bare, dir string)
	}{
		{"a locked worktree", func(t *testing.T, bare, dir string) {
			gitIn(t, bare, "worktree", "add", "--lock", "--reason", "initializing", "--no-checkout", dir, "main")
		}},
		{"a locked record with no commondir", func(t *testing.T, bare, dir string) {
			gitIn(t, bare, "worktree", "add", "--lock", "--reason", "initializing", "--detach", dir, "main")
			remove(t, filepath.Join(bare, "worktrees", filepath.Base(dir), "commondir"))
		}},
		{"a locked worktree with no .git file", func(t *testing.T, bare, dir string) {
			gitIn(t, bare, "worktree", "add", "--lock", "--reason", "initializing", "--detach", dir, "main")
			remove(t, filepath.Join(dir, ".git"))
		}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			dataDir := t.TempDir()
			source := filepath.Join(dataDir, "source")
			if err := os.Mkdir(source, 0o750); err != nil {
				t.Fatal(err)
			}
			gitIn(t, source, "init", "--initial-branch=main")
			gitIn(t, source, "commit", "--allow-empty", "-m", "first")
			bare := bareDir(dataDir, "acme/shop")
			gitIn(t, dataDir, "clone", "--bare", source, bare)
			dir := filepath.Join(dataDir, "worktree")
			tt.leave(t, bare, dir)

			if err := RemoveWorktree(context.Background(), dataDir, "acme/shop", dir); err != nil {
				t.Fatal(err)
			}
			if _, err := os.Stat(dir); !os.IsNotExist(err) {
				t.Errorf("stat dir = %v, want not exist", err)
			}
			records, err := os.ReadDir(filepath.Join(bare, "worktrees"))
			if err == nil && len(records) != 0 {
				t.Errorf("worktree records = %v", records)
			}
			if err := AddDetachedWorktree(context.Background(), dataDir, "acme/shop", dir, "main"); err != nil {
				t.Errorf("add the worktree again: %v", err)
			}
		})
	}
}

func TestAddWorktreeUsesThePathOfAWorktreeWhoseDirectoryWasRemoved(t *testing.T) {
	dataDir := t.TempDir()
	source := filepath.Join(dataDir, "source")
	if err := os.Mkdir(source, 0o750); err != nil {
		t.Fatal(err)
	}
	gitIn(t, source, "init", "--initial-branch=main")
	gitIn(t, source, "commit", "--allow-empty", "-m", "first")
	bare := bareDir(dataDir, "acme/shop")
	gitIn(t, dataDir, "clone", "--bare", source, bare)
	if err := worktreeConfig(t.Context(), dataDir, bare); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(dataDir, "task-41")
	if err := AddWorktree(t.Context(), dataDir, "acme/shop", dir, "mobius/41", "main", "Mobius", "mobius@example.com"); err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}

	if err := AddWorktree(t.Context(), dataDir, "acme/shop", dir, "mobius/41", "main", "Mobius", "mobius@example.com"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, ".git")); err != nil {
		t.Error(err)
	}
}

func shortStall(t *testing.T) {
	t.Helper()
	limit, seconds := LowSpeedLimit, LowSpeedTime
	LowSpeedLimit, LowSpeedTime = 1000, 1
	t.Cleanup(func() { LowSpeedLimit, LowSpeedTime = limit, seconds })
}

// stalledServer gives the URL of a repository whose server reads each request and then sends nothing.
func stalledServer(t *testing.T) string {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		<-r.Context().Done()
	}))
	t.Cleanup(server.Close)
	return server.URL + "/acme/shop.git"
}

func TestFetchFailsAfterTheStallLimitOfAStalledClone(t *testing.T) {
	shortStall(t)
	dataDir := t.TempDir()

	start := time.Now()
	err := Fetch(context.Background(), dataDir, "acme/shop", stalledServer(t), "token")

	if err == nil || !strings.Contains(err.Error(), "too slow") {
		t.Fatalf("err = %v, want the stall error of git", err)
	}
	if elapsed := time.Since(start); elapsed > 20*time.Second {
		t.Errorf("elapsed = %v", elapsed)
	}
	if _, err := os.Stat(bareDir(dataDir, "acme/shop")); !os.IsNotExist(err) {
		t.Errorf("stat bare = %v, want not exist", err)
	}
}

func TestFetchFailsAfterTheStallLimitOfAStalledFetchAndLeavesNoLock(t *testing.T) {
	dataDir := t.TempDir()
	source := filepath.Join(dataDir, "source")
	if err := os.Mkdir(source, 0o750); err != nil {
		t.Fatal(err)
	}
	gitIn(t, source, "init", "--initial-branch=main")
	gitIn(t, source, "commit", "--allow-empty", "-m", "first")
	if err := Fetch(context.Background(), dataDir, "acme/shop", source, ""); err != nil {
		t.Fatal(err)
	}
	bare := bareDir(dataDir, "acme/shop")
	gitIn(t, bare, "remote", "set-url", "origin", stalledServer(t))
	shortStall(t)

	start := time.Now()
	err := Fetch(context.Background(), dataDir, "acme/shop", "", "token")

	if err == nil || !strings.Contains(err.Error(), "too slow") {
		t.Fatalf("err = %v, want the stall error of git", err)
	}
	if elapsed := time.Since(start); elapsed > 20*time.Second {
		t.Errorf("elapsed = %v", elapsed)
	}
	err = filepath.WalkDir(bare, func(path string, _ fs.DirEntry, err error) error {
		if err == nil && strings.HasSuffix(path, ".lock") {
			t.Errorf("lock file %s", path)
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestGitSendsTheTokenHeaderAndTheStallLimit(t *testing.T) {
	cmd := git(context.Background(), t.TempDir(), t.TempDir(), "secret", "fetch")

	want := []string{
		"GIT_CONFIG_COUNT=3",
		"GIT_CONFIG_KEY_0=http.lowSpeedLimit", "GIT_CONFIG_VALUE_0=" + strconv.Itoa(LowSpeedLimit),
		"GIT_CONFIG_KEY_1=http.lowSpeedTime", "GIT_CONFIG_VALUE_1=" + strconv.Itoa(LowSpeedTime),
		"GIT_CONFIG_KEY_2=http.extraHeader",
		"GIT_CONFIG_VALUE_2=AUTHORIZATION: basic " + base64.StdEncoding.EncodeToString([]byte("x-access-token:secret")),
	}
	for _, entry := range want {
		if !slices.Contains(cmd.Env, entry) {
			t.Errorf("env has no %q", entry)
		}
	}
	if without := git(context.Background(), t.TempDir(), t.TempDir(), "", "fetch"); !slices.Contains(without.Env, "GIT_CONFIG_COUNT=2") {
		t.Errorf("env with no token = %q", without.Env)
	}
}

func TestFetchSendsTheTokenHeader(t *testing.T) {
	var header atomic.Value
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		header.Store(r.Header.Get("Authorization"))
		http.NotFound(w, r)
	}))
	t.Cleanup(server.Close)

	if err := Fetch(context.Background(), t.TempDir(), "acme/shop", server.URL+"/acme/shop.git", "secret"); err == nil {
		t.Fatal("fetch from a missing repository succeeded")
	}

	want := "basic " + base64.StdEncoding.EncodeToString([]byte("x-access-token:secret"))
	if got, _ := header.Load().(string); !strings.EqualFold(got, want) {
		t.Errorf("Authorization = %q, want %q", got, want)
	}
}

func TestPullAbortsAMergeWithConflicts(t *testing.T) {
	t.Setenv("GIT_COMMITTER_NAME", "Test")
	t.Setenv("GIT_COMMITTER_EMAIL", "test@example.com")
	dataDir := t.TempDir()
	source := filepath.Join(dataDir, "source")
	if err := os.Mkdir(source, 0o750); err != nil {
		t.Fatal(err)
	}
	write := func(dir, content string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	gitIn(t, source, "init", "--initial-branch=main")
	write(source, "base\n")
	gitIn(t, source, "add", ".")
	gitIn(t, source, "commit", "-m", "first")
	gitIn(t, dataDir, "clone", "--bare", source, bareDir(dataDir, "acme/shop"))
	worktree := filepath.Join(dataDir, "worktree")
	if err := AddDetachedWorktree(context.Background(), dataDir, "acme/shop", worktree, "main"); err != nil {
		t.Fatal(err)
	}
	gitIn(t, worktree, "checkout", "-b", "pushed")
	write(worktree, "pushed\n")
	gitIn(t, worktree, "commit", "-am", "pushed")
	gitIn(t, worktree, "update-ref", "refs/remotes/origin/feature", "HEAD")
	gitIn(t, worktree, "checkout", "-b", "feature", "main")
	write(worktree, "rewritten\n")
	gitIn(t, worktree, "commit", "-am", "rewritten")

	err := Pull(context.Background(), dataDir, worktree, "feature")

	if !errors.Is(err, ErrMergeConflict) {
		t.Fatalf("Pull = %v, want ErrMergeConflict", err)
	}
	if status, err := run(git(context.Background(), dataDir, worktree, "", "status", "--porcelain")); err != nil || status != "" {
		t.Errorf("status = %q, %v, want clean", status, err)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "repos", "acme", "shop.git", "worktrees", "worktree", "MERGE_HEAD")); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("stat MERGE_HEAD = %v, want not exist", err)
	}
}

func TestHasUncommittedChangesFindsAChangeAndANewFileAndIgnoresACommit(t *testing.T) {
	dataDir := t.TempDir()
	worktree := filepath.Join(dataDir, "worktree")
	if err := os.Mkdir(worktree, 0o750); err != nil {
		t.Fatal(err)
	}
	gitIn(t, worktree, "init", "--initial-branch=main")
	has := func() bool {
		t.Helper()
		found, err := HasUncommittedChanges(context.Background(), dataDir, worktree)
		if err != nil {
			t.Fatal(err)
		}
		return found
	}
	if has() {
		t.Error("an empty worktree has changes")
	}
	if err := os.WriteFile(filepath.Join(worktree, "a.txt"), []byte("a\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if !has() {
		t.Error("a new file is not a change")
	}
	gitIn(t, worktree, "add", ".")
	gitIn(t, worktree, "commit", "-m", "first")
	if has() {
		t.Error("a commit is a change")
	}
}

const sshURL = "ssh://transport.invalid/acme/shop.git"

// transport gives the GIT_SSH_COMMAND value of a transport child that writes its pid to the returned file and then
// runs command. The test kills the child at its end, also when the test fails.
func transport(t *testing.T, command string) (ssh, pidFile string) {
	t.Helper()
	pidFile = filepath.Join(t.TempDir(), "pid")
	ssh = "sh -c 'echo $$ > " + pidFile + "; exec " + command + "' --"
	t.Cleanup(func() {
		if pid, ok := readPid(pidFile); ok {
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
	})
	return ssh, pidFile
}

func readPid(file string) (int, bool) {
	content, err := os.ReadFile(filepath.Clean(file))
	if err != nil {
		return 0, false
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(content)))
	return pid, err == nil
}

func waitForPid(t *testing.T, file string) int {
	t.Helper()
	return testkit.WaitForValue(t, func() (int, bool) { return readPid(file) })
}

func waitForStop(t *testing.T, pid int) {
	t.Helper()
	testkit.WaitFor(t, func() bool { return errors.Is(syscall.Kill(pid, 0), syscall.ESRCH) })
}

func TestAKillOfTheProcessGroupOfAFetchAlsoStopsTheTransportChild(t *testing.T) {
	ssh, pidFile := transport(t, "sleep 600")
	helper := exec.Command("sh", "-c", `exec "$MOBIUS_TEST_BINARY"`)
	helper.Env = append(os.Environ(), "MOBIUS_TEST_BINARY="+os.Args[0], "MOBIUS_FETCH_HELPER="+t.TempDir(), "GIT_SSH_COMMAND="+ssh, "GIT_SSH_VARIANT=simple")
	helper.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := helper.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = syscall.Kill(-helper.Process.Pid, syscall.SIGKILL)
		_ = helper.Wait()
	})
	pid := waitForPid(t, pidFile)

	if err := syscall.Kill(-helper.Process.Pid, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}

	waitForStop(t, pid)
}

func TestFetchReturnsAtTheEndOfItsContextAndStopsATransportChildThatEndsWithItsInput(t *testing.T) {
	ssh, pidFile := transport(t, "cat >/dev/null")
	t.Setenv("GIT_SSH_COMMAND", ssh)
	t.Setenv("GIT_SSH_VARIANT", "simple")
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	done := make(chan error, 1)
	go func() { done <- Fetch(ctx, t.TempDir(), "acme/shop", sshURL, "") }()
	pid := waitForPid(t, pidFile)

	cancel()

	select {
	case err := <-done:
		if err == nil {
			t.Error("Fetch gave no error")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Fetch did not return after the end of its context")
	}
	waitForStop(t, pid)
}

func remoteRepository(t *testing.T, commit bool) string {
	t.Helper()
	remote := filepath.Join(t.TempDir(), "shop.git")
	if err := os.Mkdir(remote, 0o750); err != nil {
		t.Fatal(err)
	}
	gitIn(t, remote, "init", "--bare", "--initial-branch=main")
	if commit {
		work := t.TempDir()
		gitIn(t, work, "init", "--initial-branch=main")
		gitIn(t, work, "commit", "--allow-empty", "-m", "first")
		gitIn(t, work, "push", remote, "main:refs/heads/main")
	}
	return remote
}

func gitOutput(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", "-c", "core.hooksPath=/dev/null")
	cmd.Args = append(cmd.Args, args...)
	cmd.Dir = dir
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("git %v: %v", args, err)
	}
	return strings.TrimSpace(string(out))
}

func TestHasRemoteBranchesTellsIfTheFetchGotABranch(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	remote := remoteRepository(t, true)
	before := gitOutput(t, remote, "rev-parse", "main")
	if err := Fetch(ctx, dataDir, "acme/shop", remote, ""); err != nil {
		t.Fatal(err)
	}
	if got, err := HasRemoteBranches(ctx, dataDir, "acme/shop"); err != nil || !got {
		t.Errorf("HasRemoteBranches = %v, %v, want true", got, err)
	}
	if after := gitOutput(t, remote, "rev-parse", "main"); after != before {
		t.Errorf("main = %s, want %s", after, before)
	}

	empty := remoteRepository(t, false)
	if err := Fetch(ctx, dataDir, "acme/garden", empty, ""); err != nil {
		t.Fatal(err)
	}
	if got, err := HasRemoteBranches(ctx, dataDir, "acme/garden"); err != nil || got {
		t.Errorf("HasRemoteBranches of an empty remote = %v, %v, want false", got, err)
	}
}

func TestHasRemoteBranchesIsTrueWhenOnlyAnotherBranchHasCommits(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	remote := remoteRepository(t, true)
	gitIn(t, remote, "branch", "master", "main")
	gitIn(t, remote, "symbolic-ref", "HEAD", "refs/heads/master")
	gitIn(t, remote, "branch", "-D", "main")
	before := gitOutput(t, remote, "rev-parse", "master")
	if err := Fetch(ctx, dataDir, "acme/shop", remote, ""); err != nil {
		t.Fatal(err)
	}

	if got, err := HasRemoteBranches(ctx, dataDir, "acme/shop"); err != nil || !got {
		t.Errorf("HasRemoteBranches = %v, %v, want true", got, err)
	}
	if after := gitOutput(t, remote, "rev-parse", "master"); after != before {
		t.Errorf("master = %s, want %s", after, before)
	}
}

func TestStartBranchPushesACommitOfTheEmptyTree(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	remote := remoteRepository(t, false)
	if err := Fetch(ctx, dataDir, "acme/shop", remote, ""); err != nil {
		t.Fatal(err)
	}

	if err := StartBranch(ctx, dataDir, "acme/shop", remote, "", "main", "bot", "bot@example.com"); err != nil {
		t.Fatal(err)
	}

	if log := gitOutput(t, remote, "log", "--format=%s by %an <%ae>, %cn <%ce>", "main"); log != "Start by bot <bot@example.com>, bot <bot@example.com>" {
		t.Errorf("log = %s", log)
	}
	if tree := gitOutput(t, remote, "rev-parse", "main^{tree}"); tree != emptyTree {
		t.Errorf("tree = %s", tree)
	}
	if got, err := HasRemoteBranches(ctx, dataDir, "acme/shop"); err != nil || !got {
		t.Errorf("HasRemoteBranches = %v, %v", got, err)
	}
}

func TestStartBranchKeepsTheCommitThatAPersonPushedFirst(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	remote := remoteRepository(t, false)
	if err := Fetch(ctx, dataDir, "acme/shop", remote, ""); err != nil {
		t.Fatal(err)
	}
	work := t.TempDir()
	gitIn(t, work, "init", "--initial-branch=main")
	gitIn(t, work, "commit", "--allow-empty", "-m", "Add the readme")
	gitIn(t, work, "push", remote, "main:refs/heads/main")
	pushed := gitOutput(t, remote, "rev-parse", "main")

	if err := StartBranch(ctx, dataDir, "acme/shop", remote, "", "main", "bot", "bot@example.com"); err != nil {
		t.Fatal(err)
	}

	if got := gitOutput(t, remote, "rev-parse", "main"); got != pushed {
		t.Errorf("main of the remote = %s, want %s", got, pushed)
	}
	if got := gitOutput(t, bareDir(dataDir, "acme/shop"), "rev-parse", "origin/main"); got != pushed {
		t.Errorf("origin/main = %s, want %s", got, pushed)
	}
}

func TestStartBranchReturnsTheErrorOfAPushThatLeavesNoBranch(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	remote := remoteRepository(t, false)
	gitIn(t, remote, "config", "receive.hideRefs", "refs/heads")
	if err := Fetch(ctx, dataDir, "acme/shop", remote, ""); err != nil {
		t.Fatal(err)
	}

	if err := StartBranch(ctx, dataDir, "acme/shop", remote, "", "main", "bot", "bot@example.com"); err == nil {
		t.Error("StartBranch to a remote that refuses the push succeeded")
	}
}

func TestChangedLinesGivesTheLinesOfThePullRequestAcrossACleanMergeOfAChangeOfAnotherLine(t *testing.T) {
	dataDir := t.TempDir()
	source := filepath.Join(dataDir, "source")
	if err := os.Mkdir(source, 0o750); err != nil {
		t.Fatal(err)
	}
	write := func(content string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(source, "a.txt"), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	gitIn(t, source, "init", "--initial-branch=main")
	write("1\n2\n3\n4\n5\n6\n7\n8\n9\n")
	gitIn(t, source, "add", ".")
	gitIn(t, source, "commit", "-m", "first")
	oldMain := gitOutput(t, source, "rev-parse", "HEAD")
	gitIn(t, source, "switch", "--create", "feature")
	write("one\n2\n3\n4\n5\n6\n7\n8\nnine\n")
	gitIn(t, source, "commit", "--all", "-m", "change two lines")
	oldHead := gitOutput(t, source, "rev-parse", "HEAD")
	gitIn(t, source, "switch", "main")
	write("1\n2\n3\n4\nfive\n6\n7\n8\n9\n")
	gitIn(t, source, "commit", "--all", "-m", "change another line")
	middleMain := gitOutput(t, source, "rev-parse", "HEAD")
	gitIn(t, source, "switch", "feature")
	gitIn(t, source, "merge", "--no-edit", "main")
	middleHead := gitOutput(t, source, "rev-parse", "HEAD")
	gitIn(t, source, "switch", "main")
	write("one\n2\n3\n4\nfive\n6\n7\n8\n9\n")
	gitIn(t, source, "commit", "--all", "-m", "change a line of the pull request")
	newMain := gitOutput(t, source, "rev-parse", "HEAD")
	gitIn(t, source, "switch", "feature")
	gitIn(t, source, "merge", "--no-edit", "main")
	newHead := gitOutput(t, source, "rev-parse", "HEAD")
	gitIn(t, dataDir, "clone", "--bare", source, bareDir(dataDir, "acme/shop"))
	ctx := context.Background()

	old, err := ChangedLines(ctx, dataDir, "acme/shop", oldMain, oldHead)
	if err != nil {
		t.Fatal(err)
	}
	middle, err := ChangedLines(ctx, dataDir, "acme/shop", middleMain, middleHead)
	if err != nil {
		t.Fatal(err)
	}
	updated, err := ChangedLines(ctx, dataDir, "acme/shop", newMain, newHead)
	if err != nil {
		t.Fatal(err)
	}

	want := []ChangedLine{{"a.txt", "-1"}, {"a.txt", "+one"}, {"a.txt", "-9"}, {"a.txt", "+nine"}}
	if !slices.Equal(old, want) {
		t.Errorf("lines of the first head = %v, want %v", old, want)
	}
	if !slices.Equal(middle, want) {
		t.Errorf("lines after the merge of another line = %v, want %v", middle, want)
	}
	if wantUpdated := []ChangedLine{{"a.txt", "-9"}, {"a.txt", "+nine"}}; !slices.Equal(updated, wantUpdated) {
		t.Errorf("lines after the merge of a line of the pull request = %v, want %v", updated, wantUpdated)
	}
}
