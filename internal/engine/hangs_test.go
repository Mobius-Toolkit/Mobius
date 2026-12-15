package engine_test

import (
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit/testserver"
)

const hang = "[[prompts]]\nhang = true\n\n"

// shortHang makes the time with no activity of a hung turn short for the test.
func shortHang(t *testing.T) {
	t.Helper()
	before := *engine.HangTimeout
	*engine.HangTimeout = 300 * time.Millisecond
	t.Cleanup(func() { *engine.HangTimeout = before })
}

func noteTexts(t *testing.T, server *testserver.Server, session int64) []string {
	t.Helper()
	var texts []string
	for _, row := range rows(t, server, session, "check") {
		texts = append(texts, row["text"].(string))
	}
	return texts
}

func TestATurnWithNoActivityGetsARetryPromptInTheSameSession(t *testing.T) {
	shortHang(t)
	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, hang+"[[prompts]]\nreply = [\"Done\"]\n")

	session := run(t, server, leadSpec(t), "Plan the loyalty API")

	prompts := promptTexts(t, server, session)
	if len(prompts) != 2 || prompts[0] != "Plan the loyalty API" {
		t.Fatalf("prompts = %q", prompts)
	}
	want := strings.Join([]string{
		"You had no activity for 15 minutes. Tell Mobius your state.",
		"If a command or a background task still runs, call `background_state` with `running` and end the turn.",
		"If each task ended and your work is complete, call `background_state` with `done` and finish your work.",
		"If you can continue the work, continue it now.",
		"If you cannot do the work, say so in your reply and give the reason.",
		"Stop each background task that you do not need, for example with `TaskStop`.",
	}, "\n\n") + "\n"
	if prompts[1] != want {
		t.Errorf("retry prompt = %q, want %q", prompts[1], want)
	}
	if text := reply(t, server, session); text != "Done" {
		t.Errorf("reply = %q", text)
	}
	notes := noteTexts(t, server, session)
	if len(notes) != 1 || !strings.Contains(notes[0], "had no activity") || !strings.Contains(notes[0], "retry 1 of 3") {
		t.Errorf("notes = %q", notes)
	}
}

func TestTheRetryPromptOfAnImplementerTellsItToCallCannotDo(t *testing.T) {
	// The fake agent sends no update while the shell of the first turn runs, so the timeout must be longer than the shell.
	before := *engine.HangTimeout
	*engine.HangTimeout = 3 * time.Second
	t.Cleanup(func() { *engine.HangTimeout = before })
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectTask(t, fake, leadStarts, "[[prompts]]\n"+commitCents+"hang = true\n\n[[prompts]]\nreply = [\"Done\"]\n", longGrace)

	fake.AddLabel(shop, 41, "mobius:ready", "owner")

	testkit.WaitFor(t, func() bool { return taskState(t, server) == "checks" })
	sessions := roleSessions(t, server, engine.ImplementerRole)
	if len(sessions) != 1 {
		t.Fatalf("sessions = %+v", sessions)
	}
	prompts := promptTexts(t, server, sessions[0].ID)
	if len(prompts) != 2 || !strings.Contains(prompts[1], "If you cannot do the work, call `cannot_do` with the reason.") {
		t.Errorf("prompts = %q", prompts)
	}
}

func TestATurnThatSendsUpdatesGetsNoRetryPrompt(t *testing.T) {
	// The turn must start and send each busy update within the hang time, also on a loaded runner.
	before := *engine.HangTimeout
	*engine.HangTimeout = 2 * time.Second
	t.Cleanup(func() { *engine.HangTimeout = before })
	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, "[[prompts]]\nbusy = \"3s\"\nreply = [\"Done\"]\n")

	session := run(t, server, leadSpec(t), "Plan the loyalty API")

	if prompts := promptTexts(t, server, session); len(prompts) != 1 {
		t.Errorf("prompts = %q", prompts)
	}
	if notes := noteTexts(t, server, session); len(notes) != 0 {
		t.Errorf("notes = %q", notes)
	}
}

func TestAnUpdateThatIsNoWorkDoesNotEndTheHang(t *testing.T) {
	// The retry turn must send its first update before the hang time ends, also on a loaded runner. A shorter time
	// can hang the retry turn and give a second retry prompt.
	before := *engine.HangTimeout
	*engine.HangTimeout = 2 * time.Second
	t.Cleanup(func() { *engine.HangTimeout = before })
	fake := testkit.NewFakeGitHub(t)
	updates := `updates = ['{"sessionUpdate": "available_commands_update", "availableCommands": []}', '{"sessionUpdate": "usage_update", "used": 1, "size": 2}']`
	server, _ := connect(t, fake, "[[prompts]]\n"+updates+"\nhang = true\n\n[[prompts]]\nreply = [\"Done\"]\n")

	session := run(t, server, leadSpec(t), "Plan the loyalty API")

	if prompts := promptTexts(t, server, session); len(prompts) != 2 {
		t.Errorf("prompts = %q", prompts)
	}
}

func TestAnImplementerThatChecksItsWorkLongerThanTheHangTimeGetsNoRetryPrompt(t *testing.T) {
	shortHang(t)
	fake := testkit.NewFakeGitHub(t)
	server, dataDir := connectTask(t, fake, leadStarts, commits, longGrace)
	goFile := filepath.Join(dataDir, "go")
	fake.SetCheck(shop, fmt.Sprintf("while [ ! -e '%s' ]; do sleep 0.05; done", goFile))
	fake.AddLabel(shop, 41, "mobius:ready", "owner")
	testkit.WaitFor(t, func() bool {
		sessions := roleSessions(t, server, engine.ImplementerRole)
		return len(sessions) == 1 && slices.ContainsFunc(transcript(t, server, sessions[0].ID), func(line engine.Line) bool { return line.Kind == "check" })
	})

	waitForPolls(t, fake)
	touch(t, goFile)

	testkit.WaitFor(t, func() bool { return taskState(t, server) == "checks" })
	session := roleSessions(t, server, engine.ImplementerRole)[0]
	if prompts := promptTexts(t, server, session.ID); len(prompts) != 1 {
		t.Errorf("prompts = %q", prompts)
	}
}

func TestASessionThatWaitsForASlotLongerThanTheHangTimeGetsNoRetryPrompt(t *testing.T) {
	// The first turn must start and send each busy update within the hang time, also on a loaded runner, while the
	// second session waits longer than the hang time.
	before := *engine.HangTimeout
	*engine.HangTimeout = 2 * time.Second
	t.Cleanup(func() { *engine.HangTimeout = before })
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectWith(t, fake, "[[prompts]]\nwhen = \"Work\"\nbusy = \"3s\"\n", func(cfg *config.Config) { cfg.Roles.Implementer.Max = 1 })
	first := start(t, server, implementerSpec(t, server, fake, 41))
	working := make(chan error, 1)
	go func() { working <- first.Prompt(t.Context(), "Work", nil) }()
	second := startLater(t.Context(), server, implementerSpec(t, server, fake, 43))
	queued(t, server, engine.ImplementerRole)

	if err := <-working; err != nil {
		t.Fatal(err)
	}
	end(t, first, "done")
	agent := await(t, second)
	defer end(t, agent, "done")
	if err := agent.Prompt(t.Context(), "Implement", nil); err != nil {
		t.Fatal(err)
	}

	for _, id := range []int64{first.ID(), agent.ID()} {
		if prompts := promptTexts(t, server, id); len(prompts) != 1 {
			t.Errorf("prompts of session %d = %q", id, prompts)
		}
	}
}

func TestTheHangAfterTheThirdRetryStopsTheSessionAndHandsTheTaskToAHuman(t *testing.T) {
	shortHang(t)
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectTask(t, fake, leadStarts, strings.Repeat(hang, 5), noChange)

	fake.AddLabel(shop, 41, "mobius:ready", "owner")

	waitForLeadPrompt(t, server, " stop of #41 \"Add plan model\": the implementer session ")
	sessions := endedImplementers(t, server, 1)
	if len(sessions) != 1 || sessions[0].EndReason.String != "hung" {
		t.Fatalf("sessions = %+v", sessions)
	}
	session := sessions[0]
	if prompts := promptTexts(t, server, session.ID); len(prompts) != 4 {
		t.Errorf("prompts = %q", prompts)
	}
	notes := noteTexts(t, server, session.ID)
	if len(notes) != 4 || !strings.Contains(notes[3], "Mobius stops the session") {
		t.Errorf("notes = %q", notes)
	}
	var found []inboxItem
	for _, item := range inbox(t, server) {
		if item.Kind == "stopped" {
			found = append(found, item)
		}
	}
	text := fmt.Sprintf("Mobius stopped the implementer session %d. It had no activity after 3 retries. The session worked on #41.", session.ID)
	if len(found) != 1 || !strings.HasPrefix(found[0].Text, text) || found[0].Issue != 41 || found[0].Repository != shop || found[0].Link != "https://github.com/"+shop+"/issues/41" {
		t.Errorf("Inbox items = %+v", found)
	}
	if state := taskState(t, server); state != "needs_human" {
		t.Errorf("state = %s", state)
	}
	if !hasLabel(fake, "mobius:needs-human") || hasLabel(fake, "mobius:working") {
		t.Errorf("labels = %v", fake.Labels(shop, 41))
	}
	if task := liveTask(t, server, 41); task.WorkerRestarts != 0 {
		t.Errorf("Worker restarts = %d", task.WorkerRestarts)
	}
	waitForPolls(t, fake)
	wantStopNotice(t, server, fake, "The implementer session hung", text, "Resume to start a new session.")
	if count := implementers(t, server); count != 1 {
		t.Errorf("Implementers = %d", count)
	}
}

// waitForHungSession waits until a session of role ended as hung.
func waitForHungSession(t *testing.T, server *testserver.Server, role string) {
	t.Helper()
	testkit.WaitFor(t, func() bool {
		return countRows(t, server, "SELECT count(*) FROM sessions WHERE role = ? AND end_reason = 'hung'", role) == 1
	})
}

func noStoppedItem(t *testing.T, server *testserver.Server) {
	t.Helper()
	for _, item := range inbox(t, server) {
		if item.Kind == "stopped" {
			t.Errorf("Inbox item = %+v", item)
		}
	}
}

func TestALeadThatHangsAfterTheThirdRetryEndsWithNoNewSessionAndMarksTheEventAsDelivered(t *testing.T) {
	shortHang(t)
	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, "[[prompts]]\nwhen = \"dispatch of #41\"\nhang = true\n\n"+strings.Repeat(hang, 3))

	dispatchTask(fake, 41, "Add plan model")

	waitForHungSession(t, server, engine.LeadRole)
	testkit.WaitFor(t, func() bool { return eventDelivered(t, server) })
	sessions := chatSessions(t, server, leadChat, engine.LeadRole)
	if len(sessions) != 1 || sessions[0].EndReason.String != "hung" {
		t.Errorf("sessions = %+v", sessions)
	}
	noStoppedItem(t, server)
	for _, item := range inbox(t, server) {
		if item.Kind == "Lead failed" {
			t.Errorf("Inbox item = %+v", item)
		}
	}
}

func TestAResearcherThatHangsAfterTheThirdRetryEndsAsHungAndAddsNoInboxItem(t *testing.T) {
	shortHang(t)
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectResearcher(t, fake, researchLead, strings.Repeat(hang, 4))

	sendChat(t, server, leadChat, "Plan the price model.")

	waitForHungSession(t, server, "researcher")
	noStoppedItem(t, server)
}

func TestACuratorThatHangsAfterTheThirdRetryEndsAsHungAndAddsNoInboxItem(t *testing.T) {
	shortHang(t)
	script := "[[prompts]]\nwhen = \"# Curator message\"\nreply = [\"I told the Owner.\"]\n\n" + strings.Repeat(hang, 4)
	server, _ := connectWith(t, testkit.NewFakeGitHub(t), script, func(cfg *config.Config) {
		seed(t, cfg.DataDir, `INSERT INTO curator_requests (repository, text) VALUES ('owner/shop', 'Add the lesson.')`)
	})

	waitForHungSession(t, server, "curator")
	noStoppedItem(t, server)
}

// Serial: the test changes the hang time.
func TestAStopEndsTheWaitForAPauseThatFollowsAHang(t *testing.T) {
	before := *engine.HangTimeout
	*engine.HangTimeout = time.Second
	t.Cleanup(func() { *engine.HangTimeout = before })
	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, hang+"[[prompts]]\nreply = [\"Done.\"]\n")
	agent := start(t, server, implementerSpec(t, server, fake, 41))
	defer end(t, agent, "done")
	prompted := make(chan error, 1)
	go func() { prompted <- agent.Prompt(t.Context(), "Store plans in cents.", nil) }()
	testkit.WaitFor(t, func() bool { return len(promptTexts(t, server, agent.ID())) == 1 })
	if _, err := server.DB.Exec(`INSERT INTO harness_pauses (harness, paused_until) VALUES ('devin', '2099-01-01T00:00:00Z')`); err != nil {
		t.Fatal(err)
	}
	testkit.WaitFor(t, func() bool {
		return strings.HasPrefix(session(t, server, agent.ID()).QueueReason.String, "paused until 2099-01-01")
	})

	if err := agent.Stop(t.Context()); err != nil {
		t.Fatal(err)
	}

	var err error
	testkit.WaitFor(t, func() bool {
		select {
		case err = <-prompted:
			return true
		default:
			return false
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	if got := promptTexts(t, server, agent.ID()); len(got) != 1 {
		t.Errorf("prompts = %q", got)
	}
	if got := session(t, server, agent.ID()); got.QueueReason.Valid {
		t.Errorf("session = %+v", got)
	}
	if _, paused := devinPause(t, server); !paused {
		t.Error("the pause ended")
	}
}
