package runner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/coder/acp-go-sdk"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
)

func TestMain(m *testing.M) {
	if os.Getenv("MOBIUS_FAKE_SLEEPER") == "1" {
		os.Exit(sleepWithPid())
	}
	if filepath.Base(os.Args[0]) == "gh" {
		os.Exit(GH(os.Args[1:], os.Getenv))
	}
	if filepath.Base(os.Args[0]) == "mobius-port" {
		os.Exit(Port(os.Args[1:], os.Getenv, os.Stdout, os.Stderr))
	}
	if filepath.Base(os.Args[0]) == "check" {
		if os.Getenv("MOBIUS_FAKE_DETACHED") == "1" {
			os.Exit(waitWithDetached())
		}
		os.Exit(printNiceValue())
	}
	if dataDir := os.Getenv("MOBIUS_FETCH_HELPER"); dataDir != "" {
		err := Fetch(context.Background(), dataDir, "acme/shop", sshURL, "")
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	if os.Getenv("MOBIUS_FAKE_AGENT") == "1" {
		if outcome := os.Getenv("MOBIUS_FAKE_STEERING"); outcome != "" {
			runSteeringAgent(outcome)
			return
		}
		runFakeAgent()
		return
	}
	testkit.Main(m)
}

func TestFindGivesTheFileOfAnExecutableProgram(t *testing.T) {
	dir := t.TempDir()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(exe, filepath.Join(dir, "gh")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "curl"), []byte("#!/bin/sh\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	if got := Find("gh", dir); got != filepath.Join(dir, "gh") {
		t.Errorf("Find gh = %q", got)
	}
	if got := Find("curl", dir); got != "" {
		t.Errorf("Find curl = %q", got)
	}
	if got := Find("git", dir); got != "" {
		t.Errorf("Find git = %q", got)
	}
}

func TestCommandHasTheAgentEnvironmentAndNoGitHubToken(t *testing.T) {
	t.Setenv("GH_TOKEN", "ghs_secret")
	t.Setenv("GITHUB_TOKEN", "ghs_secret")
	t.Setenv("MOBIUS_GH_SESSION_URL", "http://127.0.0.1:1/gh-token/parent")
	t.Setenv("MOBIUS_GH_MARK", "— Lead of #1")
	dataDir := t.TempDir()

	cmd := command(context.Background(), "/bin/agent", "/work", dataDir, "/usr/bin:/bin", "", "", "")

	if cmd.Dir != "/work" {
		t.Errorf("dir = %q", cmd.Dir)
	}
	for _, entry := range []string{
		"GH_CONFIG_DIR=" + filepath.Join(dataDir, "agent-env", "gh-config"),
		"GIT_CONFIG_GLOBAL=" + filepath.Join(dataDir, "agent-env", "gitconfig"),
		"GIT_TERMINAL_PROMPT=0",
		"PATH=" + filepath.Join(dataDir, "agent-env", "bin") + ":/usr/bin:/bin",
	} {
		if !slices.Contains(cmd.Env, entry) {
			t.Errorf("env has no %s", entry)
		}
	}
	for _, entry := range cmd.Env {
		if strings.HasPrefix(entry, "GH_TOKEN=") || strings.HasPrefix(entry, "GITHUB_TOKEN=") || strings.HasPrefix(entry, "MOBIUS_GH_SESSION_URL=") || strings.HasPrefix(entry, "MOBIUS_GH_MARK=") {
			t.Errorf("env has %s", entry)
		}
	}
}

func TestACommandWithAGHTokenURLHasTheURL(t *testing.T) {
	cmd := command(context.Background(), "/bin/agent", "/work", t.TempDir(), "/usr/bin:/bin", "http://127.0.0.1:6363/gh-token/key", "", "")

	if !slices.Contains(cmd.Env, "MOBIUS_GH_SESSION_URL=http://127.0.0.1:6363/gh-token/key") {
		t.Errorf("env = %v", cmd.Env)
	}
}

func TestACommandWithAGHMarkHasTheMark(t *testing.T) {
	cmd := command(context.Background(), "/bin/agent", "/work", t.TempDir(), "/usr/bin:/bin", "", "— Lead of #1", "")

	if !slices.Contains(cmd.Env, "MOBIUS_GH_MARK=— Lead of #1") {
		t.Errorf("env = %v", cmd.Env)
	}
}

// SENSITIVE_ENV_PATTERN of scrubbedParentEnv in @deepseek-ai/dsh-subprocess drops each environment name that it
// matches, and each name with the prefix DSH_.
var dshSensitiveEnv = regexp.MustCompile(`(?i)KEY|PASSWORD|SECRET|TOKEN`)

func dshDropsEnv(name string) bool {
	return dshSensitiveEnv.MatchString(name) || strings.HasPrefix(strings.ToUpper(name), "DSH_")
}

func TestTheMarkEnvironmentOfAnAgentPassesTheDSHEnvironmentFilter(t *testing.T) {
	if dshDropsEnv(markEnv) {
		t.Errorf("dsh drops %s from the environment of a shell command", markEnv)
	}
}

func TestTheGHEnvironmentOfAnAgentPassesTheDSHEnvironmentFilter(t *testing.T) {
	cmd := command(context.Background(), "/bin/agent", "/work", t.TempDir(), "/usr/bin:/bin", "http://127.0.0.1:6363/gh-token/key", "— Lead of #1", "")

	kept := map[string]bool{}
	for _, entry := range cmd.Env {
		name, _, _ := strings.Cut(entry, "=")
		if !dshDropsEnv(name) {
			kept[name] = true
		}
	}
	for _, name := range []string{ghURLEnv, ghMarkEnv} {
		if !kept[name] {
			t.Errorf("dsh drops %s from the environment of a shell command", name)
		}
	}
}

// lastEnv gives the last value of name in env, which is the value that exec.Cmd gives the process.
func lastEnv(env []string, name string) string {
	value := ""
	for _, entry := range env {
		if got, ok := strings.CutPrefix(entry, name+"="); ok {
			value = got
		}
	}
	return value
}

func TestDSHGetsTheDangerFullAccessModeAndNoOtherHarnessGetsIt(t *testing.T) {
	t.Setenv("DSH_PERMISSION_MODE", "workspace-write")
	dir := t.TempDir()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, harness := range config.Harnesses {
		if err := os.Symlink(exe, filepath.Join(dir, Program(harness))); err != nil {
			t.Fatal(err)
		}
	}

	cmd, err := harnessCommand(context.Background(), config.DSH, 0, false, "/work", t.TempDir(), dir, "", "", "")
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"--profile", "acp"}; !slices.Equal(cmd.Args[1:], want) {
		t.Errorf("args = %v, want %v", cmd.Args, want)
	}
	if got := lastEnv(cmd.Env, "DSH_PERMISSION_MODE"); got != "danger-full-access" {
		t.Errorf("dsh DSH_PERMISSION_MODE = %q, want danger-full-access", got)
	}

	for _, harness := range config.Harnesses {
		if harness == config.DSH {
			continue
		}
		cmd, err := harnessCommand(context.Background(), harness, 0, false, "/work", t.TempDir(), dir, "", "", "")
		if err != nil {
			t.Fatal(err)
		}
		if got := lastEnv(cmd.Env, "DSH_PERMISSION_MODE"); got != "workspace-write" {
			t.Errorf("%s DSH_PERMISSION_MODE = %q, want the inherited workspace-write", harness, got)
		}
	}
}

func TestOnlyClaudeCodeWithAContextGetsTheContextWindow(t *testing.T) {
	t.Setenv(contextWindowEnv, "inherited")
	dir := t.TempDir()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, harness := range config.Harnesses {
		if err := os.Symlink(exe, filepath.Join(dir, Program(harness))); err != nil {
			t.Fatal(err)
		}
	}

	for _, c := range []struct {
		name    string
		harness config.Harness
		context int
		want    string
	}{
		{"claude-code with a context", config.ClaudeCode, 200000, "200000"},
		{"claude-code with no context", config.ClaudeCode, 0, ""},
		{"dsh with a context", config.DSH, 200000, ""},
	} {
		cmd, err := harnessCommand(context.Background(), c.harness, c.context, false, "/work", t.TempDir(), dir, "", "", "")
		if err != nil {
			t.Fatal(err)
		}
		if got := lastEnv(cmd.Env, contextWindowEnv); got != c.want {
			t.Errorf("%s: %s = %q, want %q", c.name, contextWindowEnv, got, c.want)
		}
	}
}

func TestOnlyClaudeCodeWithTheShortCacheGetsTheFiveMinuteSwitch(t *testing.T) {
	t.Setenv(shortCacheEnv, "inherited")
	dir := t.TempDir()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, harness := range config.Harnesses {
		if err := os.Symlink(exe, filepath.Join(dir, Program(harness))); err != nil {
			t.Fatal(err)
		}
	}

	for _, c := range []struct {
		name       string
		harness    config.Harness
		shortCache bool
		want       string
	}{
		{"claude-code with the short cache", config.ClaudeCode, true, "1"},
		{"claude-code with no short cache", config.ClaudeCode, false, ""},
		{"dsh with the short cache", config.DSH, true, ""},
	} {
		cmd, err := harnessCommand(context.Background(), c.harness, 0, c.shortCache, "/work", t.TempDir(), dir, "", "", "")
		if err != nil {
			t.Fatal(err)
		}
		if got := lastEnv(cmd.Env, shortCacheEnv); got != c.want {
			t.Errorf("%s: %s = %q, want %q", c.name, shortCacheEnv, got, c.want)
		}
	}
}

func TestPermissionSelectsTheFirstAllowOption(t *testing.T) {
	outcome := permission([]acp.PermissionOption{
		{OptionId: "reject", Kind: acp.PermissionOptionKindRejectOnce},
		{OptionId: "always", Kind: acp.PermissionOptionKindAllowAlways},
		{OptionId: "once", Kind: acp.PermissionOptionKindAllowOnce},
	})

	if outcome.Selected == nil || outcome.Selected.OptionId != "always" {
		t.Errorf("outcome = %+v", outcome)
	}
}

func TestPermissionWithNoAllowOptionIsCancelled(t *testing.T) {
	outcome := permission([]acp.PermissionOption{{OptionId: "reject", Kind: acp.PermissionOptionKindRejectAlways}})

	if outcome.Cancelled == nil || outcome.Selected != nil {
		t.Errorf("outcome = %+v", outcome)
	}
}

// fakeAgentDir gives a directory with the fake agent as the program of Claude Code and of Antigravity.
func fakeAgentDir(t *testing.T) string {
	t.Setenv("MOBIUS_FAKE_AGENT", "1")
	dir := t.TempDir()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, harness := range []config.Harness{config.ClaudeCode, config.Antigravity} {
		if err := os.Symlink(exe, filepath.Join(dir, Program(harness))); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func startFakeAgent(t *testing.T, updates func(json.RawMessage, bool)) *Session {
	return startFakeAgentAt(t, "http://127.0.0.1:1/mcp/key", updates)
}

func startFakeAgentAt(t *testing.T, mcpURL string, updates func(json.RawMessage, bool)) *Session {
	dir := fakeAgentDir(t)
	session, err := Start(context.Background(), config.ClaudeCode, 0, false, false, dir, dir, dir, mcpURL, nil, "", "", "", updates)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(session.Close)
	return session
}

func TestSessionGivesTheMCPServerSetsTheOptionsAndAllowsTools(t *testing.T) {
	var message strings.Builder
	session := startFakeAgent(t, func(params json.RawMessage, _ bool) {
		var notification struct {
			Update struct {
				SessionUpdate string `json:"sessionUpdate"`
				Content       struct {
					Text string `json:"text"`
				} `json:"content"`
			} `json:"update"`
		}
		if err := json.Unmarshal(params, &notification); err != nil {
			t.Error(err)
		}
		if notification.Update.SessionUpdate == "agent_message_chunk" {
			message.WriteString(notification.Update.Content.Text)
		}
	})
	ctx := context.Background()

	if err := session.Configure(ctx, "sonnet", "low"); err != nil {
		t.Fatal(err)
	}
	result, err := session.Prompt(ctx, "Call list_tasks.", nil)
	if err != nil {
		t.Fatal(err)
	}

	if result.StopReason != acp.StopReasonEndTurn {
		t.Errorf("stop reason = %s", result.StopReason)
	}
	want := `mcp [{"headers":[],"name":"mobius","type":"http","url":"http://127.0.0.1:1/mcp/key"}]; set model=sonnet effort=low mode=bypassPermissions; permission always`
	if message.String() != want {
		t.Errorf("message = %s", message.String())
	}
}

func TestStartWithNoMCPURLGivesNoMCPServer(t *testing.T) {
	var message strings.Builder
	session := startFakeAgentAt(t, "", func(params json.RawMessage, _ bool) {
		var notification struct {
			Update struct {
				Content struct {
					Text string `json:"text"`
				} `json:"content"`
			} `json:"update"`
		}
		if err := json.Unmarshal(params, &notification); err != nil {
			t.Error(err)
		}
		message.WriteString(notification.Update.Content.Text)
	})

	if _, err := session.Prompt(context.Background(), "Say the servers.", nil); err != nil {
		t.Fatal(err)
	}

	if want := "mcp []; set ; permission always"; message.String() != want {
		t.Errorf("message = %s, want %s", message.String(), want)
	}
}

func startDSH(t *testing.T, updates func(json.RawMessage, bool)) *Session {
	t.Setenv("MOBIUS_FAKE_AGENT", "1")
	t.Setenv("MOBIUS_FAKE_DSH", "1")
	dir := t.TempDir()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(exe, filepath.Join(dir, "dsh")); err != nil {
		t.Fatal(err)
	}
	session, err := Start(context.Background(), config.DSH, 0, false, false, dir, dir, dir, "http://127.0.0.1:1/mcp/key", nil, "", "", "", updates)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(session.Close)
	return session
}

func TestDSHRunsWithTheACPProfileAndGetsTheModelAndTheEffortByTheirCategories(t *testing.T) {
	var message strings.Builder
	session := startDSH(t, func(params json.RawMessage, _ bool) {
		var notification struct {
			Update struct {
				Content struct {
					Text string `json:"text"`
				} `json:"content"`
			} `json:"update"`
		}
		if err := json.Unmarshal(params, &notification); err != nil {
			t.Error(err)
		}
		message.WriteString(notification.Update.Content.Text)
	})
	ctx := context.Background()

	if err := session.Configure(ctx, "deepseek-account/deepseek-v4-pro", "high"); err != nil {
		t.Fatal(err)
	}
	if _, err := session.Prompt(ctx, "Say the options.", nil); err != nil {
		t.Fatal(err)
	}

	want := `mcp [{"headers":[],"name":"mobius","type":"http","url":"http://127.0.0.1:1/mcp/key"}]; set model=["deepseek-account","deepseek-v4-pro"] reasoning_effort=high; permission allow-once; args --profile acp`
	if message.String() != want {
		t.Errorf("message = %s", message.String())
	}
}

func TestDSHModelsAreRouteAndModel(t *testing.T) {
	session := startDSH(t, func(json.RawMessage, bool) {})

	models := session.Models()

	if want := []string{"deepseek-account/deepseek-flash", "deepseek-account/deepseek-v4-pro"}; !slices.Equal(models.Values, want) {
		t.Errorf("values = %v, want %v", models.Values, want)
	}
	if want := "deepseek-official/deepseek-v4-flash"; models.Current != want {
		t.Errorf("current = %s, want %s", models.Current, want)
	}
}

func TestConfigureRefusesADSHModelWithNoRouteAndListsRouteAndModel(t *testing.T) {
	session := startDSH(t, func(json.RawMessage, bool) {})

	err := session.Configure(context.Background(), "deepseek-v4-pro", "")

	want := `dsh refuses model "deepseek-v4-pro", it has: deepseek-account/deepseek-flash, deepseek-account/deepseek-v4-pro`
	if err == nil || err.Error() != want {
		t.Errorf("error = %v", err)
	}
}

func TestCodexGetsNoBrowserSignInAndTheModelTheEffortAndTheFullAccessModeByTheirCategories(t *testing.T) {
	t.Setenv("MOBIUS_FAKE_AGENT", "1")
	t.Setenv("MOBIUS_FAKE_CODEX", "1")
	t.Setenv("NO_BROWSER", "0")
	dir := t.TempDir()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(exe, filepath.Join(dir, "codex-acp")); err != nil {
		t.Fatal(err)
	}
	var message strings.Builder
	session, err := Start(context.Background(), config.Codex, 0, false, false, dir, dir, dir, "http://127.0.0.1:1/mcp/key", nil, "", "", "", func(params json.RawMessage, _ bool) {
		var notification struct {
			Update struct {
				Content struct {
					Text string `json:"text"`
				} `json:"content"`
			} `json:"update"`
		}
		if err := json.Unmarshal(params, &notification); err != nil {
			t.Error(err)
		}
		message.WriteString(notification.Update.Content.Text)
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(session.Close)
	ctx := context.Background()

	if want := []string{"gpt-6-luna", "gpt-5.6-terra"}; !slices.Equal(session.Models().Values, want) {
		t.Errorf("models = %v, want %v", session.Models().Values, want)
	}
	if want := []string{"low", "medium", "high", "xhigh"}; !slices.Equal(session.Efforts().Values, want) {
		t.Errorf("efforts = %v, want %v", session.Efforts().Values, want)
	}
	if err := session.Configure(ctx, "gpt-5.6-terra", "high"); err != nil {
		t.Fatal(err)
	}
	if _, err := session.Prompt(ctx, "Say the options.", nil); err != nil {
		t.Fatal(err)
	}

	want := `mcp [{"headers":[],"name":"mobius","type":"http","url":"http://127.0.0.1:1/mcp/key"}]; set model=gpt-5.6-terra reasoning_effort=high mode=agent-full-access; permission always; NO_BROWSER=1`
	if message.String() != want {
		t.Errorf("message = %s", message.String())
	}
}

func TestModelsOfAnotherHarnessStayAsTheAgentGivesThem(t *testing.T) {
	session := startFakeAgent(t, func(json.RawMessage, bool) {})

	models := session.Models()

	if want := []string{"default", "sonnet"}; !slices.Equal(models.Values, want) || models.Current != "default" {
		t.Errorf("models = %+v", models)
	}
}

// killDetached kills the detached process of dir at the end of the test, also when the test fails.
func killDetached(t *testing.T, dir string) {
	t.Cleanup(func() {
		if pid, ok := readPid(filepath.Join(dir, detachedPidFile)); ok {
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
	})
}

// startAgentWithDetached starts a fake agent that starts a detached process, and gives its working directory.
func startAgentWithDetached(t *testing.T) (*Session, string) {
	dir := fakeAgentDir(t)
	t.Setenv("MOBIUS_FAKE_DETACHED", "1")
	killDetached(t, dir)
	session, err := Start(context.Background(), config.ClaudeCode, 0, false, false, dir, dir, dir, "http://127.0.0.1:1/mcp/key", nil, "", "", "", func(json.RawMessage, bool) {})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(session.Close)
	return session, dir
}

func TestClosingASessionAlsoStopsAProcessThatLeadsItsOwnSession(t *testing.T) {
	session, dir := startAgentWithDetached(t)
	pid := waitForPid(t, filepath.Join(dir, detachedPidFile))

	session.Close()

	waitForStop(t, pid)
}

func TestClosingASessionAfterTheAgentEndedByItselfStopsItsDetachedProcessWithSIGTERM(t *testing.T) {
	session, dir := startAgentWithDetached(t)
	pid := waitForPid(t, filepath.Join(dir, detachedPidFile))
	if err := session.cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}

	session.Close()

	waitForStop(t, pid)
	if _, err := os.Stat(filepath.Join(dir, detachedPidFile+".term")); err != nil {
		t.Errorf("the detached process got no SIGTERM: %v", err)
	}
}

func TestClosingASessionLeavesAProcessThatTheSessionDidNotStart(t *testing.T) {
	other := t.TempDir()
	killDetached(t, other)
	if err := startDetached(other); err != nil {
		t.Fatal(err)
	}
	pid := waitForPid(t, filepath.Join(other, detachedPidFile))
	session, dir := startAgentWithDetached(t)
	waitForPid(t, filepath.Join(dir, detachedPidFile))

	session.Close()

	if err := syscall.Kill(pid, 0); err != nil {
		t.Errorf("the process of another session stopped: %v", err)
	}
}

func checkWorktree(t *testing.T) string {
	t.Helper()
	worktree := t.TempDir()
	if err := os.Mkdir(filepath.Join(worktree, ".mobius"), 0o750); err != nil {
		t.Fatal(err)
	}
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(executable, filepath.Join(worktree, ".mobius", "check")); err != nil {
		t.Fatal(err)
	}
	t.Setenv("MOBIUS_FAKE_DETACHED", "1")
	killDetached(t, worktree)
	return worktree
}

func TestACheckThatEndsByItselfLeavesNoDetachedProcess(t *testing.T) {
	worktree := checkWorktree(t)
	t.Setenv("MOBIUS_FAKE_CHECK_EXITS", "1")

	_, passed, err := Check(t.Context(), t.TempDir(), worktree, os.Getenv("PATH"), "", time.Minute)

	if err != nil || !passed {
		t.Fatalf("Check = %v, %v; want a pass", passed, err)
	}
	waitForStop(t, waitForPid(t, filepath.Join(worktree, detachedPidFile)))
}

func TestTheEndOfACheckAlsoStopsAProcessThatLeadsItsOwnSession(t *testing.T) {
	worktree := checkWorktree(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	ended := make(chan error, 1)
	go func() {
		_, _, err := Check(ctx, t.TempDir(), worktree, os.Getenv("PATH"), "", time.Minute)
		ended <- err
	}()
	pid := waitForPid(t, filepath.Join(worktree, detachedPidFile))

	cancel()

	if err := <-ended; !errors.Is(err, context.Canceled) {
		t.Fatalf("Check error = %v, want a cancel", err)
	}
	waitForStop(t, pid)
}

func TestAStartThatDoesNotAnswerFailsAfterStartTimeoutAndKillsTheAgent(t *testing.T) {
	dir := fakeAgentDir(t)
	t.Setenv("MOBIUS_FAKE_HANG", "1")
	defer func(limit time.Duration) { StartTimeout = limit }(StartTimeout)
	StartTimeout = 200 * time.Millisecond

	_, err := Start(context.Background(), config.ClaudeCode, 0, false, false, dir, dir, dir, "http://127.0.0.1:1/mcp/key", nil, "", "", "", func(json.RawMessage, bool) {})

	if want := "claude-agent-acp: the start took longer than 200ms"; err == nil || err.Error() != want {
		t.Errorf("error = %v, want %s", err, want)
	}
	text, readErr := os.ReadFile(filepath.Clean(filepath.Join(dir, "pid")))
	if readErr != nil {
		t.Fatal(readErr)
	}
	pid, _ := strconv.Atoi(string(text))
	if killErr := syscall.Kill(pid, 0); !errors.Is(killErr, syscall.ESRCH) {
		t.Errorf("the agent runs: %v", killErr)
	}
}

func TestTwoStartsOfAntigravityAtTheSameTimeBothGetASession(t *testing.T) {
	dir := fakeAgentDir(t)
	login := filepath.Join(dir, "login")
	if err := os.WriteFile(login, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("MOBIUS_FAKE_KEYCHAIN", "1")
	defer func(limit time.Duration) { StartTimeout = limit }(StartTimeout)
	StartTimeout = 5 * time.Second
	start := func() (*Session, error) {
		return Start(context.Background(), config.Antigravity, 0, false, false, dir, dir, dir, "", nil, "", "", "", func(json.RawMessage, bool) {})
	}
	type result struct {
		session *Session
		err     error
	}
	first := make(chan result, 1)
	go func() {
		session, err := start()
		first <- result{session, err}
	}()
	testkit.WaitFor(t, func() bool {
		_, err := os.Stat(login)
		return errors.Is(err, os.ErrNotExist)
	})

	second, secondErr := start()
	one := <-first

	if one.err != nil || secondErr != nil {
		t.Errorf("errors = %v, %v", one.err, secondErr)
	}
	for _, session := range []*Session{one.session, second} {
		if session != nil {
			session.Close()
		}
	}
}

func startSteeringAgent(t *testing.T, outcome string) (*Session, string) {
	dir := fakeAgentDir(t)
	t.Setenv("MOBIUS_FAKE_STEERING", outcome)
	session, err := Start(context.Background(), config.ClaudeCode, 0, false, false, dir, dir, dir, "", nil, "", "", "", func(json.RawMessage, bool) {})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(session.Close)
	return session, dir
}

func TestASessionThatDeclaresSteeringSendsTheMessageWithTheIdleBehaviorPromptRequired(t *testing.T) {
	session, dir := startSteeringAgent(t, "injected")

	injected, err := session.Steer(context.Background(), "Tell Mobius your state.")

	if err != nil {
		t.Fatal(err)
	}
	if !session.Steering() || !injected {
		t.Errorf("Steering = %v, injected = %v", session.Steering(), injected)
	}
	text, err := os.ReadFile(filepath.Clean(filepath.Join(dir, "steering.json")))
	if err != nil {
		t.Fatal(err)
	}
	var params map[string]any
	if err := json.Unmarshal(text, &params); err != nil {
		t.Fatal(err)
	}
	want := map[string]any{
		"sessionId": "session-1",
		"prompt":    []any{map[string]any{"type": "text", "text": "Tell Mobius your state."}},
		"_meta":     map[string]any{"steering": map[string]any{"idleBehavior": "promptRequired"}},
	}
	if !reflect.DeepEqual(params, want) {
		t.Errorf("params = %s, want %v", text, want)
	}
}

func TestASessionWithNoSteeringInTheInitializeResponseHasNoSteering(t *testing.T) {
	session := startFakeAgent(t, func(json.RawMessage, bool) {})

	if session.Steering() {
		t.Error("Steering = true")
	}
}

func TestSteerGivesFalseForAnOutcomeOtherThanInjected(t *testing.T) {
	session, _ := startSteeringAgent(t, "promptRequired")

	injected, err := session.Steer(context.Background(), "Tell Mobius your state.")

	if err != nil || injected {
		t.Errorf("injected = %v, error = %v", injected, err)
	}
}

func runSteeringAgent(outcome string) {
	conn := acp.NewConnection(func(_ context.Context, method string, params json.RawMessage) (any, *acp.RequestError) {
		switch method {
		case acp.AgentMethodInitialize:
			meta, err := acp.NewMeta(map[string]any{"steering": map[string]any{"supported": true}})
			if err != nil {
				return nil, acp.NewInternalError(err.Error())
			}
			return acp.InitializeResponse{ProtocolVersion: acp.ProtocolVersionNumber, Meta: meta}, nil
		case acp.AgentMethodSessionNew:
			return acp.NewSessionResponse{SessionId: "session-1"}, nil
		case steeringMethod:
			if err := os.WriteFile("steering.json", params, 0o600); err != nil {
				return nil, acp.NewInternalError(err.Error())
			}
			return map[string]any{"outcome": outcome}, nil
		}
		return nil, acp.NewMethodNotFound(method)
	}, os.Stdout, os.Stdin)
	<-conn.Done()
}

func TestConfigureRefusesAnUnknownModel(t *testing.T) {
	session := startFakeAgent(t, func(json.RawMessage, bool) {})

	err := session.Configure(context.Background(), "opus", "")

	want := `claude-agent-acp refuses model "opus", it has: default, sonnet`
	if err == nil || err.Error() != want {
		t.Errorf("error = %v", err)
	}
}

const fakeOptions = `[
	{"type": "select", "id": "model", "name": "Model", "category": "model", "currentValue": "default",
		"options": [{"value": "default", "name": "Default"}, {"value": "sonnet", "name": "Sonnet"}]},
	{"type": "select", "id": "effort", "name": "Effort", "category": "thought_level", "currentValue": "high",
		"options": [{"group": "all", "name": "All", "options": [{"value": "low", "name": "Low"}, {"value": "high", "name": "High"}]}]},
	{"type": "select", "id": "mode", "name": "Mode", "category": "mode", "currentValue": "default",
		"options": [{"value": "default", "name": "Default"}, {"value": "bypassPermissions", "name": "Bypass"}, {"value": "yolo", "name": "Yolo"}]}
]`

// dshOptions are the options of dsh: the ids differ from the categories.
const dshOptions = `[
	{"type": "select", "id": "model", "name": "Model", "category": "model", "currentValue": "[\"deepseek-official\",\"deepseek-v4-flash\"]",
		"options": [{"group": "deepseek-account", "name": "DeepSeek Account", "options": [
			{"value": "[\"deepseek-account\",\"deepseek-flash\"]", "name": "DeepSeek-V4.1-Flash"},
			{"value": "[\"deepseek-account\",\"deepseek-v4-pro\"]", "name": "DeepSeek-V4-Pro"}]}]},
	{"type": "select", "id": "reasoning_effort", "name": "Reasoning effort", "category": "thought_level", "currentValue": "high",
		"options": [{"value": "off", "name": "Off"}, {"value": "low", "name": "Low"}, {"value": "high", "name": "High"}, {"value": "max", "name": "Max"}]}
]`

// codexOptions are the options of codex-acp: the ids differ from the categories.
const codexOptions = `[
	{"type": "select", "id": "mode", "name": "Mode", "category": "mode", "currentValue": "agent",
		"options": [{"value": "read-only", "name": "Read-only"}, {"value": "workspace-write", "name": "Workspace access"},
			{"value": "agent", "name": "Auto review"}, {"value": "agent-full-access", "name": "Full access"}]},
	{"type": "select", "id": "model", "name": "Model", "category": "model", "currentValue": "gpt-6-luna",
		"options": [{"value": "gpt-6-luna", "name": "6 Luna"}, {"value": "gpt-5.6-terra", "name": "5.6 Terra"}]},
	{"type": "select", "id": "reasoning_effort", "name": "Reasoning effort", "category": "thought_level", "currentValue": "medium",
		"options": [{"value": "low", "name": "Low"}, {"value": "medium", "name": "Medium"}, {"value": "high", "name": "High"}, {"value": "xhigh", "name": "Extra high"}]}
]`

func fakeOptionsText() string {
	if os.Getenv("MOBIUS_FAKE_DSH") == "1" {
		return dshOptions
	}
	if os.Getenv("MOBIUS_FAKE_CODEX") == "1" {
		return codexOptions
	}
	return fakeOptions
}

// fakeAgent tells the received MCP servers and options in its reply to a prompt.
type fakeAgent struct {
	conn    *acp.AgentSideConnection
	servers []acp.McpServer
	sets    []string
}

func runFakeAgent() {
	agent := &fakeAgent{}
	agent.conn = acp.NewAgentSideConnection(agent, os.Stdout, os.Stdin)
	<-agent.conn.Done()
}

// replaceLogin copies the keychain of Antigravity: it reads the login, deletes it, and adds it again. A process that
// finds no login waits for a browser login, as the real program does.
func replaceLogin(ctx context.Context) error {
	const login, foundNoLogin = "login", "found-no-login"
	if _, err := os.Stat(login); err != nil {
		if err := os.WriteFile(foundNoLogin, nil, 0o600); err != nil {
			return err
		}
		<-ctx.Done()
		return ctx.Err()
	}
	if err := os.Remove(login); err != nil {
		return err
	}
	for range 100 {
		if _, err := os.Stat(foundNoLogin); err == nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	return os.WriteFile(login, nil, 0o600)
}

// detachedPidFile is the file in the working directory of the fake agent or the check to which the detached process
// writes its pid.
const detachedPidFile = "detached-pid"

// startDetached starts a copy of the test program in a new session, as the web server of Playwright is. The copy writes
// its pid to detachedPidFile and waits. The program is not a system program, so ps shows its environment on macOS.
func startDetached(dir string) error {
	sleeper := exec.Command("/bin/sh", "-c", `exec "$MOBIUS_TEST_BINARY"`)
	sleeper.Env = append(os.Environ(), "MOBIUS_TEST_BINARY="+os.Args[0], "MOBIUS_FAKE_SLEEPER=1")
	sleeper.Dir = dir
	sleeper.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	return sleeper.Start()
}

// sleepWithPid writes its pid to detachedPidFile and waits for SIGTERM. Then it writes the file detachedPidFile.term,
// as a program that removes its temporary directory at SIGTERM does.
func sleepWithPid() int {
	terms := make(chan os.Signal, 1)
	signal.Notify(terms, syscall.SIGTERM)
	if err := os.WriteFile(detachedPidFile, []byte(strconv.Itoa(os.Getpid())), 0o600); err != nil {
		return 1
	}
	<-terms
	if err := os.WriteFile(detachedPidFile+".term", nil, 0o600); err != nil {
		return 1
	}
	return 0
}

// waitWithDetached is the .mobius/check of the check tests. It starts a detached process, and then waits, or exits when
// MOBIUS_FAKE_CHECK_EXITS is 1.
func waitWithDetached() int {
	if err := startDetached(""); err != nil {
		return 1
	}
	if os.Getenv("MOBIUS_FAKE_CHECK_EXITS") == "1" {
		for {
			if _, ok := readPid(detachedPidFile); ok {
				return 0
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
	time.Sleep(time.Hour)
	return 0
}

func (a *fakeAgent) Initialize(ctx context.Context, _ acp.InitializeRequest) (acp.InitializeResponse, error) {
	if os.Getenv("MOBIUS_FAKE_KEYCHAIN") == "1" {
		if err := replaceLogin(ctx); err != nil {
			return acp.InitializeResponse{}, err
		}
	}
	if os.Getenv("MOBIUS_FAKE_DETACHED") == "1" {
		if err := startDetached(""); err != nil {
			return acp.InitializeResponse{}, err
		}
	}
	if os.Getenv("MOBIUS_FAKE_HANG") == "1" {
		if err := os.WriteFile("pid", []byte(strconv.Itoa(os.Getpid())), 0o600); err != nil {
			return acp.InitializeResponse{}, err
		}
		<-ctx.Done()
		return acp.InitializeResponse{}, ctx.Err()
	}
	return acp.InitializeResponse{ProtocolVersion: acp.ProtocolVersionNumber}, nil
}

func (a *fakeAgent) NewSession(_ context.Context, request acp.NewSessionRequest) (acp.NewSessionResponse, error) {
	a.servers = request.McpServers
	servers, err := json.Marshal(request.McpServers)
	if err != nil {
		return acp.NewSessionResponse{}, err
	}
	if data, ok := os.LookupEnv("MOBIUS_FAKE_ERROR_DATA"); ok {
		return acp.NewSessionResponse{}, &acp.RequestError{Code: -32603, Message: "Internal error", Data: json.RawMessage(data)}
	}
	if os.Getenv("MOBIUS_FAKE_REFUSE") == "1" {
		return acp.NewSessionResponse{}, fmt.Errorf("refused %s", servers)
	}
	if os.Getenv("MOBIUS_FAKE_REFUSE") == "plain" {
		var generic any
		if err := json.Unmarshal(servers, &generic); err != nil {
			return acp.NewSessionResponse{}, err
		}
		var quoted strings.Builder
		encoder := json.NewEncoder(&quoted)
		encoder.SetEscapeHTML(false)
		if err := encoder.Encode(generic); err != nil {
			return acp.NewSessionResponse{}, err
		}
		return acp.NewSessionResponse{}, fmt.Errorf("refused %s", strings.TrimSuffix(quoted.String(), "\n"))
	}
	if err := os.WriteFile("servers.json", servers, 0o600); err != nil {
		return acp.NewSessionResponse{}, err
	}
	meta, err := json.Marshal(request.Meta)
	if err != nil {
		return acp.NewSessionResponse{}, err
	}
	if err := os.WriteFile("meta.json", meta, 0o600); err != nil {
		return acp.NewSessionResponse{}, err
	}
	var options []acp.SessionConfigOption
	if err := json.Unmarshal([]byte(fakeOptionsText()), &options); err != nil {
		return acp.NewSessionResponse{}, err
	}
	return acp.NewSessionResponse{SessionId: "session-1", ConfigOptions: options}, nil
}

func (a *fakeAgent) SetSessionConfigOption(_ context.Context, request acp.SetSessionConfigOptionRequest) (acp.SetSessionConfigOptionResponse, error) {
	a.sets = append(a.sets, fmt.Sprintf("%s=%s", request.ValueId.ConfigId, request.ValueId.Value))
	var options []acp.SessionConfigOption
	err := json.Unmarshal([]byte(fakeOptionsText()), &options)
	return acp.SetSessionConfigOptionResponse{ConfigOptions: options}, err
}

func (a *fakeAgent) Prompt(ctx context.Context, request acp.PromptRequest) (acp.PromptResponse, error) {
	options := []acp.PermissionOption{
		{OptionId: "reject", Name: "Reject", Kind: acp.PermissionOptionKindRejectOnce},
		{OptionId: "always", Name: "Always", Kind: acp.PermissionOptionKindAllowAlways},
	}
	if os.Getenv("MOBIUS_FAKE_DSH") == "1" {
		options = []acp.PermissionOption{
			{OptionId: "reject-once", Name: "Reject once", Kind: acp.PermissionOptionKindRejectOnce},
			{OptionId: "allow-once", Name: "Allow once", Kind: acp.PermissionOptionKindAllowOnce},
		}
	}
	permission, err := a.conn.RequestPermission(ctx, acp.RequestPermissionRequest{
		SessionId: request.SessionId,
		ToolCall:  acp.ToolCallUpdate{ToolCallId: "call-1"},
		Options:   options,
	})
	if err != nil {
		return acp.PromptResponse{}, err
	}
	servers, err := json.Marshal(a.servers)
	if err != nil {
		return acp.PromptResponse{}, err
	}
	text := fmt.Sprintf("mcp %s; set %s; permission %s", servers, strings.Join(a.sets, " "), permission.Outcome.Selected.OptionId)
	if os.Getenv("MOBIUS_FAKE_DSH") == "1" {
		text += "; args " + strings.Join(os.Args[1:], " ")
	}
	if os.Getenv("MOBIUS_FAKE_CODEX") == "1" {
		text += "; NO_BROWSER=" + os.Getenv("NO_BROWSER")
	}
	prompt, err := json.Marshal(request.Prompt)
	if err != nil {
		return acp.PromptResponse{}, err
	}
	if err := os.WriteFile("prompt.json", prompt, 0o600); err != nil {
		return acp.PromptResponse{}, err
	}
	sets, err := json.Marshal(a.sets)
	if err != nil {
		return acp.PromptResponse{}, err
	}
	if err := os.WriteFile("sets.json", sets, 0o600); err != nil {
		return acp.PromptResponse{}, err
	}
	if err := a.conn.SessionUpdate(ctx, acp.SessionNotification{SessionId: request.SessionId, Update: acp.UpdateAgentMessageText(text)}); err != nil {
		return acp.PromptResponse{}, err
	}
	return acp.PromptResponse{StopReason: acp.StopReasonEndTurn}, nil
}

var errFake = errors.New("the fake agent has no such method")

func (a *fakeAgent) Authenticate(context.Context, acp.AuthenticateRequest) (acp.AuthenticateResponse, error) {
	return acp.AuthenticateResponse{}, errFake
}

func (a *fakeAgent) Logout(context.Context, acp.LogoutRequest) (acp.LogoutResponse, error) {
	return acp.LogoutResponse{}, errFake
}

func (a *fakeAgent) Cancel(context.Context, acp.CancelNotification) error {
	return errFake
}

func (a *fakeAgent) CloseSession(context.Context, acp.CloseSessionRequest) (acp.CloseSessionResponse, error) {
	return acp.CloseSessionResponse{}, errFake
}

func (a *fakeAgent) DeleteSession(context.Context, acp.DeleteSessionRequest) (acp.DeleteSessionResponse, error) {
	return acp.DeleteSessionResponse{}, errFake
}

func (a *fakeAgent) ListSessions(context.Context, acp.ListSessionsRequest) (acp.ListSessionsResponse, error) {
	return acp.ListSessionsResponse{}, errFake
}

func (a *fakeAgent) ResumeSession(context.Context, acp.ResumeSessionRequest) (acp.ResumeSessionResponse, error) {
	return acp.ResumeSessionResponse{}, errFake
}

func (a *fakeAgent) SetSessionMode(context.Context, acp.SetSessionModeRequest) (acp.SetSessionModeResponse, error) {
	return acp.SetSessionModeResponse{}, errFake
}

func TestSessionGivesTheMCPServersOfTheListAfterTheMobiusServerInTheirOrder(t *testing.T) {
	dir := fakeAgentDir(t)
	servers := []MCPServer{
		{Name: "makeadir", URL: "https://makeadir.example.com/mcp", Headers: []Pair{{Name: "Authorization", Value: "Bearer a-token"}}},
		{Name: "files", Command: "files-server", Args: []string{"--root", "/data"}, Env: []Pair{{Name: "KEY", Value: "env-value"}}},
	}

	session, err := Start(context.Background(), config.ClaudeCode, 0, false, false, dir, dir, dir, "http://127.0.0.1:1/mcp/key", servers, "", "", "", func(json.RawMessage, bool) {})

	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(session.Close)
	text, err := os.ReadFile(filepath.Clean(filepath.Join(dir, "servers.json")))
	if err != nil {
		t.Fatal(err)
	}
	want := `[{"headers":[],"name":"mobius","type":"http","url":"http://127.0.0.1:1/mcp/key"},` +
		`{"headers":[{"name":"Authorization","value":"Bearer a-token"}],"name":"makeadir","type":"http","url":"https://makeadir.example.com/mcp"},` +
		`{"args":["--root","/data"],"command":"files-server","env":[{"name":"KEY","value":"env-value"}],"name":"files"}]`
	if string(text) != want {
		t.Errorf("servers = %s, want %s", text, want)
	}
}

func TestARefusedSessionNewNamesTheMCPServersAndHidesTheirSecrets(t *testing.T) {
	for _, mode := range []string{"1", "plain"} {
		t.Run(mode, func(t *testing.T) {
			dir := fakeAgentDir(t)
			t.Setenv("MOBIUS_FAKE_REFUSE", mode)
			servers := []MCPServer{
				{Name: "makeadir", URL: "https://makeadir.example.com/mcp", Headers: []Pair{{Name: "Authorization", Value: "Bearer a-token"}}},
				{Name: "files", Command: "files-server", Env: []Pair{{Name: "KEY", Value: `p&Zq"w<x>`}, {Name: "OTHER", Value: `a"Yk<c`}}},
			}

			_, err := Start(context.Background(), config.ClaudeCode, 0, false, false, dir, dir, dir, "", servers, "", "", "", func(json.RawMessage, bool) {})

			if err == nil {
				t.Fatal("no error")
			}
			for _, secret := range []string{"a-token", "Zq", "Yk"} {
				if strings.Contains(err.Error(), secret) {
					t.Errorf("%s is in the error: %v", secret, err)
				}
			}
			if !strings.HasSuffix(err.Error(), "(MCP servers: makeadir, files)") {
				t.Errorf("error = %v", err)
			}
		})
	}
}

func TestTheErrorTextOfASessionStartHasTheDataOfTheErrorOnlyWhenTheDataIsNotNull(t *testing.T) {
	for data, want := range map[string]string{
		"null":                     "claude-agent-acp: Internal error",
		`{"errorKind":"overload"}`: `claude-agent-acp: Internal error {"errorKind":"overload"}`,
	} {
		t.Run(data, func(t *testing.T) {
			dir := fakeAgentDir(t)
			t.Setenv("MOBIUS_FAKE_ERROR_DATA", data)

			_, err := Start(context.Background(), config.ClaudeCode, 0, false, false, dir, dir, dir, "", nil, "", "", "", func(json.RawMessage, bool) {})

			if err == nil || err.Error() != want {
				t.Errorf("error = %v, want %s", err, want)
			}
		})
	}
}

func TestAClaudeCodeSessionTurnsRemoteControlOffWithAndWithNoChrome(t *testing.T) {
	for _, c := range []struct {
		name   string
		chrome bool
		want   map[string]any
	}{
		{
			name:   "no chrome",
			chrome: false,
			want: map[string]any{
				"claudeCode": map[string]any{
					"options": map[string]any{
						"settings": map[string]any{"remoteControlAtStartup": false},
					},
				},
			},
		},
		{
			name:   "with chrome",
			chrome: true,
			want: map[string]any{
				"claudeCode": map[string]any{
					"options": map[string]any{
						"extraArgs": map[string]any{"chrome": nil},
						"settings":  map[string]any{"remoteControlAtStartup": false},
					},
				},
			},
		},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir := fakeAgentDir(t)

			session, err := Start(context.Background(), config.ClaudeCode, 0, false, c.chrome, dir, dir, dir, "", nil, "", "", "", func(json.RawMessage, bool) {})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(session.Close)

			text, err := os.ReadFile(filepath.Clean(filepath.Join(dir, "meta.json")))
			if err != nil {
				t.Fatal(err)
			}
			var got map[string]any
			if err := json.Unmarshal(text, &got); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, c.want) {
				t.Errorf("_meta = %s, want %v", text, c.want)
			}
		})
	}
}

func TestAnotherHarnessSessionGetsNoRemoteControlSetting(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, harness := range config.Harnesses {
		if harness == config.ClaudeCode {
			continue
		}
		t.Run(string(harness), func(t *testing.T) {
			t.Setenv("MOBIUS_FAKE_AGENT", "1")
			dir := t.TempDir()
			if err := os.Symlink(exe, filepath.Join(dir, Program(harness))); err != nil {
				t.Fatal(err)
			}

			session, err := Start(context.Background(), harness, 0, false, false, dir, dir, dir, "", nil, "", "", "", func(json.RawMessage, bool) {})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(session.Close)

			text, err := os.ReadFile(filepath.Clean(filepath.Join(dir, "meta.json")))
			if err != nil {
				t.Fatal(err)
			}
			if string(text) != "null" {
				t.Errorf("%s _meta = %s, want null", harness, text)
			}
		})
	}
}
