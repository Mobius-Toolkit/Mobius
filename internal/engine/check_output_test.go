package engine_test

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit/testserver"
)

func taskIDOf(t *testing.T, server *testserver.Server, issue int64) int64 {
	t.Helper()
	var id int64
	if err := server.DB.QueryRow("SELECT id FROM tasks WHERE issue = ?", issue).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func numberedLines(first string, count int, prefix string) string {
	var b strings.Builder
	b.WriteString(first)
	b.WriteByte('\n')
	for i := 1; i <= count; i++ {
		fmt.Fprintf(&b, "%s %d\n", prefix, i)
	}
	return b.String()
}

func assertLast30Lines(t *testing.T, got, omittedFirst, omittedEarly, prefix string) {
	t.Helper()
	if strings.Contains(got, omittedFirst) {
		t.Errorf("text unexpectedly contains %q:\n%s", omittedFirst, got)
	}
	if strings.Contains(got, omittedEarly) {
		t.Errorf("text unexpectedly contains %q:\n%s", omittedEarly, got)
	}
	for i := 6; i <= 35; i++ {
		want := fmt.Sprintf("%s %d", prefix, i)
		if !strings.Contains(got, want) {
			t.Errorf("text missing %q:\n%s", want, got)
		}
	}
}

func TestAFailedCheckWithMoreThan30LinesGivesThePathAndLast30LinesInFixPromptAndFullOutputInFile(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, dataDir := connectTask(t, fake, leadStarts, "[[prompts]]\n"+commitDollar+"\n[[prompts]]\n"+fixCents, noChange)
	fake.SetCheck(shop, "if ! grep -q cents plan.txt; then\n  echo 'FIRST ERROR: build failed'\n  i=1\n  while [ $i -le 35 ]; do echo \"later line $i\"; i=$((i+1)); done\n  exit 1\nfi")

	fake.AddLabel(shop, 41, "mobius:ready", "owner")

	approvalCheckRuns(t, server, fake)
	session := endedImplementers(t, server, 1)[0]
	prompts := promptTexts(t, server, session.ID)
	if len(prompts) != 2 {
		t.Fatalf("prompts = %q", prompts)
	}
	path := filepath.Join(dataDir, "check-output", fmt.Sprintf("%d", taskIDOf(t, server, 41)), "check-1.log")
	if !strings.Contains(prompts[1], path) {
		t.Errorf("fix prompt missing path %q:\n%s", path, prompts[1])
	}
	if !strings.Contains(prompts[1], "Read it for the first error.") {
		t.Errorf("fix prompt missing read hint:\n%s", prompts[1])
	}
	assertLast30Lines(t, prompts[1], "FIRST ERROR: build failed", "later line 5\n", "later line")
	full := readText(t, path)
	if want := numberedLines("FIRST ERROR: build failed", 35, "later line"); full != want {
		t.Errorf("file content = %q, want %q", full, want)
	}
}

func TestAfterMaxCheckAttemptsWithLongOutputStopNoticeLeadEventAndCheckRunHavePathAndLast30Lines(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, dataDir := connectTask(t, fake, leadStarts, commits, noChange)
	fake.SetCheck(shop, "echo 'FIRST ERROR: check failed'\ni=1\nwhile [ $i -le 35 ]; do echo \"later line $i\"; i=$((i+1)); done\nexit 1")

	fake.AddLabel(shop, 41, "mobius:ready", "owner")

	waitForLeadPrompt(t, server, " stop of #41 \"Add plan model\": .mobius/check failed 3 times.")
	task := liveTask(t, server, 41)
	path := filepath.Join(dataDir, "check-output", fmt.Sprintf("%d", task.ID), "check-3.log")
	var lines []string
	for i := 6; i <= 35; i++ {
		lines = append(lines, fmt.Sprintf("later line %d", i))
	}
	snippet := strings.Join(lines, "\n")

	var leadEvent string
	if err := server.DB.QueryRow("SELECT payload FROM lead_events WHERE kind = 'stop' AND issue = 41").Scan(&leadEvent); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(leadEvent, path) {
		t.Errorf("lead event missing path %q:\n%s", path, leadEvent)
	}
	assertLast30Lines(t, leadEvent, "FIRST ERROR: check failed", "later line 5\n", "later line")

	wantStopNotice(t, server, fake, "Local check failed",
		fmt.Sprintf("The local check .mobius/check failed 3 times. Mobius pushed the work. The full output is in `%s`. The last output ends with these lines:\n\n```\n%s\n```", path, snippet),
		"Read the output of the check. Fix the cause, then Resume.")

	runs := fake.CheckRuns(shop)
	if len(runs) != 1 || runs[0].Output == nil {
		t.Fatalf("check runs = %+v", runs)
	}
	if !strings.Contains(runs[0].Output.Summary, path) {
		t.Errorf("check run summary missing path %q:\n%s", path, runs[0].Output.Summary)
	}
	assertLast30Lines(t, runs[0].Output.Summary, "FIRST ERROR: check failed", "later line 5\n", "later line")

	full := readText(t, path)
	if want := numberedLines("FIRST ERROR: check failed", 35, "later line"); full != want {
		t.Errorf("file content = %q, want %q", full, want)
	}
}

func TestAFailedInitScriptWithMoreThan30LinesGivesThePathAndLast30LinesInSetupFailedPrompt(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, dataDir := connectTask(t, fake, leadStarts, commits, noChange)
	fake.SetInit(shop, "echo 'FIRST INIT ERROR'\ni=1\nwhile [ $i -le 35 ]; do echo \"init line $i\"; i=$((i+1)); done\nexit 1")

	fake.AddLabel(shop, 41, "mobius:ready", "owner")

	session := endedImplementers(t, server, 1)[0]
	prompts := promptTexts(t, server, session.ID)
	if len(prompts) != 1 {
		t.Fatalf("prompts = %q", prompts)
	}
	path := filepath.Join(dataDir, "check-output", fmt.Sprintf("%d", taskIDOf(t, server, 41)), "init-1.log")
	if !strings.HasPrefix(prompts[0], "# Setup failed") {
		t.Errorf("prompt missing Setup failed heading:\n%s", prompts[0])
	}
	if !strings.Contains(prompts[0], path) {
		t.Errorf("prompt missing path %q:\n%s", path, prompts[0])
	}
	if !strings.Contains(prompts[0], "Read it for the first error.") {
		t.Errorf("prompt missing read hint:\n%s", prompts[0])
	}
	assertLast30Lines(t, prompts[0], "FIRST INIT ERROR", "init line 5\n", "init line")
	full := readText(t, path)
	if want := numberedLines("FIRST INIT ERROR", 35, "init line"); full != want {
		t.Errorf("file content = %q, want %q", full, want)
	}
}

func TestTheCheckOutputDirectoryStaysOnNeedsHumanAndGoesAwayWhenTheTaskEnds(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, dataDir := connectTask(t, fake, leadStarts, commits, noChange)
	fake.SetCheck(shop, "echo 'tests failed'\nexit 1")

	fake.AddLabel(shop, 41, "mobius:ready", "owner")

	waitForLeadPrompt(t, server, " stop of #41 \"Add plan model\": .mobius/check failed 3 times.")
	task := liveTask(t, server, 41)
	if task.State != "needs_human" {
		t.Fatalf("state = %s, want needs_human", task.State)
	}
	dir := filepath.Join(dataDir, "check-output", fmt.Sprintf("%d", task.ID))
	for attempt := 1; attempt <= 3; attempt++ {
		if _, err := os.Stat(filepath.Join(dir, fmt.Sprintf("check-%d.log", attempt))); err != nil {
			t.Errorf("missing check-%d.log on needs_human: %v", attempt, err)
		}
	}

	fake.MergePullRequest(shop, pullRequestNumber)
	testkit.WaitFor(t, func() bool {
		var state string
		err := server.DB.QueryRow("SELECT state FROM tasks WHERE id = ?", task.ID).Scan(&state)
		return err == nil && state == "ended"
	})
	testkit.WaitFor(t, func() bool {
		_, err := os.Stat(dir)
		return os.IsNotExist(err)
	})
}

func TestAFailedCheckAfterPullWritesTheOutputFileAndGivesThePath(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, dataDir := connectTask(t, fake, leadStarts, commits, noChange)
	goFile := filepath.Join(dataDir, "go")
	fake.SetCheck(shop, fmt.Sprintf("while [ ! -e '%s' ]; do sleep 0.05; done\nif git log --format=%%s | grep -q 'Remote break'; then\n  echo 'FIRST PULL ERROR'\n  i=1\n  while [ $i -le 35 ]; do echo \"pull line $i\"; i=$((i+1)); done\n  exit 1\nfi", goFile))

	fake.AddLabel(shop, 41, "mobius:ready", "owner")
	worktree := filepath.Join(dataDir, "worktrees", "owner", "shop", "task-41")
	testkit.WaitFor(t, func() bool {
		_, err := os.Stat(filepath.Join(worktree, "plan.txt"))
		return err == nil
	})

	fake.PushCommit(shop, "mobius/41", "Remote break")
	if err := os.WriteFile(goFile, nil, 0o600); err != nil {
		t.Fatal(err)
	}

	waitForLeadPrompt(t, server, " stop of #41 \"Add plan model\": .mobius/check failed 3 times.")
	task := liveTask(t, server, 41)
	path := filepath.Join(dataDir, "check-output", fmt.Sprintf("%d", task.ID), "check-0.log")
	full := readText(t, path)
	if want := numberedLines("FIRST PULL ERROR", 35, "pull line"); full != want {
		t.Errorf("file content = %q, want %q", full, want)
	}

	var leadEvent string
	if err := server.DB.QueryRow("SELECT payload FROM lead_events WHERE kind = 'stop' AND issue = 41").Scan(&leadEvent); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(leadEvent, path) {
		t.Errorf("lead event missing path %q:\n%s", path, leadEvent)
	}
	assertLast30Lines(t, leadEvent, "FIRST PULL ERROR", "pull line 5\n", "pull line")

	var lines []string
	for i := 6; i <= 35; i++ {
		lines = append(lines, fmt.Sprintf("pull line %d", i))
	}
	wantStopNotice(t, server, fake, "Local check failed",
		fmt.Sprintf("The local check .mobius/check failed 3 times. Mobius pushed the work. The full output is in `%s`. The last output ends with these lines:\n\n```\n%s\n```", path, strings.Join(lines, "\n")),
		"Read the output of the check. Fix the cause, then Resume.")
}
