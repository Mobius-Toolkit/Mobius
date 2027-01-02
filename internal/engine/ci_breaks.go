package engine

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
)

// readDefaultBranchCI asks the Bun server program to keep the breaks of the CI of the default branch of repository. When
// GitHub refuses the list of runs with a 4xx status, the Bun server program skips the CI for this poll, and so does Go.
// Else Go starts the Diagnoser while a diagnosis is open, creates the issue of each break that needs one, and starts the
// task of each open hard break.
func (e *Engine) readDefaultBranchCI(ctx context.Context, repository github.Repository) error {
	var answer struct {
		Skipped bool `json:"skipped"`
	}
	request := map[string]any{"repository": repository.FullName, "now": e.timeNow().UTC().Format(time.RFC3339Nano)}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/ci-breaks/read", request, &answer); err != nil || answer.Skipped {
		return err
	}
	if err := e.startDiagnoserOfBreaks(ctx, repository.FullName); err != nil {
		return err
	}
	if err := e.createCIBreakIssues(ctx, repository); err != nil {
		return err
	}
	return e.startCIBreakTasks(ctx, repository)
}

// startDiagnoserOfBreaks starts the Diagnoser while a diagnosis of repository is open.
func (e *Engine) startDiagnoserOfBreaks(ctx context.Context, repository string) error {
	if _, err := e.queries.NextCIDiagnosis(ctx, repository); errors.Is(err, sql.ErrNoRows) {
		return nil
	} else if err != nil {
		return err
	}
	return e.startDiagnoser(ctx, repository)
}
