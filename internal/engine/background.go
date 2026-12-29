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
