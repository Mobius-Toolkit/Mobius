package engine

import (
	"context"
	"log"
	"net/http"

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
