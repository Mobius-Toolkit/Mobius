package engine

import (
	"context"
	"database/sql"
	"errors"
	"net/http"

	gh "github.com/google/go-github/v93/github"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
)

// refusedByGitHub tells whether err is an answer of GitHub with a 4xx status, for example for a missing permission.
// The next poll tries a refused call again.
func refusedByGitHub(err error) bool {
	var refused *gh.ErrorResponse
	return errors.As(err, &refused) && refused.Response.StatusCode < 500
}

// ciTaskInstructions are the instructions of the Implementer of a CI task.
const ciTaskInstructions = "Mobius started this task for a hard break of the CI of the default branch. The issue body gives the failed run, the failed jobs, the failed steps and the end of the logs."

// createCIBreakIssues asks the Bun server program to create the task issue of each break of repository that needs one.
func (e *Engine) createCIBreakIssues(ctx context.Context, repository github.Repository) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/ci-breaks/create-issues", map[string]any{"repository": repository.FullName}, nil)
}

// startCIBreakTasks asks the Bun server program to start the task of each open hard break that never had a task. The
// drain holds the start.
func (e *Engine) startCIBreakTasks(ctx context.Context, repository github.Repository) error {
	if e.draining() {
		return nil
	}
	return e.bunCall(ctx, http.MethodPost, "/internal/ci-breaks/start-tasks", map[string]any{"repository": repository.FullName}, nil)
}

// ciStop gives the task issue numbers of the open hard breaks of repository that have an issue, also an issue that is
// not below the Workstream yet. The number 0 is no issue: it stands for a break with no issue and an open diagnosis.
func (e *Engine) ciStop(ctx context.Context, repository string) (map[int64]bool, error) {
	var answer struct {
		Issues []int64 `json:"issues"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/ci-breaks/stop", map[string]any{"repository": repository}, &answer); err != nil {
		return nil, err
	}
	stop := map[int64]bool{}
	for _, issue := range answer.Issues {
		stop[issue] = true
	}
	return stop, nil
}

// ciStopRefusal gives the refusal for a start of a task of issue number while the stop of repository is on, or nil.
func (e *Engine) ciStopRefusal(ctx context.Context, repository github.Repository, number int64) error {
	var answer struct {
		Refusal string `json:"refusal"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/ci-breaks/stop-refusal", map[string]any{"repository": repository.FullName, "issue": number}, &answer); err != nil {
		return err
	}
	if answer.Refusal != "" {
		return refuse("%s", answer.Refusal)
	}
	return nil
}

// DispatchCIBreakTask adds the task of the issue of a CI break in the Workstream, for the Bun server program.
func (e *Engine) DispatchCIBreakTask(ctx context.Context, repositoryName string, number int64, workstreamRepository string, workstream int64) error {
	repository, err := e.repository(repositoryName)
	if err != nil {
		return err
	}
	issue, err := repository.Issue(ctx, number)
	if err != nil {
		return err
	}
	if issue == nil {
		return refuse("GitHub has no issue %d in %s.", number, repositoryName)
	}
	return e.dispatch(ctx, repository, issue, workstreamRepository, workstream, appLogin(repository.AppSlug))
}

// StartCIBreakImplementer starts the Implementer of the dispatched task of the issue of a CI break, for the Bun server
// program.
func (e *Engine) StartCIBreakImplementer(ctx context.Context, repositoryName string, number int64, workstreamRepository string, workstream int64) error {
	repository, err := e.repository(repositoryName)
	if err != nil {
		return err
	}
	_, err = e.startImplementer(ctx, repository, workstreamRepository, workstream, number, ciTaskInstructions, sql.NullInt64{})
	return err
}
