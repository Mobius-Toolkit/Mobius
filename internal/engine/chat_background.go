package engine

import (
	"context"
	"fmt"
	"strings"
	"time"
)

// waitChatBackground holds the idle chat open while a background task of the session runs. It sends
// chatBackgroundPrompt, and again each backgroundCheckInterval, until the agent calls background_state with done. The
// reply text of the turn with done goes to the chat. started is the time of the first prompt of the session, and
// waitChatBackground gives true when the chat must close: the drain started, or backgroundTimeout passed. A queued
// item ends the wait at once, also during the sleep between two prompts and during a wait turn, and gives false. The
// drain also cancels a wait turn.
func (e *Engine) waitChatBackground(c *chat, a *Agent, started *time.Time) (bool, error) {
	if started.IsZero() {
		*started = time.Now()
	}
	for {
		if e.draining() {
			return true, nil
		}
		if time.Since(*started) >= backgroundTimeout {
			return true, a.addNote(c.ctx, backgroundTimeoutNote())
		}
		a.setAuthor("")
		cancelled, err := e.backgroundTurn(c, a)
		if err != nil {
			return false, err
		}
		running, err := a.backgroundRunning(c.ctx)
		if err != nil {
			return false, err
		}
		if !running {
			*started = time.Time{}
			return cancelled && e.draining(), e.tellBackgroundResult(c, a)
		}
		if cancelled {
			return e.draining(), nil
		}
		closing, queued, err := e.sleepBackground(c)
		if err != nil || closing || queued {
			return closing, err
		}
	}
}

// backgroundTurn runs the wait turn. The turn can run for many minutes, so an item that is queued during it, or the
// start of the drain, cancels it. The background flag stays set, and the reply text of a cancelled turn goes to no chat
// message. While an autonomous turn of the CLI holds the wait prompt, the stop only keeps the prompt back, so the
// autonomous turn ends by itself.
func (e *Engine) backgroundTurn(c *chat, a *Agent) (cancelled bool, err error) {
	e.chatsMu.Lock()
	c.backgroundTurn = true
	e.chatsMu.Unlock()
	defer func() {
		e.chatsMu.Lock()
		c.backgroundTurn = false
		e.chatsMu.Unlock()
	}()
	done := make(chan error, 1)
	go func() { done <- e.turn(c, a, chatBackgroundPrompt, nil, false) }()
	ticker := time.NewTicker(cancelResend)
	defer ticker.Stop()
	for {
		select {
		case err := <-done:
			a.takeStop()
			return cancelled, err
		case <-c.wake:
		case <-ticker.C:
		}
		e.chatsMu.Lock()
		queued := len(c.queue) > 0
		e.chatsMu.Unlock()
		if queued || e.draining() {
			cancelled = true
			_ = a.stop(context.WithoutCancel(c.ctx))
		}
	}
}

// sleepBackground holds for backgroundCheckInterval. It ends early when an item is queued or the drain starts.
func (e *Engine) sleepBackground(c *chat) (closing, queued bool, err error) {
	timer := time.NewTimer(backgroundCheckInterval)
	defer timer.Stop()
	for {
		e.chatsMu.Lock()
		queued := len(c.queue) > 0
		e.chatsMu.Unlock()
		if queued || e.draining() {
			return !queued, queued, nil
		}
		select {
		case <-c.ctx.Done():
			return false, false, c.ctx.Err()
		case <-timer.C:
			return false, false, nil
		case <-c.wake:
		}
	}
}

// tellBackgroundResult adds the reply text of the last turn of a to the chat, unless it is empty.
func (e *Engine) tellBackgroundResult(c *chat, a *Agent) error {
	text := strings.TrimSpace(a.replyText())
	if text == "" {
		return nil
	}
	author := leadAuthor
	if c.key.Workstream == 0 {
		author = coordinatorAuthor
	}
	_, err := e.addChatMessage(c.ctx, c.key, author, text, "", "", nil, nil, false, 0)
	return err
}

// backgroundRunning tells if a background task of the session still runs, by the last state of the agent.
func (a *Agent) backgroundRunning(ctx context.Context) (bool, error) {
	running, _, err := a.backgroundCall(ctx)
	return running, err
}

// absorbTimeout is the time with no work update after an autonomous end, while a prompt runs, after which Mobius
// takes the prompt as absorbed into the autonomous turn.
var absorbTimeout = 30 * time.Second

// backgroundCheckInterval is the time between the end of a turn of waitBackground that left a background task running
// and the next wait prompt.
var backgroundCheckInterval = 5 * time.Minute

// backgroundTimeout is the total time after which waitBackground stops to wait for the background tasks.
var backgroundTimeout = time.Hour

// backgroundPrompt is the prompt of waitBackground.
const backgroundPrompt = "Before your final report, check each background task that you started. If a task still runs, call `background_state` with `running` and end the turn. Mobius asks again later. If each task ended, call `background_state` with `done` and give your full final report."

// implementerBackgroundPrompt is the prompt of waitBackground for the Implementer. The Implementer gives no final report.
const implementerBackgroundPrompt = "Before the local check, check each background task that you started. If a task still runs, call `background_state` with `running` and end the turn. Mobius asks again later. If each task ended, commit all work, call `background_state` with `done`, and end the turn."

// chatBackgroundPrompt is the prompt of waitChatBackground. The reply text of the turn with done goes to the chat.
const chatBackgroundPrompt = "Check each background task that you started. If a task still runs, call `background_state` with `running` and end the turn. Mobius asks again later. If each task ended, call `background_state` with `done`, and write in your reply only what the Owner must know from their results."

// backgroundRoles are the Roles that wait for the background tasks of their session before the work of the session
// ends. They get the tool background_state.
var backgroundRoles = []string{OperatorRole, ResearcherRole, JudgeRole, DiagnoserRole, CuratorRole, TriagerRole, ReviewerRole, ImplementerRole, LeadRole, CoordinatorRole}

// waitBackground is the step of a Role that waits for the background tasks of its session after a Prompt. The Bun server
// program sends prompt while the session has a background task, and again each backgroundCheckInterval, until the agent
// calls background_state with done. After backgroundTimeout, it adds a note and ends. New details end the wait at once.
func (a *Agent) waitBackground(ctx context.Context, prompt string) error {
	return a.prompt(ctx, prompt, nil, &backgroundWait{
		Interval: backgroundCheckInterval,
		Timeout:  backgroundTimeout,
		Note:     backgroundTimeoutNote(),
	})
}

func backgroundTimeoutNote() string {
	return fmt.Sprintf("A background task still ran after %s. Mobius ends the wait for the background tasks.", backgroundTimeout)
}
