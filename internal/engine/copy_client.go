package engine

import (
	"context"
	"log"
	"net/http"
	"slices"

	gh "github.com/google/go-github/v93/github"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
)

// isCopied tells if the copy of the repository is complete. A failed read gives false, so the next poll copies the
// repository again.
func (e *Engine) isCopied(ctx context.Context, repository string) bool {
	var answer struct {
		Copied bool `json:"copied"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/copy/is-copied", map[string]any{"repository": repository}, &answer); err != nil {
		log.Printf("read the copy mark of %s: %v", repository, err)
		return false
	}
	return answer.Copied
}

// breakCopy tells that the copy of repository needs a repair after a failed update. The next poll calls syncCopy, also
// after a restart.
func (e *Engine) breakCopy(ctx context.Context, repository string) {
	if err := e.bunCall(ctx, http.MethodPost, "/internal/copy/break", map[string]any{"repository": repository}, nil); err != nil {
		log.Printf("record the failed update of the copy of %s: %v", repository, err)
	}
}

// forgetCopies removes the copy and the issues cursor of each repository that is not in repositories.
func (e *Engine) forgetCopies(ctx context.Context, repositories []github.Repository) error {
	names := make([]string, len(repositories))
	for i, repository := range repositories {
		names[i] = repository.FullName
	}
	return e.bunCall(ctx, http.MethodPost, "/internal/copy/forget", map[string]any{"repositories": names}, nil)
}

// updateCopiedIssue applies the change of the author or labels of one issue of repository to its row in issues, and
// tells if the copy changed.
func (e *Engine) updateCopiedIssue(ctx context.Context, issue *gh.Issue, repository string, changes copyCounts) (bool, error) {
	labels := labelNames(issue)
	slices.Sort(labels)
	request := map[string]any{
		"repository":   repository,
		"number":       issue.GetNumber(),
		"author":       issue.GetUser().GetLogin(),
		"labels":       labels,
		"labelChanges": changes.labels,
	}
	var answer struct {
		Changed bool `json:"changed"`
	}
	err := e.bunCall(ctx, http.MethodPost, "/internal/copy/update-issue", request, &answer)
	return answer.Changed, err
}

// copiedWorkstreamOf gives the Workstream of the issue number of repositoryURL in the copy of repository.
func (e *Engine) copiedWorkstreamOf(ctx context.Context, repository string, number int64, repositoryURL string) (int64, bool, error) {
	request := map[string]any{"repository": repository, "number": number, "repositoryUrl": repositoryURL}
	var answer struct {
		Workstream int64 `json:"workstream"`
		Known      bool  `json:"known"`
	}
	err := e.bunCall(ctx, http.MethodPost, "/internal/copy/workstream-of", request, &answer)
	return answer.Workstream, answer.Known, err
}
