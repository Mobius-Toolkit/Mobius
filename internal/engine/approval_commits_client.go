package engine

import (
	"context"
	"net/http"

	gh "github.com/google/go-github/v93/github"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

// approvedHeadText asks the Bun server program for the lines that follow the first line of the event ready_for_approval
// when the Lead approved an earlier head of the pull request. again tells that Mobius can approve the head again.
func (e *Engine) approvedHeadText(ctx context.Context, repository github.Repository, task store.Task, pullRequest *gh.PullRequest) (text string, again bool, err error) {
	request := map[string]any{
		"repository":   repository.FullName,
		"pullRequest":  pullRequest.GetNumber(),
		"head":         pullRequest.GetHead().GetSHA(),
		"approvedHead": task.ApprovedHead.String,
		"hasReport":    task.ApprovedReport.Valid && task.ApprovedReport.String != "",
	}
	var answer struct {
		Text  string `json:"text"`
		Again bool   `json:"again"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/approval-commits/approved-head", request, &answer); err != nil {
		return "", false, err
	}
	return answer.Text, answer.Again, nil
}
