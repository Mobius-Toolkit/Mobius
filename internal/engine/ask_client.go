package engine

import (
	"context"
	"net/http"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
)

// coordinatorAsk asks the Bun server program to add the question of the Coordinator.
func (e *Engine) coordinatorAsk(ctx context.Context, c caller, _ github.Repository, input askInput) (string, error) {
	questions := input.Questions
	if questions == nil {
		questions = []Question{}
	}
	var answer struct {
		Text    string `json:"text"`
		Refused string `json:"refused"`
	}
	err := e.bunCall(ctx, http.MethodPost, "/internal/coordinator-ask", map[string]any{"organization": c.organization, "text": input.Text, "questions": questions}, &answer)
	if err != nil {
		return "", err
	}
	if answer.Refused != "" {
		return "", refusal(answer.Refused)
	}
	return answer.Text, nil
}
