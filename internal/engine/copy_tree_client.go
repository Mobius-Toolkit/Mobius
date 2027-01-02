package engine

import (
	"context"
	"net/http"
	"time"

	gh "github.com/google/go-github/v93/github"
)

// syncTrees asks the Bun server program to copy the trees of the open Workstreams of the repository, and publishes the
// change when it changed the copy. mode is first, refresh or rebuild, and hasTree and broken are the checks that
// syncCopy made before.
func (e *Engine) syncTrees(ctx context.Context, repository, mode string, hasTree, broken bool) error {
	request := map[string]any{"repository": repository, "mode": mode, "hasTree": hasTree, "broken": broken}
	var answer struct {
		Changed bool `json:"changed"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/copy-tree/sync", request, &answer); err != nil {
		return err
	}
	if answer.Changed {
		e.publish(Change{Workstreams: true})
	}
	return nil
}

// copiedWorkstreamIssue is the part of a Workstream issue that the Bun server program writes into its row.
type copiedWorkstreamIssue struct {
	Number    int64    `json:"number"`
	Title     string   `json:"title"`
	Body      string   `json:"body"`
	CreatedAt string   `json:"createdAt"`
	Labels    []string `json:"labels"`
}

func copiedWorkstreamIssueOf(issue *gh.Issue) copiedWorkstreamIssue {
	return copiedWorkstreamIssue{
		Number:    int64(issue.GetNumber()),
		Title:     issue.GetTitle(),
		Body:      issue.GetBody(),
		CreatedAt: issue.GetCreatedAt().UTC().Format(time.RFC3339Nano),
		Labels:    labelNames(issue),
	}
}

// copySubtreeIntoWorkstream asks the Bun server program to copy the subtree rooted at the issue root into the
// Workstream. Existing rows of other issues stay unchanged.
func (e *Engine) copySubtreeIntoWorkstream(ctx context.Context, workstream issueRef, rootRepo string, rootNum int64) error {
	request := map[string]any{"workstreamRepository": workstream.repository, "workstream": workstream.number, "rootRepository": rootRepo, "root": rootNum}
	return e.bunCall(ctx, http.MethodPost, "/internal/copy-tree/copy-subtree", request, nil)
}

// removeClosedWorkstreamTree takes the tree of the closed Workstream number of repository out of issues. closeWorkstream
// reads the tree, so it runs first, and a retry of a failed closeWorkstream still finds the tree.
func (e *Engine) removeClosedWorkstreamTree(ctx context.Context, repository string, number int64) error {
	request := map[string]any{"repository": repository, "number": number}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/copy-tree/remove-closed-tree", request, nil); err != nil {
		return err
	}
	e.publish(Change{Workstreams: true})
	return nil
}
