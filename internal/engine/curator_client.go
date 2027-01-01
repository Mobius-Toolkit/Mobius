package engine

import (
	"context"
	"net/http"
	"os"
	"strings"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/runner"
)

// retryPrefix is the first line of each retry prompt.
var retryPrefix, _, _ = strings.Cut(retryPrompt, "\n")

// CuratorSettings are the limits and the texts that the Bun server program takes from Go for a Curator.
type CuratorSettings struct {
	SessionSettings
	Prompt       string `json:"prompt"`
	SkillsPrompt string `json:"skillsPrompt"`
	RetryPrefix  string `json:"retryPrefix"`
}

// startCurator starts a Curator for repository in the Bun server program. While a Curator of repository runs, it makes one
// more Curator wait for the end of the running Curator.
func (e *Engine) startCurator(ctx context.Context, repository string) error {
	var started struct {
		Refused bool `json:"refused"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/curators/start", map[string]any{"repository": repository}, &started); err != nil {
		return err
	}
	if started.Refused {
		return refuse("Mobius stops, so no Curator starts now.")
	}
	return nil
}

// startCuratorAfterEnds asks the Bun server program to start a Curator for repository when enough sessions of the
// repository ended, and the Curator of the skill repository when enough sessions of the organization ended.
func (e *Engine) startCuratorAfterEnds(ctx context.Context, repository string) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/curators/start-after-ends", map[string]any{"repository": repository}, nil)
}

// startCuratorForRequests asks the Bun server program to start a Curator for repository when requests of the Owner wait in
// curator_requests.
func (e *Engine) startCuratorForRequests(ctx context.Context, repository string) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/curators/start-waiting", map[string]any{"repository": repository}, nil)
}

// tellCurator saves the request of the Owner and gives it to a Curator of the repository of the input in the Bun server
// program. While a Curator of the repository runs, the request waits for the next Curator. The result goes to the
// Coordinator chat.
func (e *Engine) tellCurator(ctx context.Context, c caller, _ github.Repository, input tellCuratorInput) (string, error) {
	if err := e.checkTellCurator(c, input); err != nil {
		return "", err
	}
	var started struct {
		Refused bool `json:"refused"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/curators/tell", input, &started); err != nil {
		return "", err
	}
	if started.Refused {
		return "", refuse("Mobius stops, so no Curator starts now.")
	}
	return "Sent the request to the Curator. The result arrives later.", nil
}

type curatorToolResult struct {
	Text    string `json:"text"`
	Refused string `json:"refused"`
}

func (e *Engine) curatorTool(ctx context.Context, path string, request any) (string, error) {
	var result curatorToolResult
	if err := e.bunCall(ctx, http.MethodPost, path, request, &result); err != nil {
		return "", err
	}
	if result.Refused != "" {
		return "", refuse("%s", result.Refused)
	}
	return result.Text, nil
}

// editMemory replaces the one occurrence of input.Old in input.File of the repository of c with input.New in the Bun
// server program. An empty input.Old adds input.New at the end of the file. It saves input.Reason in the version.
func (e *Engine) editMemory(ctx context.Context, c caller, _ github.Repository, input editMemoryInput) (string, error) {
	return e.curatorTool(ctx, "/internal/curators/edit-memory", map[string]any{
		"session":    c.session,
		"repository": c.repository,
		"file":       input.File,
		"old":        input.Old,
		"new":        input.New,
		"reason":     input.Reason,
	})
}

func (e *Engine) reportGap(ctx context.Context, c caller, _ github.Repository, input reportGapInput) (string, error) {
	return e.curatorTool(ctx, "/internal/curators/report-gap", map[string]any{
		"session":    c.session,
		"repository": c.repository,
		"text":       input.Text,
	})
}

// createMaintenanceIssue creates an issue with mobius:triage below the maintenance Workstream of the Curator c in the Bun
// server program.
func (e *Engine) createMaintenanceIssue(ctx context.Context, c caller, repository github.Repository, input maintenanceIssueInput) (string, error) {
	return e.curatorTool(ctx, "/internal/curators/create-issue", map[string]any{
		"session":               c.session,
		"repository":            repository.FullName,
		"maintenanceRepository": c.maintenance.repository.FullName,
		"maintenanceNumber":     c.maintenance.number,
		"title":                 input.Title,
		"body":                  input.Body,
		"blockedBy":             append([]int64{}, input.BlockedBy...),
	})
}

// PrepareCuratorIssue gives the Bun server program the create handler request of an issue of a Curator below the
// maintenance Workstream. It resolves the blockers and writes the mark of the Curator.
func (e *Engine) PrepareCuratorIssue(ctx context.Context, repositoryName, maintenanceRepository string, maintenanceNumber int64, title, body string, blockedBy []int64) (any, error) {
	repository, err := e.repository(repositoryName)
	if err != nil {
		return nil, err
	}
	blockers := make([]issueAt, len(blockedBy))
	for i, number := range blockedBy {
		blockers[i] = issueAt{repository, number}
	}
	resolved, err := e.resolveBlockers(ctx, blockers)
	if err != nil {
		return nil, err
	}
	mark, err := e.mark(ctx, caller{role: CuratorRole}, repositoryName)
	if err != nil {
		return nil, err
	}
	return e.addToCreateOf(repository, issueRef{maintenanceRepository, maintenanceNumber}, title, body, mark, nil, resolved, nil, nil, true, false, nil), nil
}

// SendCuratorIssue sends the create change of the issue of a Curator to GitHub.
func (e *Engine) SendCuratorIssue(ctx context.Context, repositoryName string, issue, change int64) error {
	repository, err := e.repository(repositoryName)
	if err != nil {
		return err
	}
	return e.sendIssueCreateNow(ctx, repository, issue, change)
}

// RegisterCurator gives the Go roles the session row of a Curator that the Bun server program added, so that the routes
// of the session find it. It adds the scratch directory of the session, and gives the worktree directory and the settings
// of the session. The end of the session removes the session again.
func (e *Engine) RegisterCurator(session int64, spec OpenRequest, binding config.RoleBinding, level string) (string, CuratorSettings, error) {
	scratch := curatorScratch(e.config.DataDir, session)
	if err := os.MkdirAll(scratch, 0o750); err != nil {
		return "", CuratorSettings{}, err
	}
	dir := runner.CuratorDir(e.config.DataDir, spec.Repository, session)
	e.addLiveAgent(&Agent{engine: e, id: session, spec: spec, dir: dir, scratch: scratch, binding: binding, level: level, bunRuns: true})
	settings := CuratorSettings{
		SessionSettings: e.bunSettings(CuratorRole, "question"),
		Prompt:          curatorPrompt,
		SkillsPrompt:    curatorSkillsPrompt,
		RetryPrefix:     retryPrefix,
	}
	return dir, settings, nil
}

// CuratorPrepared are the prompt sections of a Curator that the Go roles build.
type CuratorPrepared struct {
	Sections    string `json:"sections"`
	Roles       string `json:"roles"`
	Maintenance struct {
		Repository string `json:"repository"`
		Number     int64  `json:"number"`
	} `json:"maintenance"`
}

// PrepareCurator adds the worktree of the Curator session at the default branch of the repository, writes the role files
// to the scratch directory of the session, and gives the sections of the repository, the section of the role files and the
// maintenance Workstream of the organization.
func (e *Engine) PrepareCurator(ctx context.Context, session int64, repositoryName string) (CuratorPrepared, error) {
	var prepared CuratorPrepared
	a := e.liveAgent(session)
	if a == nil {
		return prepared, refuse("The session %d is not open.", session)
	}
	repository, err := e.repository(repositoryName)
	if err != nil {
		return prepared, err
	}
	if err := e.addCopy(ctx, repository, a.dir); err != nil {
		return prepared, err
	}
	if prepared.Sections, _, err = e.repositorySections(ctx, repository, CuratorRole); err != nil {
		return prepared, err
	}
	if prepared.Roles, err = e.curatorRolesSection(a); err != nil {
		return prepared, err
	}
	inputs, err := e.toolInputsOf(ctx, a)
	if err != nil {
		return prepared, err
	}
	prepared.Maintenance.Repository = inputs.maintenance.repository.FullName
	prepared.Maintenance.Number = inputs.maintenance.number
	return prepared, nil
}

// DeliverCuratorResult gives the text to the Coordinator chat of the organization as a Curator message.
func (e *Engine) DeliverCuratorResult(ctx context.Context, organization, text string) error {
	return e.postChat(ctx, ChatKey{Organization: organization}, curatorAuthor, "", text, nil, nil, nil, false, 0)
}
