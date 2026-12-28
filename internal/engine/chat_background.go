package engine

import (
	"context"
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
	running, _, err := a.backgroundCall(ctx, "read")
	return running, err
}
