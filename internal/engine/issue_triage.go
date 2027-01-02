package engine

import (
	"context"
	"net/http"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
	gh "github.com/google/go-github/v93/github"
)

// setTriage sets the triage state of the issue number in the Bun server program, and it tells if the state changed.
func (e *Engine) setTriage(ctx context.Context, repository github.Repository, number int64, triage bool) (bool, error) {
	var answer struct {
		Changed bool `json:"changed"`
	}
	err := e.bunCall(ctx, http.MethodPost, "/internal/issues/set-triage", map[string]any{"repository": repository.FullName, "number": number, "triage": triage}, &answer)
	return answer.Changed, err
}

// addTriageRows asks the Bun server program to add a row with the triage state for each open issue of repository that
// has the label mobius:triage and no row. It runs one time for each repository.
func (e *Engine) addTriageRows(ctx context.Context, repository github.Repository) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/issues/add-triage-rows", map[string]any{"repository": repository.FullName}, nil)
}

// hasTriageState tells if the issue has the label mobius:triage or a row in issues. The poll reads the events of such an
// issue, so it sees each change of the label.
func (e *Engine) hasTriageState(ctx context.Context, repository string, issue *gh.Issue) (bool, error) {
	var answer struct {
		Triage bool `json:"triage"`
	}
	err := e.bunCall(ctx, http.MethodPost, "/internal/issues/has-triage-state", map[string]any{"repository": repository, "number": issue.GetNumber(), "labeled": hasLabel(issue, triageLabel)}, &answer)
	return answer.Triage, err
}
