package engine

import (
	"context"
	"log"
	"net/http"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
)

// checkCopiedTrees asks the Bun server program to check the copied trees of repository against GitHub. It gives the
// repositories of the incoming changes that the check added. A failed call gives none.
func (e *Engine) checkCopiedTrees(ctx context.Context, repository github.Repository, forceWalk map[issueRef]bool) []string {
	walk := []map[string]any{}
	for ref := range forceWalk {
		walk = append(walk, map[string]any{"repository": ref.repository, "number": ref.number})
	}
	request := map[string]any{"repository": repository.FullName, "forceWalk": walk}
	var answer struct {
		Touched []string `json:"touched"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/tree-check/check", request, &answer); err != nil {
		log.Printf("check the trees of %s: %v", repository.FullName, err)
		return nil
	}
	return answer.Touched
}

// addedSubIssue is an open sub-issue in no tree, with the actor and the time of its newest add as a sub-issue.
type addedSubIssue struct {
	Repository string    `json:"repository"`
	Number     int64     `json:"number"`
	Actor      string    `json:"actor"`
	CreatedAt  time.Time `json:"createdAt"`
	ByApp      bool      `json:"byApp"`
}

// addedSubIssues gives the open sub-issues of the issue parent of from, and of each bucket in it, that are in no tree
// and that have an add event. byApp tells if a Mobius App added the sub-issue.
func (e *Engine) addedSubIssues(ctx context.Context, repository github.Repository, workstream int64, from github.Repository, parent int64) ([]addedSubIssue, error) {
	request := map[string]any{"repository": repository.FullName, "workstream": workstream, "from": from.FullName, "parent": parent}
	var answer struct {
		SubIssues []addedSubIssue `json:"subIssues"`
	}
	err := e.bunCall(ctx, http.MethodPost, "/internal/tree-check/added-sub-issues", request, &answer)
	return answer.SubIssues, err
}
