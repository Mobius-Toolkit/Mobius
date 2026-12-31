package engine

import (
	"context"
	"database/sql"
	_ "embed"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"slices"
	"unicode/utf8"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/runner"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

//go:embed prompts/researcher.md
var researcherPrompt string

// commentLimit is the number of characters that GitHub accepts in a comment.
const commentLimit = 65_535

type researcherInput struct {
	ID int64 `json:"id"`
}

type researcherCaller struct {
	Role                 string `json:"role"`
	Organization         string `json:"organization"`
	WorkstreamRepository string `json:"workstreamRepository"`
	Workstream           int64  `json:"workstream"`
	Issue                *int64 `json:"issue"`
	Parent               int64  `json:"parent"`
}

type researcherWait struct {
	Prompt   string `json:"prompt"`
	Interval int64  `json:"interval"`
	Timeout  int64  `json:"timeout"`
	Note     string `json:"note"`
}

// researcherSettings are the limits and the texts that the Bun server program takes from Go. The times are in
// milliseconds.
type researcherSettings struct {
	DataDir       string         `json:"dataDir"`
	AgentsAddr    string         `json:"agentsAddr"`
	ToolsTimeout  int64          `json:"toolsTimeout"`
	StartTimeout  int64          `json:"startTimeout"`
	MaxRestarts   int            `json:"maxRestarts"`
	Limits        map[string]any `json:"limits"`
	Texts         map[string]any `json:"texts"`
	DetailsPrefix string         `json:"detailsPrefix"`
	Wait          researcherWait `json:"wait"`
}

func (e *Engine) researcherSettings() researcherSettings {
	return researcherSettings{
		DataDir:      e.config.DataDir,
		AgentsAddr:   e.agents.Addr,
		ToolsTimeout: toolsTimeout.Milliseconds(),
		StartTimeout: runner.StartTimeout.Milliseconds(),
		MaxRestarts:  e.config.MaxWorkerRestarts,
		Limits: map[string]any{
			"hangTimeout": hangTimeout.Milliseconds(), "backgroundTimeout": backgroundTimeout.Milliseconds(),
			"absorbTimeout": absorbTimeout.Milliseconds(), "startTimeout": runner.StartTimeout.Milliseconds(),
			"maxRetries": maxRetries,
		},
		Texts: map[string]any{
			"retry": retryText(ResearcherRole), "hangFor": hangTimeout.String(), "backgroundFor": backgroundTimeout.String(),
			"absorbFor": absorbTimeout.String(),
		},
		DetailsPrefix: detailsPrompt("question", ""),
		Wait: researcherWait{
			Prompt: backgroundPrompt, Interval: backgroundCheckInterval.Milliseconds(),
			Timeout: backgroundTimeout.Milliseconds(), Note: backgroundTimeoutNote(),
		},
	}
}

// startResearcher starts a Researcher with the question of the Lead, of the Coordinator chat or of the Triager c. The
// report goes to the chat of c as a Researcher message, or to the issue of the Triager as a comment. A stop of the Lead
// stops its Researchers with no report. It gives the id of the Researcher.
func (e *Engine) startResearcher(ctx context.Context, c caller, repository github.Repository, input questionInput) (string, error) {
	if empty(input.Question) {
		return "", refuse("question must not be empty.")
	}
	arguments := repositoryQuestionInput{repositoryInput{repository.FullName}, input}
	if err := e.refuseInDrain(ctx, c, "start_researcher", "Researcher", arguments); err != nil {
		return "", err
	}
	if c.agent.spec.Role == TriagerRole && slices.Contains(c.agent.questions, input.Question) {
		return "", refuse("You already started a Researcher with this question in this session. Do not call start_researcher again for it.")
	}
	var started struct {
		Refused bool  `json:"refused"`
		ID      int64 `json:"id"`
	}
	err := e.bunCall(ctx, http.MethodPost, "/internal/researchers/start", map[string]any{
		"caller": researcherCaller{
			Role: c.role, Organization: c.organization, WorkstreamRepository: c.repository, Workstream: c.workstream,
			Issue: nullable(c.agent.spec.Issue), Parent: c.session,
		},
		"repository": repository.FullName, "question": input.Question, "settings": e.researcherSettings(),
	}, &started)
	if err != nil {
		return "", err
	}
	if started.Refused {
		return "", refuse("Mobius restarts for an upgrade.")
	}
	c.agent.questions = append(c.agent.questions, input.Question)
	return fmt.Sprintf("Started the Researcher %d. The report arrives later.", started.ID), nil
}

// startRepositoryResearcher is startResearcher for a chat that names the repository of the code.
func (e *Engine) startRepositoryResearcher(ctx context.Context, c caller, repository github.Repository, input repositoryQuestionInput) (string, error) {
	return e.startResearcher(ctx, c, repository, input.questionInput)
}

// ownedLocked gives the session id of open that runs for the Workstream of c, or nil. The caller holds detailsMu.
func ownedLocked(c caller, open map[int64]*Agent, id int64) *Agent {
	a, ok := open[id]
	if !ok || a.spec.WorkstreamRepository != c.repository || a.spec.Workstream != c.workstream {
		return nil
	}
	return a
}

// stopResearcher stops the Researcher of the input with no report. The Lead chat gets a message that tells the stop.
func (e *Engine) stopResearcher(ctx context.Context, c caller, _ github.Repository, input researcherInput) (string, error) {
	var stopped struct {
		Found bool `json:"found"`
	}
	err := e.bunCall(ctx, http.MethodPost, "/internal/researchers/stop", map[string]any{
		"workstreamRepository": c.repository, "workstream": c.workstream, "id": input.ID,
	}, &stopped)
	if err != nil {
		return "", err
	}
	if !stopped.Found {
		return "", refuse("No Researcher %d of this Workstream runs now.", input.ID)
	}
	text := fmt.Sprintf("The Researcher %d stopped. No report arrives.", input.ID)
	if err := e.postChat(ctx, leadChat(c.repository, c.workstream), researcherAuthor, "", text, nil, nil, nil, false, 0); err != nil {
		return "", err
	}
	return fmt.Sprintf("Stopped the Researcher %d.", input.ID), nil
}

// stopResearchers stops each Researcher of the Workstream with no report.
func (e *Engine) stopResearchers(ctx context.Context, repository string, workstream int64) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/researchers/stop-workstream", map[string]any{
		"workstreamRepository": repository, "workstream": workstream,
	}, nil)
}

// messageResearcher gives the text as new details to the open Researcher id of the Workstream of c. It tells if the
// Researcher was open.
func (e *Engine) messageResearcher(ctx context.Context, c caller, id int64, text string) (bool, error) {
	var answer struct {
		Found bool `json:"found"`
	}
	err := e.bunCall(ctx, http.MethodPost, "/internal/researchers/message", map[string]any{
		"workstreamRepository": c.repository, "workstream": c.workstream, "id": id, "text": text,
	}, &answer)
	return answer.Found, err
}

// RegisterResearcher gives the Go roles the session row of a Researcher that the Bun server program added, so that the
// routes of the session find it. The end of the session removes it again.
func (e *Engine) RegisterResearcher(session int64, spec OpenRequest, binding config.RoleBinding, level string) {
	e.addLiveAgent(&Agent{engine: e, id: session, spec: spec, dir: spec.Dir, binding: binding, level: level, bunRuns: true})
}

// PrepareResearcher adds the worktree dir of the repository at its default branch, and gives the prompt of the
// Researcher session with its question, and the images of the attachments.
func (e *Engine) PrepareResearcher(ctx context.Context, session int64, repositoryName, dir, question string) (string, []Image, error) {
	a := e.liveAgent(session)
	if a == nil {
		return "", nil, refuse("The session %d is not open.", session)
	}
	repository, err := e.repository(repositoryName)
	if err != nil {
		return "", nil, err
	}
	if err := e.addCopy(ctx, repository, dir); err != nil {
		return "", nil, err
	}
	files := assetFiles{}
	briefSection := ""
	if a.spec.Workstream != 0 {
		row, err := e.brief(ctx, a.spec.WorkstreamRepository, a.spec.Workstream)
		if err != nil {
			return "", nil, err
		}
		if err := e.downloadBriefText(ctx, a.spec.WorkstreamRepository, a.spec.Workstream, row.Body, files); err != nil {
			return "", nil, err
		}
		briefSection = "# Brief\n\n" + row.Body + "\n\n"
	}
	if err := e.findLeadAssets(a.spec.WorkstreamRepository, question, files); err != nil {
		return "", nil, err
	}
	sections, _, err := e.repositorySections(ctx, repository, ResearcherRole)
	if err != nil {
		return "", nil, err
	}
	prompt, attachments := files.mark(fmt.Sprintf("%s\n%s%s# Question\n\n%s", researcherPrompt, sections, briefSection, question))
	images, err := assetImages(attachments)
	return prompt, images, err
}

// RemoveResearcherCopy removes the worktree dir of the repository, when it exists.
func (e *Engine) RemoveResearcherCopy(ctx context.Context, repository, dir string) error {
	if beforeRemoveResearchCopy != nil {
		beforeRemoveResearchCopy()
	}
	return e.removeCopy(ctx, repository, dir)
}

// ResearcherReport is the report of the Researcher id on its question, for the chat or the Triager of its caller.
type ResearcherReport struct {
	Role                 string `json:"role"`
	Organization         string `json:"organization"`
	WorkstreamRepository string `json:"workstreamRepository"`
	Workstream           int64  `json:"workstream"`
	Issue                *int64 `json:"issue"`
	Repository           string `json:"repository"`
	ID                   int64  `json:"id"`
	Question             string `json:"question"`
	Report               string `json:"report"`
}

// DeliverResearcherReport gives the report to its caller.
func (e *Engine) DeliverResearcherReport(ctx context.Context, report ResearcherReport) error {
	repository, err := e.repository(report.Repository)
	if err != nil {
		return err
	}
	var issue sql.NullInt64
	if report.Issue != nil {
		issue = sql.NullInt64{Int64: *report.Issue, Valid: true}
	}
	c := caller{
		role: report.Role, organization: report.Organization, repository: report.WorkstreamRepository, workstream: report.Workstream,
		agent: &Agent{spec: OpenRequest{Issue: issue}},
	}
	return e.deliverReport(ctx, c, repository, report.ID, report.Question, report.Report)
}

// deliverReport gives the report of the Researcher id on the question to the chat of c as a Researcher message. For
// the Triager c, it is a comment on the issue of the Triager, and it starts the next turn of the Triager, because a
// comment of the Mobius App starts no turn. The comment keeps the end of a report that is too long for GitHub. When the
// triage has ended, the report goes nowhere. When a read of the issue fails, the report goes out, because runTriager
// reads the issue again. The comment is an outgoing change. While it is pending, the turn stays held until the poll
// sends the comment.
func (e *Engine) deliverReport(ctx context.Context, c caller, repository github.Repository, id int64, question, report string) error {
	header := fmt.Sprintf("Report of the Researcher %d on \"%s\":\n\n", id, question)
	text := header + report
	if c.role == TriagerRole {
		text = header + tail(report, commentLimit-markerReserve-utf8.RuneCountInString(header))
		return e.commentToTriager(ctx, repository, c.agent.spec.Issue.Int64, text)
	}
	return e.postChat(ctx, ChatKey{c.organization, c.repository, c.workstream}, researcherAuthor, "", text, nil, nil, nil, false, 0)
}

// commentToTriager adds the text as a comment on the issue number of the Triager, as an outgoing change, and starts
// the next turn of the Triager. When the triage has ended, the text goes nowhere. While the change is pending, the turn
// stays held until the poll sends it.
func (e *Engine) commentToTriager(ctx context.Context, repository github.Repository, number int64, text string) error {
	if !e.triagingOrUnknown(ctx, repository, number) {
		return nil
	}
	id, err := e.addOutgoingChange(ctx, e.queries, repository.FullName, number, 0, commentField, text)
	if err != nil {
		return err
	}
	if err := e.sendNow(ctx, repository, id); err != nil {
		return err
	}
	change, err := e.queries.GetOutgoingChange(ctx, id)
	if err != nil {
		return err
	}
	if change.Status == "pending" {
		return e.queries.AddTriagerTurn(ctx, store.AddTriagerTurnParams{Repository: repository.FullName, Issue: number})
	}
	return e.restartTriager(ctx, repository, number)
}

// triagingOrUnknown tells if the issue number is in the triage, or if a failed read does not show it.
func (e *Engine) triagingOrUnknown(ctx context.Context, repository github.Repository, number int64) bool {
	issue, err := repository.Issue(ctx, number)
	if err != nil {
		return true
	}
	triaging, err := e.triaging(ctx, repository, issue)
	return err != nil || triaging
}

// addCopy adds the worktree dir of repository, detached at the default branch.
func (e *Engine) addCopy(ctx context.Context, repository github.Repository, dir string) error {
	if err := e.fetchRepository(ctx, repository); err != nil {
		return err
	}
	if err := e.gitMu.LockContext(ctx); err != nil {
		return err
	}
	defer e.gitMu.Unlock()
	return runner.AddDetachedWorktree(ctx, e.config.DataDir, repository.FullName, dir, "origin/"+repository.DefaultBranch)
}

// removeCopy removes the worktree dir of repository, when it exists.
func (e *Engine) removeCopy(ctx context.Context, repository, dir string) error {
	if err := e.gitMu.LockContext(ctx); err != nil {
		return err
	}
	defer e.gitMu.Unlock()
	if _, err := os.Stat(dir); errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	return runner.RemoveWorktree(ctx, e.config.DataDir, repository, dir)
}

// beforeRemoveResearchCopy is a hook of the tests. RemoveResearcherCopy calls it before removeCopy.
var beforeRemoveResearchCopy func()
