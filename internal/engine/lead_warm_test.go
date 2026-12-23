package engine_test

import (
	"testing"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit/testserver"
)

const warmLead = "[[prompts]]\nreply = [\"One\"]\n\n[[prompts]]\nreply = [\"Two\"]\n\n[[prompts]]\nreply = [\"Three\"]\n\n[[prompts]]\nreply = [\"Four\"]\n"

func warmConfig(cfg *config.Config) {
	cfg.LeadIdleTimeout = 100 * time.Millisecond
	cfg.LeadWarmTimeout = time.Hour
}

func afterSaveTurn(t *testing.T, server *testserver.Server) store.Session {
	t.Helper()
	return waitForChatSession(t, server, leadChat, engine.LeadRole, func(session store.Session) bool {
		prompts := promptTexts(t, server, session.ID)
		return len(prompts) == 2 && prompts[1] == savePrompt
	})
}

func TestAnItemAfterTheSaveTurnGoesToTheSameSessionInTheWarmWait(t *testing.T) {
	t.Parallel()
	server, _ := connectWith(t, testkit.NewFakeGitHub(t), warmLead, warmConfig)
	sendChat(t, server, leadChat, "First question")
	first := afterSaveTurn(t, server)

	sendChat(t, server, leadChat, "Second question")

	testkit.WaitFor(t, func() bool { return len(promptTexts(t, server, first.ID)) >= 3 })
	if sessions := chatSessions(t, server, leadChat, engine.LeadRole); len(sessions) != 1 {
		t.Errorf("sessions = %d, want 1", len(sessions))
	}
}

func TestTheWarmWaitEndsAfterLeadWarmTimeoutWithNoSecondSaveTurn(t *testing.T) {
	t.Parallel()
	server, _ := connectWith(t, testkit.NewFakeGitHub(t), warmLead, warmConfig)
	sendChat(t, server, leadChat, "First question")
	first := afterSaveTurn(t, server)

	start := time.Now()
	server.Engine.SetClock(func() time.Time { return start.Add(time.Since(start) * 100000) })

	endedChatSession(t, server, 0)
	if prompts := promptTexts(t, server, first.ID); len(prompts) != 2 {
		t.Errorf("prompts = %q", prompts)
	}
}

// Serial: a drain stops every session of the server.
func TestTheDrainClosesASessionInTheWarmWaitAtOnce(t *testing.T) {
	server, _ := connectWith(t, testkit.NewFakeGitHub(t), warmLead, warmConfig)
	sendChat(t, server, leadChat, "First question")
	first := afterSaveTurn(t, server)

	ends := startDrain(t, server)

	select {
	case got := <-ends:
		if got != "drained" {
			t.Fatalf("drain end = %s", got)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the drain did not close the session in the warm wait")
	}
	if prompts := promptTexts(t, server, first.ID); len(prompts) != 2 {
		t.Errorf("prompts = %q", prompts)
	}
}

func TestTheWarmWaitEndsWithAFixedClock(t *testing.T) {
	t.Parallel()
	server, _ := connect(t, testkit.NewFakeGitHub(t), warmLead)
	server.Engine.SetClock(func() time.Time { return time.Date(2026, 11, 13, 9, 0, 0, 0, time.UTC) })
	sendChat(t, server, leadChat, "First question")
	first := afterSaveTurn(t, server)

	endedChatSession(t, server, 0)
	if prompts := promptTexts(t, server, first.ID); len(prompts) != 2 {
		t.Errorf("prompts = %q", prompts)
	}
}
