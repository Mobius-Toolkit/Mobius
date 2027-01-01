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

// appAddedIssues gives the issues of tree that a Mobius App added to the Workstream. An issue with a Workstream row is
// not in the answer.
func (e *Engine) appAddedIssues(ctx context.Context, repository github.Repository, workstream int64, tree copiedTree) (map[issueRef]bool, error) {
	issues := []map[string]any{}
	for _, copied := range tree.issues {
		issues = append(issues, map[string]any{
			"repository":       copied.repository,
			"number":           copied.issue.GetNumber(),
			"author":           copied.issue.GetUser().GetLogin(),
			"parentRepository": copied.parent.repository,
			"parentNumber":     copied.parent.number,
			"bucket":           copied.bucket,
		})
	}
	request := map[string]any{"repository": repository.FullName, "workstream": workstream, "issues": issues}
	var answer struct {
		Added []struct {
			Repository string `json:"repository"`
			Number     int64  `json:"number"`
		} `json:"added"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/tree-check/app-added", request, &answer); err != nil {
		return nil, err
	}
	appAdded := map[issueRef]bool{}
	for _, added := range answer.Added {
		appAdded[lowerRef(added.Repository, added.Number)] = true
	}
	return appAdded, nil
}
