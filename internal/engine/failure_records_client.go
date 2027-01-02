package engine

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/runner"
)

// recordCheckTimeout asks the Bun server program to store the timeout of the local check of the session a, when its
// repository has no open record.
func (e *Engine) recordCheckTimeout(ctx context.Context, a *Agent, j *job, output string) error {
	request := map[string]any{
		"repository": j.task.Repository,
		"taskIssue":  j.task.Issue,
		"session":    a.id,
		"timeout":    e.config.CheckTimeout.String(),
		"output":     output,
		"worktree":   a.dir,
	}
	return e.bunCall(ctx, http.MethodPost, "/internal/failure-records/check-timeout", request, nil)
}

// recordInitFailure asks the Bun server program to store the failure of the init script of the session a, when its
// repository has no open record and no open break of the CI of the default branch.
func (e *Engine) recordInitFailure(ctx context.Context, a *Agent, j *job, result, output string) error {
	commit, err := runner.RevParse(ctx, e.config.DataDir, a.dir, "HEAD")
	if err != nil {
		return err
	}
	request := map[string]any{
		"repository": j.task.Repository,
		"taskIssue":  j.task.Issue,
		"session":    a.id,
		"commit":     commit,
		"result":     result,
		"output":     output,
		"worktree":   a.dir,
	}
	return e.bunCall(ctx, http.MethodPost, "/internal/failure-records/init-failure", request, nil)
}

func (e *Engine) createCheckTimeoutIssue(ctx context.Context, repository github.Repository) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/failure-records/check-timeout-issue", map[string]any{"repository": repository.FullName}, nil)
}

func (e *Engine) createInitFailureIssue(ctx context.Context, repository github.Repository) error {
	request := map[string]any{"repository": repository.FullName, "timeLimit": e.config.CheckTimeout.String()}
	return e.bunCall(ctx, http.MethodPost, "/internal/failure-records/init-failure-issue", request, nil)
}

func (e *Engine) createCIFailureIssues(ctx context.Context, repository github.Repository) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/failure-records/ci-failure-issues", map[string]any{"repository": repository.FullName}, nil)
}

// CreateRecordIssue creates the issue of a record of Mobius for the Bun server program below the maintenance Workstream of
// the organization of the repository. It gives no-workstream when the organization has no open maintenance Workstream,
// and refused when Mobius has no issue repository for the organization.
func (e *Engine) CreateRecordIssue(ctx context.Context, repositoryName, title, body string, start bool, kind string, id int64) (string, error) {
	repository, err := e.repository(repositoryName)
	if err != nil {
		return "", err
	}
	workstream, err := e.organizationMaintenance(ctx, repository.Owner())
	if Refused(err) {
		log.Printf("find the maintenance Workstream for %s: %v", repository.FullName, err)
		return "refused", nil
	}
	if err != nil {
		return "", err
	}
	if workstream.number == 0 {
		return "no-workstream", nil
	}
	if err := e.createRecordIssue(ctx, repository, workstream, title, body, start, recordRef{kind, id}); err != nil {
		return "", err
	}
	return "created", nil
}

// endCIFailures asks the Bun server program to end each open failure record of repository whose issue is closed. When a
// merged pull request closed the issue, the Bun server program updates the branch of each open pull request of the
// record whose head is the head of its place. Then, until the head of the pull request changes or branchUpdateWait
// passes, it makes the next poll read the pull request from GitHub again, because GitHub adds the merge commit after its
// answer to the update. A failed step is an error, and the next poll tries again.
func (e *Engine) endCIFailures(ctx context.Context, repository github.Repository) error {
	request := map[string]any{
		"repository":   repository.FullName,
		"now":          e.timeNow().UTC().Format(time.RFC3339Nano),
		"updatedAfter": e.timeNow().Add(-2 * branchUpdateWait).UTC().Format(time.RFC3339Nano),
	}
	var answer struct {
		Updated []int64 `json:"updated"`
		Waiting []struct {
			PullRequest     int64  `json:"pullRequest"`
			Head            string `json:"head"`
			BranchUpdatedAt string `json:"branchUpdatedAt"`
		} `json:"waiting"`
		Errors []string `json:"errors"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/failure-records/end-ci-failures", request, &answer); err != nil {
		return err
	}
	errs := make([]error, 0, len(answer.Errors))
	for _, text := range answer.Errors {
		errs = append(errs, errors.New(text))
	}
	for _, number := range answer.Updated {
		e.pull(repository, number).changed = true
	}
	for _, place := range answer.Waiting {
		errs = append(errs, e.awaitMergeCommit(repository, place.PullRequest, place.Head, place.BranchUpdatedAt))
	}
	return errors.Join(errs...)
}

// awaitMergeCommit makes the next poll read the pull request number from GitHub while the earlier read still has the
// head of its place and branchUpdateWait has not passed since the update.
func (e *Engine) awaitMergeCommit(repository github.Repository, number int64, head, branchUpdatedAt string) error {
	updatedAt, err := time.Parse(time.RFC3339Nano, branchUpdatedAt)
	if err != nil {
		return fmt.Errorf("read the update time of the pull request #%d: %w", number, err)
	}
	state := e.pull(repository, number)
	if state.pullRequest.GetState() == "open" && state.pullRequest.GetHead().GetSHA() == head && e.timeNow().Sub(updatedAt) < branchUpdateWait {
		state.changed = true
	}
	return nil
}
