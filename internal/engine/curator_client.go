package engine

import (
	"context"
	"net/http"
	"strings"

	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

// retryPrefix is the first line of each retry prompt.
var retryPrefix, _, _ = strings.Cut(retryPrompt, "\n")

type curatorBunSections struct {
	Maintenance string `json:"maintenance"`
	Requests    string `json:"requests"`
	Skills      string `json:"skills"`
	Versions    string `json:"versions"`
	Problems    string `json:"problems"`
	Leads       string `json:"leads"`
}

// curatorSections asks the Bun server program for the prompt sections of the Curator a that it builds.
func (e *Engine) curatorSections(ctx context.Context, a *Agent, maintenance issueAt, requests []store.ListCuratorRequestsRow) (curatorBunSections, error) {
	skills, ok := e.github.SkillRepository(a.spec.Organization)
	texts := make([]string, len(requests))
	for i, request := range requests {
		texts[i] = request.Text
	}
	var answer curatorBunSections
	err := e.bunCall(ctx, http.MethodPost, "/internal/curator/prompt", map[string]any{
		"session":         a.id,
		"organization":    a.spec.Organization,
		"repository":      a.spec.Repository,
		"skillRepository": ok && skills.FullName == a.spec.Repository,
		"skillsPrompt":    curatorSkillsPrompt,
		"retryPrefix":     retryPrefix,
		"maintenance":     map[string]any{"repository": maintenance.repository.FullName, "number": maintenance.number},
		"requests":        texts,
	}, &answer)
	return answer, err
}
