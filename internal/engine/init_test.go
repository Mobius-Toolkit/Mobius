package engine_test

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/runner"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit/testserver"
)

func readText(t *testing.T, file string) string {
	t.Helper()
	text, err := os.ReadFile(filepath.Clean(file))
	if err != nil {
		t.Fatal(err)
	}
	return string(text)
}

// checkTexts gives the texts of the check rows of the session.
func checkTexts(t *testing.T, server *testserver.Server, session store.Session) []string {
	t.Helper()
	var texts []string
	for _, row := range rows(t, server, session.ID, "check") {
		texts = append(texts, row["text"].(string))
	}
	return texts
}

func TestTheInitScriptRunsBeforeTheFirstPromptOfAnImplementerInANewWorktree(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	dataDir := t.TempDir()
	ran, seen := filepath.Join(dataDir, "ran"), filepath.Join(dataDir, "seen")
	implementer := fmt.Sprintf("[[prompts]]\nshell = '''cp '%s' '%s' && echo cents > plan.txt && git add plan.txt && git commit -q -m 'Add plan model''''\n", ran, seen)
	server, _ := connectTaskIn(t, fake, dataDir, leadStarts, implementer, noChange)
	fake.SetInit(shop, fmt.Sprintf("pwd > '%s'", ran))

	fake.AddLabel(shop, 41, "mobius:ready", "owner")

	session := endedImplementers(t, server, 1)[0]
	if got := strings.TrimSpace(readText(t, seen)); !strings.HasSuffix(got, "/worktrees/owner/shop/task-41") {
		t.Errorf("the directory of the init script = %q", got)
	}
	steps := waitForSteps(t, server, "init", 1)
	if !slices.Equal(stepResults(steps), []string{"pass"}) {
		t.Errorf("init steps = %+v", steps)
	}
	texts := checkTexts(t, server, session)
	if len(texts) < 2 || texts[0] != ".mobius/init started." || !strings.HasPrefix(texts[1], ".mobius/init passed in ") {
		t.Errorf("check rows = %q", texts)
	}
	if prompts := promptTexts(t, server, session.ID); len(prompts) != 1 || strings.Contains(prompts[0], "Setup failed") {
		t.Errorf("prompts = %q", prompts)
	}
}

func TestTheInitScriptRunsAgainForAnExistingBranchWhoseWorktreeIsMissing(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	dataDir := t.TempDir()
	lead := "[[prompts]]\nwhen = \"comment on #41\"\n" + startImplementer + "\n" + leadSeesCannotDo + leadStarts
	server, _ := connectTaskIn(t, fake, dataDir, lead, "[[prompts]]\nwhen = \"Try again\"\nreply = [\"ok\"]\n\n[[prompts]]\n"+cannotDoCall, keepSessionOpen)
	ran := filepath.Join(dataDir, "ran")
	fake.SetInit(shop, fmt.Sprintf("echo run >> '%s'", ran))
	fake.AddLabel(shop, 41, "mobius:ready", "owner")
	endedImplementers(t, server, 1)
	worktree := filepath.Join(dataDir, "worktrees", "owner", "shop", "task-41")
	if err := runner.RemoveWorktree(t.Context(), dataDir, shop, worktree); err != nil {
		t.Fatal(err)
	}

	fake.AddComment(shop, 41, "owner", "Try again.")

	endedImplementers(t, server, 2)
	if got := readText(t, ran); got != "run\nrun\n" {
		t.Errorf("runs of the init script = %q", got)
	}
	if steps := waitForSteps(t, server, "init", 2); !slices.Equal(stepResults(steps), []string{"pass", "pass"}) {
		t.Errorf("init steps = %+v", steps)
	}
}

func TestTheInitScriptDoesNotRunForAReviewer(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	dataDir := t.TempDir()
	server, _ := connectTaskIn(t, fake, dataDir, leadStarts, commits, noChange)
	ran := filepath.Join(dataDir, "ran")
	fake.SetInit(shop, fmt.Sprintf("echo run >> '%s'", ran))

	fake.AddLabel(shop, 41, "mobius:ready", "owner")

	endedReviewers(t, server, 1)
	if got := readText(t, ran); got != "run\n" {
		t.Errorf("runs of the init script = %q", got)
	}
}

func TestARepositoryWithNoInitScriptGivesNoInitRowAndNoSetupSection(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectTask(t, fake, leadStarts, commits, noChange)

	fake.AddLabel(shop, 41, "mobius:ready", "owner")

	session := endedImplementers(t, server, 1)[0]
	if steps := stepRows(t, server, "init"); len(steps) != 0 {
		t.Errorf("init steps = %+v", steps)
	}
	for _, text := range checkTexts(t, server, session) {
		if strings.Contains(text, ".mobius/init") {
			t.Errorf("check row = %q", text)
		}
	}
	if prompts := promptTexts(t, server, session.ID); len(prompts) != 1 || strings.Contains(prompts[0], "Setup failed") || !strings.HasPrefix(prompts[0], "You are the Implementer") {
		t.Errorf("prompts = %q", prompts)
	}
}

func TestAFailedInitScriptGivesTheEndOfItsOutputToTheFirstPromptAndTheAgentStillStarts(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, dataDir := connectTask(t, fake, leadStarts, commits, noChange)
	fake.SetInit(shop, "echo 'bun install failed'\nexit 1")

	fake.AddLabel(shop, 41, "mobius:ready", "owner")

	session := endedImplementers(t, server, 1)[0]
	if session.EndReason.String != "done" {
		t.Errorf("end reason = %s", session.EndReason.String)
	}
	if steps := waitForSteps(t, server, "init", 1); !slices.Equal(stepResults(steps), []string{"fail"}) {
		t.Errorf("init steps = %+v", steps)
	}
	texts := checkTexts(t, server, session)
	if len(texts) < 2 || !strings.HasPrefix(texts[1], ".mobius/init failed in ") {
		t.Errorf("check rows = %q", texts)
	}
	prompts := promptTexts(t, server, session.ID)
	if len(prompts) != 1 {
		t.Fatalf("prompts = %q", prompts)
	}
	var taskID int64
	if err := server.DB.QueryRow("SELECT id FROM tasks WHERE issue = 41").Scan(&taskID); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dataDir, "check-output", fmt.Sprintf("%d", taskID), "init-1.log")
	inOrder(t, prompts[0],
		"# Setup failed\n\nThe setup script `.mobius/init` of the new worktree failed.",
		fmt.Sprintf("The full output is in `%s`. Read it for the first error. The output ends with these lines:\n\n```\nbun install failed\n```\n\n", path),
		"You are the Implementer of one task.")
	if !strings.HasPrefix(prompts[0], "# Setup failed") {
		t.Errorf("prompt = %s", prompts[0])
	}
}

func TestAnInitScriptThatDoesNotEndInTheTimeLimitGivesTheSectionToTheFirstPromptAndTheAgentStillStarts(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectTask(t, fake, leadStarts, commits, func(cfg *config.Config) { cfg.CheckTimeout = 300 * time.Millisecond })
	fake.SetInit(shop, "echo 'bun install is slow'\nsleep 10")

	fake.AddLabel(shop, 41, "mobius:ready", "owner")

	session := endedImplementers(t, server, 1)[0]
	if session.EndReason.String != "done" {
		t.Errorf("end reason = %s", session.EndReason.String)
	}
	if steps := waitForSteps(t, server, "init", 1); !slices.Equal(stepResults(steps), []string{"timeout"}) {
		t.Errorf("init steps = %+v", steps)
	}
	texts := checkTexts(t, server, session)
	if len(texts) < 2 || texts[1] != ".mobius/init did not end in 300ms." {
		t.Errorf("check rows = %q", texts)
	}
	prompts := promptTexts(t, server, session.ID)
	if len(prompts) != 1 {
		t.Fatalf("prompts = %q", prompts)
	}
	inOrder(t, prompts[0],
		"# Setup failed\n\nThe setup script `.mobius/init` of the new worktree did not end in 300ms.",
		"bun install is slow\n",
		"You are the Implementer of one task.")
}

func TestASessionThatRunsTheInitScriptShowsItsOwnQueueReasonAsWorking(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectTask(t, fake, leadStarts, commits, noChange)
	fake.SetInit(shop, "sleep 30")

	fake.AddLabel(shop, 41, "mobius:ready", "owner")

	testkit.WaitFor(t, func() bool {
		sessions := roleSessions(t, server, engine.ImplementerRole)
		return len(sessions) == 1 && sessions[0].QueueReason.String == "runs .mobius/init" && sessions[0].QueueWait.String == "init"
	})
	if !isWorking(t, server, roleSessions(t, server, engine.ImplementerRole)[0].ID) {
		t.Error("the session is not working")
	}
}

func TestAWorktreeDirectoryWithNoGitEntryGetsANewWorktreeOnTheBranchOfTheTask(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	dataDir := t.TempDir()
	lead := "[[prompts]]\nwhen = \"comment on #41\"\n" + startImplementer + "\n" + leadStarts
	server, _ := connectTaskIn(t, fake, dataDir, lead, "[[prompts]]\nwhen = \"Try again\"\nreply = [\"ok\"]\n\n"+commits, noChange)
	pass := filepath.Join(dataDir, "pass")
	fake.SetCheck(shop, fmt.Sprintf("echo 'tests failed'\ntest -e '%s'", pass))
	fake.AddLabel(shop, 41, "mobius:ready", "owner")
	waitForLeadPrompt(t, server, " stop of #41 \"Add plan model\": .mobius/check failed 3 times.")
	endedImplementers(t, server, 1)
	pushed := head(t, fake, "mobius/41")
	if err := os.WriteFile(pass, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	worktree := filepath.Join(dataDir, "worktrees", "owner", "shop", "task-41")
	if err := runner.RemoveWorktree(t.Context(), dataDir, shop, worktree); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(worktree, "src"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(worktree, "src", "left.txt"), []byte("left\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	fake.AddComment(shop, 41, "owner", "Try again.")

	sessions := endedImplementers(t, server, 2)
	if sessions[1].EndReason.String != "done" {
		t.Errorf("end reason = %s", sessions[1].EndReason.String)
	}
	if _, err := os.Stat(filepath.Join(worktree, ".git")); err != nil {
		t.Errorf("the worktree has no .git entry: %v", err)
	}
	if _, err := os.Stat(filepath.Join(worktree, "src")); !os.IsNotExist(err) {
		t.Errorf("the left file stays: %v", err)
	}
	if got := readText(t, filepath.Join(worktree, "plan.txt")); got != "cents\n" {
		t.Errorf("plan.txt = %q", got)
	}
	if got := gitHead(t, dataDir, worktree); got != pushed {
		t.Errorf("head = %s, the pushed commit = %s", got, pushed)
	}
}

func gitHead(t *testing.T, dataDir, worktree string) string {
	t.Helper()
	head, err := runner.RevParse(t.Context(), dataDir, worktree, "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	return head
}
