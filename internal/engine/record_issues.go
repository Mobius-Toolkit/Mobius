package engine

import (
	"context"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
)

// createRecordIssue creates the issue of a record of Mobius (a CI break, a CI failure, a check timeout or an init
// failure) below the Workstream, with the create handler. The Bun server program stores the id of the new row in the
// record in the same transaction. The send of the create writes the number to the record. A send that fails leaves the create
// pending, and a later poll sends it again.
func (e *Engine) createRecordIssue(ctx context.Context, repository github.Repository, workstream issueAt, title, body string, start bool, record recordRef) error {
	_, createID, err := e.addIssueToCreate(ctx, repository, issueRef{workstream.repository.FullName, workstream.number}, title, body, "", nil, nil, nil, nil, false, start, &record)
	if err != nil {
		return err
	}
	return e.sendNow(ctx, repository, createID)
}
