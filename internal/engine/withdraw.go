package engine

import (
	"context"
	"net/http"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
)

const withdrawDescription = "Take back your own open request when the Owner answers or decides in the chat. The ID is the ID that ask of the Coordinator and each tool that waits for the approval of the Owner return. For a question or a pending action, Mobius closes its Inbox item and its row in the tray. A pending action does not run. The Lead closes a question on GitHub with close_question, not with withdraw."

type withdrawInput struct {
	ID int64 `json:"id"`
}

// withdraw asks the Bun server program to close the open request id of c.
func (e *Engine) withdraw(ctx context.Context, c caller, _ github.Repository, input withdrawInput) (string, error) {
	var answer struct {
		Text    string `json:"text"`
		Refused string `json:"refused"`
	}
	err := e.bunCall(ctx, http.MethodPost, "/internal/withdraw", map[string]any{"lead": c.role == LeadRole, "organization": c.organization, "repository": c.repository, "workstream": c.workstream, "id": input.ID}, &answer)
	if err != nil {
		return "", err
	}
	if answer.Refused != "" {
		return "", refusal(answer.Refused)
	}
	return answer.Text, nil
}
