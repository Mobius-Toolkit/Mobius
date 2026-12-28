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

// waitBackground is the step of a Role that waits for the background tasks of its session after a Prompt. When the
// session started a background task, it sends prompt, and again each backgroundCheckInterval, until the agent calls
// background_state with done. Prompt holds while an autonomous turn runs. After backgroundTimeout, waitBackground adds
// a note and ends. The reply text of the session is the reply text of the last turn. New details end the wait at once,
// also during the sleep between two prompts, so that the caller sends them. A stop ends the wait with no error: the
// caller reads ctx.
func (a *Agent) waitBackground(ctx context.Context, prompt string) error {
	started := time.Now()
	for {
		_, waiting, err := a.backgroundCall(ctx, "read")
		if err != nil || !waiting {
			return err
		}
		if err := a.Prompt(ctx, prompt, nil); err != nil {
			return err
		}
		_, waiting, err = a.backgroundCall(ctx, "read")
		if err != nil || !waiting || ctx.Err() != nil {
			return err
		}
		if time.Since(started) >= backgroundTimeout {
			if _, _, err := a.backgroundCall(ctx, "clear"); err != nil {
				return err
			}
			return a.addNote(ctx, backgroundTimeoutNote())
		}
		if err := a.waitWake(ctx, backgroundCheckInterval); err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
	}
}

func backgroundTimeoutNote() string {
	return fmt.Sprintf("A background task still ran after %s. Mobius ends the wait for the background tasks.", backgroundTimeout)
}
