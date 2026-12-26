package engine

import (
	"context"
	"fmt"
	"time"
)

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

// track marks the background tasks of the session from an update. The Bun server program follows the autonomous turns.
// The caller holds a.mu.
func (a *Agent) track(notification map[string]any, kind string) {
	if kind == "tool_call" || kind == "tool_call_update" {
		a.markBackground(notification["update"])
	}
}

// markBackground sets a.background when the tool call update starts a background task of the session: an async result
// of the Agent tool, a tool call with run_in_background, or a command that the CLI moved to the background to deliver a
// message. The mark parentToolUseId can be only on the first update
// of a tool call, so the session keeps the calls of subagents. A task of a subagent is no start: the CLI sends its end
// to the subagent. The caller holds a.mu.
func (a *Agent) markBackground(update any) {
	id := stringField(update, "toolCallId")
	if field(update, "_meta", "claudeCode", "parentToolUseId") != nil {
		if a.subagentCalls == nil {
			a.subagentCalls = map[string]struct{}{}
		}
		a.subagentCalls[id] = struct{}{}
	}
	if _, subagent := a.subagentCalls[id]; subagent {
		return
	}
	if field(update, "_meta", "claudeCode", "toolResponse", "isAsync") == true ||
		field(update, "_meta", "claudeCode", "toolResponse", "backgroundedToDeliverMessage") == true ||
		field(update, "rawInput", "run_in_background") == true {
		a.background = true
	}
}

// setBackground records the state that the agent gave with background_state.
func (a *Agent) setBackground(running bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.background = running
}

// waitBackground is the step of a Role that waits for the background tasks of its session after a Prompt. When the
// session started a background task, it sends prompt, and again each backgroundCheckInterval, until the agent calls
// background_state with done. Prompt holds while an autonomous turn runs. After backgroundTimeout, waitBackground adds
// a note and ends. The reply text of the session is the reply text of the last turn. New details end the wait at once,
// also during the sleep between two prompts, so that the caller sends them. A stop ends the wait with no error: the
// caller reads ctx.
func (a *Agent) waitBackground(ctx context.Context, prompt string) error {
	started := time.Now()
	for {
		a.mu.Lock()
		waiting := a.background && len(a.details) == 0
		a.mu.Unlock()
		if !waiting {
			return nil
		}
		if err := a.Prompt(ctx, prompt, nil); err != nil {
			return err
		}
		a.mu.Lock()
		waiting = a.background && len(a.details) == 0
		a.mu.Unlock()
		if !waiting || ctx.Err() != nil {
			return nil
		}
		if time.Since(started) >= backgroundTimeout {
			a.setBackground(false)
			return a.addNote(ctx, backgroundTimeoutNote())
		}
		select {
		case <-ctx.Done():
			return nil
		case <-a.wake:
		case <-time.After(backgroundCheckInterval):
		}
	}
}

func backgroundTimeoutNote() string {
	return fmt.Sprintf("A background task still ran after %s. Mobius ends the wait for the background tasks.", backgroundTimeout)
}
