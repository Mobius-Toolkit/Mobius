package engine_test

import (
	"strings"
	"testing"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit/testserver"
)

const pingLead = "[[prompts]]\nwhen = \"cache ping\"\nreply = [\"Pong\"]\n\n"

func pingConfig(warm time.Duration) func(*config.Config) {
	return func(cfg *config.Config) {
		cfg.ReviewQuietPeriod = time.Hour
		cfg.LeadIdleTimeout = 100 * time.Millisecond
		cfg.LeadWarmTimeout = warm
		cfg.LeadWarmLimit = time.Hour
	}
}

func pingCount(t *testing.T, server *testserver.Server) int {
	t.Helper()
	count := 0
	for _, prompt := range leadPrompts(t, server) {
		if strings.Contains(prompt, "cache ping") {
			count++
		}
	}
	return count
}

func startPingTask(t *testing.T, lead, implementer string, warm time.Duration) (*testserver.Server, *testkit.FakeGitHub) {
	t.Helper()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectTask(t, fake, pingLead+lead, implementer, pingConfig(warm))
	fake.AddLabel(shop, 41, "mobius:ready", "owner")
	return server, fake
}

func TestATaskInChecksGivesPingTurnsAtTheEndOfTheWarmWaitAndTheSessionStaysOpen(t *testing.T) {
	t.Parallel()
	server, _ := startPingTask(t, leadStarts, commits, 50*time.Millisecond)

	testkit.WaitFor(t, func() bool { return taskState(t, server) == "checks" && pingCount(t, server) >= 2 })

	sessions := chatSessions(t, server, leadChat, engine.LeadRole)
	if len(sessions) != 1 || sessions[0].EndedAt.Valid {
		t.Errorf("sessions = %+v", sessions)
	}
	for _, line := range chatLines(t, server, leadChat) {
		if line.Text == "Pong" {
			t.Errorf("the ping turn made a chat message: %+v", line)
		}
	}
}

func TestATaskInNeedsHumanClosesTheSessionAtTheEndOfTheWarmWaitWithNoPing(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectTask(t, fake, pingLead+leadStarts, commits, pingConfig(300*time.Millisecond))
	sha := checksHead(t, server, fake)
	fake.AddWorkflowRun(shop, testkit.WorkflowRun{HeadSHA: sha, Status: "completed", Conclusion: "startup_failure"})
	testkit.WaitFor(t, func() bool { return taskState(t, server) == "needs_human" })

	testkit.WaitFor(t, func() bool {
		var delivered int
		err := server.DB.QueryRow("SELECT count(*) FROM lead_events WHERE kind = 'stop' AND delivered_at IS NOT NULL").Scan(&delivered)
		if err != nil {
			t.Fatal(err)
		}
		return delivered == 1
	})
	sessions := chatSessions(t, server, leadChat, engine.LeadRole)
	session := endedChatSession(t, server, len(sessions)-1)

	prompts := promptTexts(t, server, session.ID)
	if last := prompts[len(prompts)-1]; last != savePrompt {
		t.Errorf("last prompt = %q", last)
	}
}

func TestTheSessionClosesAfterLeadWarmLimitAlsoWithAnActiveTask(t *testing.T) {
	t.Parallel()
	server, _ := startPingTask(t, leadStarts, commits, 50*time.Millisecond)
	testkit.WaitFor(t, func() bool { return taskState(t, server) == "checks" && pingCount(t, server) >= 1 })

	start := time.Now()
	server.Engine.SetClock(func() time.Time { return start.Add(time.Since(start) * 100000) })

	endedChatSession(t, server, 0)
	if state := taskState(t, server); state != "checks" {
		t.Errorf("state = %s", state)
	}
}
