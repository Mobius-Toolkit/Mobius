package engine

import (
	"context"
	"database/sql"
	"net/http"
	"time"

	gh "github.com/google/go-github/v93/github"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

const (
	issueCommentsEndpoint  = "issue_comments"
	reviewCommentsEndpoint = "review_comments"
)

type commentCursor struct {
	Since *string `json:"since"`
	Etag  *string `json:"etag"`
}

func (c commentCursor) params(repository, endpoint string) store.SetSyncCursorParams {
	params := store.SetSyncCursorParams{Repository: repository, Endpoint: endpoint}
	if c.Since != nil {
		params.Since = sql.NullString{String: *c.Since, Valid: true}
	}
	if c.Etag != nil {
		params.Etag = sql.NullString{String: *c.Etag, Valid: true}
	}
	return params
}

func commentsRequest(repository string, issuesSince time.Time) map[string]any {
	request := map[string]any{"repository": repository}
	if !issuesSince.IsZero() {
		request["issuesSince"] = issuesSince.UTC().Format(time.RFC3339Nano)
	}
	return request
}

func (e *Engine) newIssueComments(ctx context.Context, repository github.Repository, issuesSince time.Time) (map[int64][]*gh.IssueComment, store.SetSyncCursorParams, error) {
	var answer struct {
		Comments map[int64][]*gh.IssueComment `json:"comments"`
		Cursor   commentCursor                `json:"cursor"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/comments/issues", commentsRequest(repository.FullName, issuesSince), &answer); err != nil {
		return nil, store.SetSyncCursorParams{}, err
	}
	return answer.Comments, answer.Cursor.params(repository.FullName, issueCommentsEndpoint), nil
}

func (e *Engine) newReviewComments(ctx context.Context, repository github.Repository, issuesSince time.Time) (map[int64][]*gh.PullRequestComment, store.SetSyncCursorParams, error) {
	var answer struct {
		Comments map[int64][]*gh.PullRequestComment `json:"comments"`
		Cursor   commentCursor                      `json:"cursor"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/comments/reviews", commentsRequest(repository.FullName, issuesSince), &answer); err != nil {
		return nil, store.SetSyncCursorParams{}, err
	}
	return answer.Comments, answer.Cursor.params(repository.FullName, reviewCommentsEndpoint), nil
}
