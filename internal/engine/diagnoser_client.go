package engine

import (
	"context"
	_ "embed"
	"net/http"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
)

//go:embed prompts/diagnoser.md
var diagnoserPrompt string

type reportFailureInput struct {
	Reason              string `json:"reason"`
	Test                string `json:"test"`
	Location            string `json:"location"`
	Lines               string `json:"lines"`
	CausedByPullRequest bool   `json:"caused_by_pull_request"`
	SameRecord          int64  `json:"same_record"`
}

type diagnoserSettings struct {
	SessionSettings
	Prompt string `json:"prompt"`
}

func (e *Engine) diagnoserSettings() diagnoserSettings {
	return diagnoserSettings{SessionSettings: e.bunSettings(DiagnoserRole, "question"), Prompt: diagnoserPrompt}
}

type diagnosisAnswer struct {
	Section string `json:"section"`
	Waits   bool   `json:"waits"`
}

// pullRequestDiagnosis gives the section of the items of a fix round with the diagnosis of the failed head of the pull
// request. It tells that the round waits while the Diagnoser of the head has not ended. The Bun server program adds the
// row of a head with no row and starts its Diagnoser. The section is empty when the Diagnoser reported no failure.
func (e *Engine) pullRequestDiagnosis(ctx context.Context, repository github.Repository, pullRequest int64, head string) (string, bool, error) {
	var answer diagnosisAnswer
	err := e.bunCall(ctx, http.MethodPost, "/internal/diagnosers/pull-request-diagnosis", map[string]any{
		"repository": repository.FullName, "defaultBranch": repository.DefaultBranch, "pullRequest": pullRequest, "head": head,
		"settings": e.diagnoserSettings(),
	}, &answer)
	return answer.Section, answer.Waits, err
}

// endedDiagnosis gives the section of the items of a fix round with the diagnosis of an ended Diagnoser of the head. It
// waits for no Diagnoser and starts none. The section is empty when the head has no ended row.
func (e *Engine) endedDiagnosis(ctx context.Context, repository github.Repository, pullRequest int64, head string) (string, error) {
	var answer diagnosisAnswer
	err := e.bunCall(ctx, http.MethodPost, "/internal/diagnosers/ended-diagnosis", map[string]any{
		"repository": repository.FullName, "defaultBranch": repository.DefaultBranch, "pullRequest": pullRequest, "head": head,
	}, &answer)
	return answer.Section, err
}

// startDiagnoser starts the Diagnoser worker of repository in the Bun server program, when none runs.
func (e *Engine) startDiagnoser(ctx context.Context, repository string) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/diagnosers/start", map[string]any{
		"repository": repository, "settings": e.diagnoserSettings(),
	}, nil)
}

// reportFailure asks the Bun server program to save one failure that the Diagnoser found in the place of its session.
func (e *Engine) reportFailure(ctx context.Context, c caller, _ github.Repository, input reportFailureInput) (string, error) {
	var answer skillToolAnswer
	if err := e.bunCall(ctx, http.MethodPost, "/internal/diagnosers/report-failure", map[string]any{"session": c.session, "failure": input}, &answer); err != nil {
		return "", err
	}
	return answer.result()
}
