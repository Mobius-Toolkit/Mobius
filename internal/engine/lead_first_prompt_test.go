package engine_test

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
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
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(time.Minute):
				return context.DeadlineExceeded
			}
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
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Minute):
			return context.DeadlineExceeded
		}
	}
	t.Cleanup(func() { *engine.BeforeFirstPrompt = beforeHook })

	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, "[[prompts]]\nreply = [\"Done.\"]\n")

	sendChat(t, server, leadChat, "Plan the loyalty API")
	waitSignal(t, entered, "first prompt hook")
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
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(time.Minute):
				return context.DeadlineExceeded
			}
		}
		return nil
	}
	t.Cleanup(func() { *engine.BeforeFirstPrompt = beforeHook })

	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, "[[prompts]]\nreply = [\"Seen\"]\n")

	dispatchTask(fake, 41, "Add plan model")
	waitSignal(t, entered, "first prompt hook")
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

// Serial: the test changes LeadFetchTimeout.
func TestALeadSessionWithASlowFetchSendsItsFirstPromptWithTheLastFetch(t *testing.T) {
	const fact = "Plans store cents."
	fake := testkit.NewFakeGitHub(t)
	var blockFetch, seedFetched atomic.Bool
	fetchStarted := make(chan struct{})
	var startOnce sync.Once
	release := make(chan struct{})
	files := http.FileServer(http.Dir(fake.Remote(shop)))
	remote := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if blockFetch.Load() {
			startOnce.Do(func() { close(fetchStarted) })
			select {
			case <-r.Context().Done():
			case <-release:
			}
			return
		}
		seedFetched.Store(true)
		files.ServeHTTP(w, r)
	}))
	t.Cleanup(remote.Close)
	t.Cleanup(func() { close(release) })

	server, _ := connect(t, fake, "[[prompts]]\nreply = [\"Hello\"]\n")
	fake.CommitFile(shop, "AGENTS.md", fact, "Add the facts")
	cmd := exec.Command("git", "update-server-info")
	cmd.Dir = fake.Remote(shop)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("update-server-info: %v: %s", err, out)
	}
	fake.SetCloneURL(shop, remote.URL)
	waitForPolls(t, fake)
	sendChat(t, server, leadChat, "Seed the clone.")
	first := endedChatSession(t, server, 0)
	if !seedFetched.Load() {
		t.Fatal("the first session did not fetch from the remote")
	}

	beforeTimeout := *engine.LeadFetchTimeout
	*engine.LeadFetchTimeout = 100 * time.Millisecond
	t.Cleanup(func() { *engine.LeadFetchTimeout = beforeTimeout })
	blockFetch.Store(true)

	sendChat(t, server, leadChat, "Read the facts.")

	waitSignal(t, fetchStarted, "blocked fetch")
	session := waitForChatSession(t, server, leadChat, engine.LeadRole, func(s store.Session) bool {
		return s.ID != first.ID && len(promptTexts(t, server, s.ID)) > 0
	})
	prompts := promptTexts(t, server, session.ID)
	if !strings.Contains(prompts[0], "# Repository facts\n\n"+fact+"\n\n") {
		t.Errorf("prompt = %s", prompts[0])
	}
	if strings.Contains(prompts[0], "Mobius fetched the bare clone of") {
		t.Errorf("prompt has the fetch line after a failed fetch: %s", prompts[0])
	}
}

func waitSignal(t *testing.T, ch <-chan struct{}, name string) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(time.Minute):
		t.Fatalf("timed out waiting for %s", name)
	}
}

// Serial: the test changes FirstPromptTimeout and LeadFetchTimeout.
func TestAHeldGitLockEndsTheSessionAtFirstPromptTimeout(t *testing.T) {
	logged := &logBuffer{}
	log.SetOutput(logged)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	beforeFirst := *engine.FirstPromptTimeout
	*engine.FirstPromptTimeout = 200 * time.Millisecond
	t.Cleanup(func() { *engine.FirstPromptTimeout = beforeFirst })
	beforeFetch := *engine.LeadFetchTimeout
	*engine.LeadFetchTimeout = 50 * time.Millisecond
	t.Cleanup(func() { *engine.LeadFetchTimeout = beforeFetch })

	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, "[[prompts]]\nreply = [\"Hello\"]\n")
	server.Engine.LockGit()
	var locked atomic.Bool
	locked.Store(true)
	t.Cleanup(func() {
		if locked.Swap(false) {
			server.Engine.UnlockGit()
		}
	})

	sendChat(t, server, leadChat, "Plan the loyalty API")

	session := waitForChatSession(t, server, leadChat, engine.LeadRole, func(s store.Session) bool {
		return s.EndedAt.Valid
	})
	if locked.Swap(false) {
		server.Engine.UnlockGit()
	}
	if session.EndReason.String != "failed" || len(promptTexts(t, server, session.ID)) != 0 {
		t.Errorf("session = %+v", session)
	}
	wantLog := fmt.Sprintf("chat %v in session %d at step repository sections", leadChat, session.ID)
	if got := logged.String(); !strings.Contains(got, wantLog) {
		t.Errorf("log = %q, want %q", got, wantLog)
	}
}

// Serial: the test changes LeadFetchTimeout.
func TestAStopEndsALeadSessionWhileAnotherJobHoldsTheGitLock(t *testing.T) {
	logged := &logBuffer{}
	log.SetOutput(logged)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	beforeFetch := *engine.LeadFetchTimeout
	*engine.LeadFetchTimeout = 50 * time.Millisecond
	t.Cleanup(func() { *engine.LeadFetchTimeout = beforeFetch })

	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, "[[prompts]]\nreply = [\"Hello\"]\n")
	server.Engine.LockGit()
	var locked atomic.Bool
	locked.Store(true)
	t.Cleanup(func() {
		if locked.Swap(false) {
			server.Engine.UnlockGit()
		}
	})

	sendChat(t, server, leadChat, "Plan the loyalty API")

	testkit.WaitFor(t, func() bool {
		return strings.Contains(logged.String(), "use the last fetch")
	})
	stopChat(t, server, leadChat)

	session := waitForChatSession(t, server, leadChat, engine.LeadRole, func(s store.Session) bool {
		return s.EndedAt.Valid
	})
	if locked.Swap(false) {
		server.Engine.UnlockGit()
	}
	if session.EndReason.String != "stopped" || len(promptTexts(t, server, session.ID)) != 0 {
		t.Errorf("session = %+v", session)
	}
}
