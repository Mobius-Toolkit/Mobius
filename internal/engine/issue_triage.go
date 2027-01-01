package engine

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"strconv"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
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

// applyTriageChange asks the Bun server program to apply the incoming change of the label mobius:triage.
func (e *Engine) applyTriageChange(ctx context.Context, repository github.Repository, change store.IncomingChange) error {
	id, err := strconv.ParseInt(change.ExternalID, 10, 64)
	if err != nil {
		return err
	}
	request := map[string]any{
		"repository": repository.FullName,
		"change":     map[string]any{"repository": change.Repository, "number": change.Number, "change": change.Change, "actor": change.Actor, "id": id, "metadata": change.Metadata},
		"trusted":    e.trustedUser(change.Actor),
	}
	return e.bunCall(ctx, http.MethodPost, "/internal/incoming/apply-triage", request, nil)
}

// sendTriage writes the label mobius:triage to the issue when GitHub differs from issues.triage, and then copies the
// label to the labels of the row. A send that changes nothing leaves the labels of the row. An issue with no row has no
// triage.
func (e *Engine) sendTriage(ctx context.Context, repository github.Repository, change store.OutgoingChange) (bool, error) {
	number := change.Number.Int64
	triage, err := e.queries.GetIssueTriage(ctx, store.GetIssueTriageParams{Repository: change.Repository, Number: number})
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return false, err
	}
	issue, err := repository.Issue(ctx, number)
	if err != nil {
		return e.failed(ctx, repository, change, err)
	}
	if issue == nil {
		return false, e.refuse(ctx, change)
	}
	if pending, err := e.sendLabel(ctx, repository, change, issue, triageLabel, triage); pending || err != nil {
		return pending, err
	}
	if hasLabel(issue, triageLabel) == triage {
		return false, nil
	}
	sent, err := e.queries.GetOutgoingChange(ctx, change.ID)
	if err != nil || sent.Status != "sent" {
		return false, err
	}
	if triage {
		return false, e.changeCopiedLabels(ctx, change.Repository, number, []string{triageLabel}, nil)
	}
	return false, e.changeCopiedLabels(ctx, change.Repository, number, nil, []string{triageLabel})
}
