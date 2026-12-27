package engine_test

import (
	"context"
	"slices"
	"strings"
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit/testserver"
)

// The turn shows work, and then Claude Code reaches its usage limit. The thought comes before the usage update,
// because the work after a rejected usage update does not deliver the message.
const claudeCodeLimitAfterWork = `
updates = [
  '{"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "Read."}}',
  '{"sessionUpdate": "usage_update", "used": 78345, "size": 1000000, "_meta": {"_claude/rateLimit": {"status": "rejected", "resetsAt": 4102444800}}}',
]
error = { code = -32603, message = "You've hit your session limit", data = { errorKind = "rate_limit" } }
`

const answeringScript = "\n[[prompts]]\nreply = [\"Seen\"]\n"

// restartInPause drains, seals and closes the server that waits for a pause, as the upgrade does before the exec.
// Then it starts a new server on the same database, and the fake agent of that server answers each prompt.
func restartInPause(t *testing.T, first *testserver.Server, fake *testkit.FakeGitHub, dataDir string) *testserver.Server {
	t.Helper()
	if got := <-startDrain(t, first); got != "drained" {
		t.Fatalf("drain end = %s", got)
	}
	if got := first.Engine.Seal(); got != engine.Drained {
		t.Fatalf("seal = %s", got)
	}
	first.Engine.ClosePaused()
	first.Stop()
	testkit.InstallFakeAgent(t, dataDir, options+answeringScript)
	return testserver.Start(t, dataDir, fake.URL)
}

func deliveredAt(t *testing.T, server *testserver.Server, key engine.ChatKey, text string) string {
	t.Helper()
	message, ok := chatMessageByText(t, server, key, text)
	if !ok {
		t.Fatalf("no message %q", text)
	}
	return message.DeliveredAt.String
}

// newPrompts gives the prompts of the sessions of the chat that start after the session with the id after.
func newPrompts(t *testing.T, server *testserver.Server, key engine.ChatKey, role string, after int64) []string {
	t.Helper()
	var texts []string
	for _, session := range chatSessions(t, server, key, role) {
		if session.ID > after {
			texts = append(texts, promptTexts(t, server, session.ID)...)
		}
	}
	return texts
}

func lastSessionID(t *testing.T, server *testserver.Server, key engine.ChatKey, role string) int64 {
	t.Helper()
	sessions := chatSessions(t, server, key, role)
	return slices.MaxFunc(sessions, func(a, b store.Session) int { return int(a.ID - b.ID) }).ID
}

func testAMessageThatWaitsForAPauseGoesToANewSessionAfterTheRestart(t *testing.T, key engine.ChatKey, role string) {
	t.Helper()
	fake := testkit.NewFakeGitHub(t)
	first, dataDir := connectWith(t, fake, "[[prompts]]"+claudeCodeLimitAfterWork, keepSessionOpen)
	const text = "Plan the loyalty API"
	restarted := false
	logOnFailure := func(server *testserver.Server) {
		if !t.Failed() {
			return
		}
		logRows(t, server, "session", "SELECT id, role, started_at, ended_at, end_reason, queue_reason FROM sessions ORDER BY id")
		view, err := server.Engine.ChatView(context.Background(), key, 0)
		if err != nil {
			t.Logf("chat view: %v", err)
			return
		}
		for _, message := range view.Messages {
			t.Logf("message %d of %s: delivered %q, stopped %q, failed %q, cancelled %q", message.ID, message.Author, message.DeliveredAt.String, message.StoppedAt.String, message.FailedAt.String, message.CancelledAt.String)
		}
	}
	t.Cleanup(func() {
		if !restarted {
			logOnFailure(first)
		}
	})

	if err := first.Engine.SendChat(t.Context(), key, "a1", text, nil, nil, nil, false, 0); err != nil {
		t.Fatal(err)
	}

	waitForChatSession(t, first, key, role, hasPausedReason)
	testkit.WaitFor(t, func() bool { return deliveredAt(t, first, key, text) != "" })
	old := lastSessionID(t, first, key, role)

	second := restartInPause(t, first, fake, dataDir)
	restarted = true
	t.Cleanup(func() { logOnFailure(second) })

	waitForChatSession(t, second, key, role, func(session store.Session) bool { return session.ID > old })
	if got := deliveredAt(t, second, key, text); got != "" {
		t.Errorf("delivered_at after the restart = %q", got)
	}
	if got := newPrompts(t, second, key, role, old); len(got) != 0 {
		t.Errorf("prompts during the pause = %q", got)
	}

	if _, err := second.Engine.Resume(t.Context(), "claude-code"); err != nil {
		t.Fatal(err)
	}

	waitForDeliveredMessage(t, second, key, text)
	if got := newPrompts(t, second, key, role, old); len(got) != 1 || !strings.HasSuffix(got[0], text) {
		t.Errorf("prompts after the pause = %q", got)
	}
}

func TestAnOwnerMessageOfTheLeadThatWaitsForAPauseGoesToANewSessionAfterTheRestart(t *testing.T) {
	t.Parallel()
	testAMessageThatWaitsForAPauseGoesToANewSessionAfterTheRestart(t, leadChat, engine.LeadRole)
}

func TestAnOwnerMessageOfTheCoordinatorThatWaitsForAPauseGoesToANewSessionAfterTheRestart(t *testing.T) {
	t.Parallel()
	testAMessageThatWaitsForAPauseGoesToANewSessionAfterTheRestart(t, coordinatorChat, engine.CoordinatorRole)
}

func TestAnOwnerMessageThatATurnAnsweredBeforeTheRestartGoesToNoNewSession(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	first, dataDir := connectWith(t, fake, `
[[prompts]]
when = "First question"
updates = ['{"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "Read."}}']
reply = ["First answer."]

[[prompts]]
when = "Second question"`+claudeCodeLimitAfterWork, keepSessionOpen)
	sendChatID(t, first, "a1", "First question")
	testkit.WaitFor(t, func() bool { return slices.Equal(leadMessages(t, first), []string{"First answer."}) })
	answered := deliveredAt(t, first, leadChat, "First question")
	if answered == "" {
		t.Fatal("the first message has no delivery time")
	}
	sendChatID(t, first, "a2", "Second question")
	waitForChatSession(t, first, leadChat, engine.LeadRole, hasPausedReason)
	testkit.WaitFor(t, func() bool { return deliveredAt(t, first, leadChat, "Second question") != "" })
	old := lastSessionID(t, first, leadChat, engine.LeadRole)

	second := restartInPause(t, first, fake, dataDir)
	waitForChatSession(t, second, leadChat, engine.LeadRole, func(session store.Session) bool { return session.ID > old })
	testkit.WaitFor(t, func() bool { return deliveredAt(t, second, leadChat, "Second question") == "" })
	if _, err := second.Engine.Resume(t.Context(), "claude-code"); err != nil {
		t.Fatal(err)
	}

	waitForDeliveredMessage(t, second, leadChat, "Second question")
	testkit.WaitFor(t, func() bool { return len(newPrompts(t, second, leadChat, engine.LeadRole, old)) > 0 })
	if got := deliveredAt(t, second, leadChat, "First question"); got != answered {
		t.Errorf("delivered_at of the first message = %q, want %q", got, answered)
	}
	prompts := newPrompts(t, second, leadChat, engine.LeadRole, old)
	if len(prompts) != 1 || !strings.HasSuffix(prompts[0], "Second question") {
		t.Errorf("prompts of the new sessions = %q", prompts)
	}
}
