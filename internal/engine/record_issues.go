package engine

import (
	"context"
	"net/http"
)

// organizationMaintenance asks the Bun server program for the maintenance Workstream of the organization: the issue
// repository, and the number of its maintenance Workstream, or 0 when it has none. It gives a refusal when Mobius has no
// issue repository for the organization.
func (e *Engine) organizationMaintenance(ctx context.Context, organization string) (issueAt, error) {
	var answer struct {
		Repository string `json:"repository"`
		Number     int64  `json:"number"`
		Refusal    string `json:"refusal"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/record-issues/maintenance", map[string]any{"organization": organization}, &answer); err != nil {
		return issueAt{}, err
	}
	if answer.Refusal != "" {
		return issueAt{}, refuse("%s", answer.Refusal)
	}
	repository, err := e.repository(answer.Repository)
	return issueAt{repository, answer.Number}, err
}

// IssueRepositoryOf gives the issue repository of the organization for the Bun server program. The refusal text is empty
// when Mobius has the repository.
func (e *Engine) IssueRepositoryOf(ctx context.Context, organization string) (repository, refusal string, err error) {
	found, err := e.workstreamRepository(ctx, organization)
	if Refused(err) {
		return "", err.Error(), nil
	}
	return found.FullName, "", err
}

// createRecordIssue asks the Bun server program to create the issue of a record of Mobius (a CI break, a CI failure, a
// check timeout or an init failure) below the maintenance Workstream of the organization of the repository. It gives
// the status created, no-workstream or refused.
func (e *Engine) createRecordIssue(ctx context.Context, repository, title, body string, start bool, record recordRef) (string, error) {
	var answer struct {
		Status string `json:"status"`
	}
	request := map[string]any{"repository": repository, "title": title, "body": body, "start": start, "kind": record.Kind, "id": record.ID}
	err := e.bunCall(ctx, http.MethodPost, "/internal/record-issues/create", request, &answer)
	return answer.Status, err
}
