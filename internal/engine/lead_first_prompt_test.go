package engine_test

import (
	"context"
	"fmt"
	"log"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
)

func TestALeadSessionWithAStartupMessageChunkSendsItsFirstPromptAndDeliversItsEvent(t *testing.T) {
	shortHang(t)
	fake := testkit.NewFakeGitHub(t)
	remoteNotice := `{"method": "session/update", "params": {"sessionId": "s", "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "\n\n> **Remote Control connected:** Continue this session."}}}}`
	server, _ := connectScript(t, fake, "session_notices = ['''"+remoteNotice+"''']\n"+options+"[[prompts]]\nreply = [\"Seen\"]\n", keepSessionOpen)

	dispatchTask(fake, 41, "Add plan model")

	prompts := testkit.WaitForValue(t, func() ([]string, bool) {
		prompts := leadPrompts(t, server)
		return prompts, len(prompts) == 1 && eventDelivered(t, server)
	})
	if strings.Contains(prompts[0], "You had no activity") {
		t.Errorf("prompt = %q", prompts[0])
	}
	if !strings.Contains(prompts[0], "# Event\n\n") || !strings.Contains(prompts[0], " dispatch of #41 ") {
		t.Errorf("prompt = %q", prompts[0])
	}
	sessions := chatSessions(t, server, leadChat, engine.LeadRole)
	if len(sessions) != 1 {
		t.Fatalf("sessions = %+v", sessions)
	}
	if notes := noteTexts(t, server, sessions[0].ID); len(notes) != 0 {
		t.Errorf("notes = %q", notes)
	}
	for _, message := range chatView(t, server, leadChat).Messages {
		if strings.Contains(message.Text, "Remote Control connected") {
			t.Errorf("startup chunk leaked into chat: %+v", message)
		}
	}
}

func TestAFailedStepBeforeTheFirstPromptLogsAndPublishesTheFailureAndALaterSessionDeliversTheItem(t *testing.T) {
	logged := &logBuffer{}
	log.SetOutput(logged)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	beforeTimeout := *engine.FirstPromptTimeout
	*engine.FirstPromptTimeout = 500 * time.Millisecond
	t.Cleanup(func() { *engine.FirstPromptTimeout = beforeTimeout })
	beforeHook := *engine.BeforeFirstPrompt
	var attempts atomic.Int64
	*engine.BeforeFirstPrompt = func(ctx context.Context) error {
		if attempts.Add(1) == 1 {
			<-ctx.Done()
			return ctx.Err()
		}
		return nil
	}
	t.Cleanup(func() { *engine.BeforeFirstPrompt = beforeHook })

	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, "[[prompts]]\nreply = [\"Seen\"]\n")
	changes, stop := server.Engine.Listen()
	defer stop()

	dispatchTask(fake, 41, "Add plan model")

	failure := waitForChange(t, changes, func(change engine.Change) bool {
		return change.Chat != nil && change.Chat.Key == leadChat && change.Chat.Error != ""
	}).Chat.Error
	if !strings.Contains(failure, context.DeadlineExceeded.Error()) {
		t.Errorf("chat error = %q", failure)
	}
	prompts := testkit.WaitForValue(t, func() ([]string, bool) {
		prompts := leadPrompts(t, server)
		return prompts, len(prompts) == 1 && eventDelivered(t, server)
	})
	if !strings.Contains(prompts[0], "# Event\n\n") {
		t.Errorf("prompt = %q", prompts[0])
	}
	sessions := chatSessions(t, server, leadChat, engine.LeadRole)
	if len(sessions) != 2 {
		t.Fatalf("sessions = %+v", sessions)
	}
	first := sessions[0]
	if first.EndReason.String != "failed" || len(promptTexts(t, server, first.ID)) != 0 {
		t.Errorf("first session = %+v", first)
	}
	wantLog := fmt.Sprintf("chat %v in session %d at step first prompt", leadChat, first.ID)
	if got := logged.String(); !strings.Contains(got, wantLog) {
		t.Errorf("log = %q, want %q", got, wantLog)
	}
}

func TestAStopBeforeTheFirstPromptEndsTheSessionAndStopsTheFirstOwnerMessage(t *testing.T) {
	beforeHook := *engine.BeforeFirstPrompt
	entered := make(chan struct{})
	var once sync.Once
	*engine.BeforeFirstPrompt = func(ctx context.Context) error {
		once.Do(func() { close(entered) })
		<-ctx.Done()
		return ctx.Err()
	}
	t.Cleanup(func() { *engine.BeforeFirstPrompt = beforeHook })

	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, "[[prompts]]\nreply = [\"Done.\"]\n")

	sendChat(t, server, leadChat, "Plan the loyalty API")
	<-entered
	sendChat(t, server, leadChat, "Also add a price")
	if view := chatView(t, server, leadChat); !view.Writing || !view.Stoppable {
		t.Fatalf("view = %+v", view)
	}

	stopChat(t, server, leadChat)

	session := waitForChatSession(t, server, leadChat, engine.LeadRole, func(s store.Session) bool {
		return s.EndedAt.Valid
	})
	if session.EndReason.String != "stopped" {
		t.Errorf("end reason = %s", session.EndReason.String)
	}
	waitForPolls(t, fake)
	sessions := chatSessions(t, server, leadChat, engine.LeadRole)
	if len(sessions) != 1 || len(leadPrompts(t, server)) != 0 {
		t.Errorf("sessions = %+v, prompts = %q", sessions, leadPrompts(t, server))
	}
	view := chatView(t, server, leadChat)
	if view.Writing || view.Stoppable {
		t.Errorf("view = %+v", view)
	}
	if len(view.Messages) != 2 {
		t.Fatalf("messages = %+v", view.Messages)
	}
	for _, message := range view.Messages {
		if !message.StoppedAt.Valid || message.DeliveredAt.Valid || message.FailedAt.Valid {
			t.Errorf("message = %+v", message)
		}
	}
}

func TestAStopBeforeTheFirstPromptWithALeadEventEndsTheSessionAndALaterSessionDeliversTheEvent(t *testing.T) {
	beforeHook := *engine.BeforeFirstPrompt
	entered := make(chan struct{})
	var attempts atomic.Int64
	*engine.BeforeFirstPrompt = func(ctx context.Context) error {
		if attempts.Add(1) == 1 {
			close(entered)
			<-ctx.Done()
			return ctx.Err()
		}
		return nil
	}
	t.Cleanup(func() { *engine.BeforeFirstPrompt = beforeHook })

	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, "[[prompts]]\nreply = [\"Seen\"]\n")

	dispatchTask(fake, 41, "Add plan model")
	<-entered
	if view := chatView(t, server, leadChat); !view.Writing || !view.Stoppable {
		t.Fatalf("view = %+v", view)
	}

	stopChat(t, server, leadChat)

	first := waitForChatSession(t, server, leadChat, engine.LeadRole, func(s store.Session) bool {
		return s.EndedAt.Valid
	})
	if first.EndReason.String != "stopped" || len(promptTexts(t, server, first.ID)) != 0 {
		t.Errorf("first session = %+v", first)
	}
	prompts := testkit.WaitForValue(t, func() ([]string, bool) {
		prompts := leadPrompts(t, server)
		return prompts, len(prompts) == 1 && eventDelivered(t, server)
	})
	if !strings.Contains(prompts[0], "# Event\n\n") {
		t.Errorf("prompt = %q", prompts[0])
	}
	if sessions := chatSessions(t, server, leadChat, engine.LeadRole); len(sessions) != 2 {
		t.Errorf("sessions = %+v", sessions)
	}
}
