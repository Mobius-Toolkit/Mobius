package engine

import (
	"context"
	"database/sql"
	"log"
	"net/http"

	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

type checkEvent struct {
	WorkstreamRepository string   `json:"workstreamRepository"`
	Workstream           int64    `json:"workstream"`
	Repository           string   `json:"repository"`
	Issue                int64    `json:"issue"`
	Name                 string   `json:"name"`
	Link                 ChatLink `json:"link"`
}

type checkRequest struct {
	Session       int64      `json:"session"`
	Kind          string     `json:"kind"`
	Dir           string     `json:"dir"`
	Attempt       *int64     `json:"attempt"`
	Group         stepGroup  `json:"group"`
	CIFix         bool       `json:"ciFix"`
	TimeoutMillis int64      `json:"timeoutMillis"`
	MaxChecks     int        `json:"maxChecks"`
	DataDir       string     `json:"dataDir"`
	AgentsAddr    string     `json:"agentsAddr"`
	Event         checkEvent `json:"event"`
}

type checkAnswer struct {
	Passed   bool   `json:"passed"`
	TimedOut bool   `json:"timedOut"`
	Output   string `json:"output"`
}

// AddLeadEvent adds a Lead event of the kind to the Workstream, for the Bun server program. An issue of 0 means no issue,
// and an empty at means now.
func (e *Engine) AddLeadEvent(ctx context.Context, workstreamRepository string, workstream int64, repository string, issue int64, kind, text, at string, links ...ChatLink) error {
	if at == "" {
		at = now()
	}
	_, err := e.addLeadEventAt(ctx, workstreamRepository, workstream, repository, sql.NullInt64{Int64: issue, Valid: issue != 0}, kind, text, at, commentRef{}, links...)
	return err
}

// AddLeadEventWithID adds a Lead event like AddLeadEvent and gives its id. An event that exists gives its id, also when
// the delivery to the chat failed: the failure goes to the log.
func (e *Engine) AddLeadEventWithID(ctx context.Context, workstreamRepository string, workstream int64, repository string, issue int64, kind, text, at string, links ...ChatLink) (int64, error) {
	if at == "" {
		at = now()
	}
	id, err := e.addLeadEventAt(ctx, workstreamRepository, workstream, repository, sql.NullInt64{Int64: issue, Valid: issue != 0}, kind, text, at, commentRef{}, links...)
	if id == 0 {
		return 0, err
	}
	if err != nil {
		log.Printf("give the event %d of %s#%d to the Lead: %v", id, workstreamRepository, workstream, err)
	}
	return id, nil
}

// runScript asks the Bun server program to run the script of kind ("check" or "init") of the worktree of a. For a check,
// the Bun server program also waits for a check slot and for a low load.
func (a *Agent) runScript(ctx context.Context, kind string, j *job, attempt sql.NullInt64) (checkAnswer, error) {
	e := a.engine
	ciFix := false
	if kind == "check" {
		var err error
		ciFix, err = e.queries.IsCIFixIssue(ctx, store.IsCIFixIssueParams{Repository: j.task.Repository, Issue: j.task.Issue})
		if err != nil {
			return checkAnswer{}, err
		}
	}
	name, link := taskEventName(j.task, j.title)
	request := checkRequest{
		Session:       a.id,
		Kind:          kind,
		Dir:           a.dir,
		Attempt:       nullable(attempt),
		Group:         a.stepGroup(),
		CIFix:         ciFix,
		TimeoutMillis: e.config.CheckTimeout.Milliseconds(),
		MaxChecks:     e.config.MaxChecks,
		DataDir:       e.config.DataDir,
		AgentsAddr:    e.agents.Addr,
		Event: checkEvent{
			WorkstreamRepository: j.task.WorkstreamRepository,
			Workstream:           j.task.Workstream,
			Repository:           j.task.Repository,
			Issue:                j.task.Issue,
			Name:                 name,
			Link:                 link,
		},
	}
	var answer checkAnswer
	err := e.bunCall(ctx, http.MethodPost, "/internal/check", request, &answer)
	return answer, err
}
