package engine_test

import (
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit/testserver"
)

// startsTwo is a Lead that starts an Implementer for the tasks #41 and #42, and an Implementer that never ends its
// turn. The first prompt of a new session has the earlier events in its history, so the rule of #42 comes first.
const startsTwo = `[[prompts]]
when = "dispatch of #42"
call = { tool = "start_implementer", arguments = { repository = "owner/shop", n = 42, instructions = "Hold." } }
then = { tool = "start_implementer", arguments = { repository = "owner/shop", n = 41, instructions = "Hold." } }

[[prompts]]
when = "dispatch of #41"
call = { tool = "start_implementer", arguments = { repository = "owner/shop", n = 41, instructions = "Hold." } }

[[prompts]]
when = "Hold."
hang = true

[[prompts]]
reply = ["Seen"]
`

// settingWorkstream starts a server with two Implementer bindings of slots slots each: claude-code first and
// antigravity second. The Workstream #12 has the Implementer setting antigravity, and the Workstream #13 follows the
// Role. The Harness antigravity has a pause when paused is true.
func settingWorkstream(t *testing.T, fake *testkit.FakeGitHub, slots int, paused bool) *testserver.Server {
	t.Helper()
	prepareAutopilot(fake, true)
	fake.AddIssue(shop, 13, "Integrate shipping plans")
	fake.AddLabel(shop, 13, "mobius:workstream", "owner")
	fake.AddLabel(shop, 13, "mobius:autopilot", "owner")
	dataDir := t.TempDir()
	testkit.InstallFakeAgent(t, dataDir, options+startsTwo)
	if paused {
		installLimitedAntigravity(t, dataDir)
	} else {
		testkit.InstallFakeHarness(t, dataDir, "agy_acp_server", options+startsTwo)
	}
	cfg := testserver.Config(t, dataDir)
	cfg.Roles.Implementer.Max = slots
	server := startServerWith(t, fake, cfg, "")
	testkit.WaitFor(t, server.Engine.AccessChecked)
	if paused {
		testkit.WaitFor(t, func() bool { _, found := harnessPause(t, server, "antigravity"); return found })
	}
	addBinding(t, server, config.Antigravity, "gemini-3-pro", "", slots)
	waitForCopy(t, server, shop, 12)
	waitForCopy(t, server, shop, 13)
	setBinding(t, server, "implementer", 12, config.Antigravity, "gemini-3-pro", "")
	return server
}

// addTasks adds the task issues from to to of the Workstream workstream.
func addTasks(fake *testkit.FakeGitHub, workstream, from, to int64) {
	for number := from; number <= to; number++ {
		fake.AddIssue(shop, number, "Add plan model")
		fake.AddSubIssue(shop, workstream, number)
	}
}

func TestAutopilotDoesNotCountTheQueuedTasksThatWaitForAPausedHarnessInItsCap(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := settingWorkstream(t, fake, 2, true)
	addTasks(fake, 12, 41, 42)
	testkit.WaitFor(t, func() bool { return taskStateOf(t, server, 41) == "queued" && taskStateOf(t, server, 42) == "queued" })

	addTasks(fake, 13, 51, 58)

	testkit.WaitFor(t, func() bool { return activeTasks(t, server) == 4 })
	waitForPolls(t, fake)
	if got := activeTasks(t, server); got != 4 {
		t.Errorf("active tasks = %d, want 4: 2 queued for the pause and 2 up to the max of the first binding", got)
	}
}

func TestAutopilotStartsNoTaskOverTheCapWhenTheHarnessOfTheSettingHasNoPause(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := settingWorkstream(t, fake, 2, false)
	addTasks(fake, 12, 41, 42)
	testkit.WaitFor(t, func() bool { return taskStateOf(t, server, 41) == "working" && taskStateOf(t, server, 42) == "working" })

	addTasks(fake, 13, 51, 58)

	testkit.WaitFor(t, func() bool { return activeTasks(t, server) == 4 })
	waitForPolls(t, fake)
	if got := activeTasks(t, server); got != 4 {
		t.Errorf("active tasks = %d, want 4: the sum of the max of both bindings", got)
	}
}

func TestAutopilotStillCountsTheQueuedTaskThatWaitsOnlyForAFullBinding(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := settingWorkstream(t, fake, 1, false)
	addTasks(fake, 12, 41, 42)
	testkit.WaitFor(t, func() bool {
		states := taskStateOf(t, server, 41) + taskStateOf(t, server, 42)
		return states == "workingqueued" || states == "queuedworking"
	})

	addTasks(fake, 13, 51, 58)

	waitForPolls(t, fake)
	waitForPolls(t, fake)
	if got := activeTasks(t, server); got != 2 {
		t.Errorf("active tasks = %d, want 2: one working and one queued for the full first binding", got)
	}
}
