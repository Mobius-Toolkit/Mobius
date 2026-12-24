package engine

import (
	"context"
	"log"
	"net/http"

	"github.com/Mobius-Toolkit/Mobius/internal/runner"
)

// usageSubject gives the fields of the session that the usage rows of the Bun server program need.
func (a *Agent) usageSubject() map[string]any {
	var issue *int64
	if a.spec.Issue.Valid {
		issue = &a.spec.Issue.Int64
	}
	return map[string]any{
		"task":         a.spec.Task,
		"issue":        issue,
		"workstream":   a.spec.Workstream,
		"organization": a.spec.Organization,
		"repository":   a.spec.Repository,
		"role":         a.spec.Role,
		"harness":      a.binding.Harness,
		"model":        a.binding.Model,
		"effort":       a.binding.Effort,
	}
}

// usageCall calls a usage route of the Bun server program and logs its error. A failed call loses only the usage data.
func (a *Agent) usageCall(path string, request any) {
	a.engine.usageCallQuiet(path, request)
}

func (e *Engine) usageCallQuiet(path string, request any) {
	ctx, cancel := context.WithTimeout(context.Background(), slotTimeout)
	defer cancel()
	if err := e.bunCall(ctx, http.MethodPost, path, request, nil); err != nil {
		log.Printf("call %s: %v", path, err)
	}
}

// endUsageTurn sends the end of a turn: the Bun server program adds the usage row of the turn.
func (a *Agent) endUsageTurn(result runner.PromptResult, promptErr error) {
	acpSession := ""
	a.mu.Lock()
	if a.session != nil {
		acpSession = a.session.ID()
	}
	a.mu.Unlock()
	a.usageCall("/internal/usage/turn-end", map[string]any{
		"session":    a.id,
		"subject":    a.usageSubject(),
		"acpSession": acpSession,
		"dir":        a.spec.Dir,
		"stopReason": result.StopReason,
		"failed":     promptErr != nil,
		"usage":      result.Usage,
		"meta":       result.Meta,
	})
}

// limitTurn is the limit state of a turn that the Bun server program read at its end.
type limitTurn struct {
	Limited      bool   `json:"limited"`
	LimitText    string `json:"limitText"`
	Subscription bool   `json:"subscription"`
}

// limitCall calls a limit route of the Bun server program and logs its error. A failed call loses only the detect of a
// usage limit.
func (a *Agent) limitCall(path string, request, answer any) {
	ctx, cancel := context.WithTimeout(context.Background(), slotTimeout)
	defer cancel()
	if err := a.engine.bunCall(ctx, http.MethodPost, path, request, answer); err != nil {
		log.Printf("call %s: %v", path, err)
	}
}

// limitReading is the answer of /internal/limits/state: resetHint in milliseconds since the epoch, or 0.
type limitReading struct {
	ResetHint    int64 `json:"resetHint"`
	Subscription bool  `json:"subscription"`
}

func (a *Agent) limitState() limitReading {
	var state limitReading
	a.limitCall("/internal/limits/state", map[string]any{"session": a.id}, &state)
	return state
}

// replyCall calls a reply route of the Bun server program and logs its error. A failed call loses only the reply text.
func (a *Agent) replyCall(path string, request, answer any) {
	ctx, cancel := context.WithTimeout(context.Background(), slotTimeout)
	defer cancel()
	if err := a.engine.bunCall(ctx, http.MethodPost, path, request, answer); err != nil {
		log.Printf("call %s: %v", path, err)
	}
}

// replyReading is the answer of /internal/replies/state: the reply text of the last turn after its last tool call, and
// whether the reply text goes to a chat.
type replyReading struct {
	Text    string `json:"text"`
	HasChat bool   `json:"hasChat"`
}

func (a *Agent) replyState() replyReading {
	var state replyReading
	a.replyCall("/internal/replies/state", map[string]any{"session": a.id}, &state)
	return state
}
