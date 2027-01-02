package engine

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
)

// judgeRun is a Judge session that the Bun server program runs, with the verdicts of its last valid submit_verdicts
// call. The run outlives the live agent of the session, because the end of the session removes that agent before
// route reads the verdicts.
type judgeRun struct {
	job judgeJob
	mu  sync.Mutex
	// session is the row that RegisterJudge got, or 0 when the Bun server program did not register a session.
	session int64
	// verdicts are the verdicts of the last valid submit_verdicts call, or nil.
	verdicts []itemVerdicts
}

type judgeAnswer struct {
	Outcome string `json:"outcome"`
	Session int64  `json:"session"`
	Error   string `json:"error"`
}

// judgeQuiet tells if the quiet period of the newest item of the task ended, in the Bun server program. The period
// starts when newest changes. A zero newest makes the Bun server program forget the task.
func (e *Engine) judgeQuiet(ctx context.Context, task int64, newest time.Time) (bool, error) {
	request := map[string]any{"task": task, "newest": nil, "period": e.config.ReviewQuietPeriod.Milliseconds()}
	if !newest.IsZero() {
		request["newest"] = newest.UTC().Format(time.RFC3339Nano)
	}
	var answer struct {
		Ended bool `json:"ended"`
	}
	err := e.bunCall(ctx, http.MethodPost, "/internal/judges/quiet", request, &answer)
	return answer.Ended, err
}

// runJudgeSession runs the Judge session of the job in the Bun server program, and then routes the actions of the
// Judge. The drain counts the session from a tryTrack of the caller. The end of ctx stops the session.
func (e *Engine) runJudgeSession(ctx context.Context, j judgeJob) error {
	held := &judgeRun{job: j}
	e.judgeRuns.Store(j.task.ID, held)
	defer e.judgeRuns.Delete(j.task.ID)
	ended := context.WithoutCancel(ctx)
	done := make(chan struct{})
	defer close(done)
	go e.stopOnCancel(ctx, "/internal/judges/stop", j.task.ID, done)
	var answer judgeAnswer
	err := e.bunCall(ended, http.MethodPost, "/internal/judges/run", map[string]any{
		"task": j.task.ID, "repository": j.task.Repository, "workstreamRepository": j.task.WorkstreamRepository,
		"workstream": j.task.Workstream, "issue": j.task.Issue, "head": j.pullRequest.GetHead().GetSHA(), "from": j.from,
		"settings": e.bunSettings(JudgeRole, "task"),
	}, &answer)
	if err != nil {
		return errors.Join(err, e.endLostJudge(ended, held, j))
	}
	if answer.Session == 0 {
		e.untrack()
	}
	switch {
	case ctx.Err() != nil:
		return nil
	case answer.Outcome == "moved":
		return errMoved
	case answer.Outcome == "hung":
		return errors.Join(errHung, e.handOverHung(ended, judgeSpec(j), answer.Session, j.task, j.title))
	case answer.Outcome == "failed":
		return errors.New(answer.Error)
	}
	held.mu.Lock()
	verdicts := held.verdicts
	held.mu.Unlock()
	return e.route(ended, j, verdicts)
}

// endLostJudge ends the session of a run that gave no answer, for example after a restart of the Bun server program. It
// fails the registered session, which removes the live agent and releases the count of the drain. With no registered
// session, it releases the count of the caller.
func (e *Engine) endLostJudge(ctx context.Context, held *judgeRun, j judgeJob) error {
	held.mu.Lock()
	session := held.session
	held.mu.Unlock()
	if session == 0 {
		e.untrack()
		return nil
	}
	a := e.liveAgent(session)
	if a == nil {
		return nil
	}
	return a.Fail(ctx, fmt.Errorf("the Judge of %s#%d lost its session", j.task.Repository, j.task.Issue))
}

// stopOnCancel stops the session of the task with the Bun route path when ctx ends, until the run ends. The stop can reach
// the Bun server program before the run starts, so it repeats.
func (e *Engine) stopOnCancel(ctx context.Context, path string, task int64, done <-chan struct{}) {
	select {
	case <-done:
		return
	case <-ctx.Done():
	}
	ended := context.WithoutCancel(ctx)
	for {
		var answer struct {
			Stopped bool `json:"stopped"`
		}
		if err := e.bunCall(ended, http.MethodPost, path, map[string]any{"task": task}, &answer); err == nil && answer.Stopped {
			return
		}
		select {
		case <-done:
			return
		case <-time.After(bunRetryDelay):
		}
	}
}

func judgeSpec(j judgeJob) OpenRequest {
	return OpenRequest{Role: JudgeRole, Issue: sql.NullInt64{Int64: j.task.Issue, Valid: true}}
}

// RegisterJudge gives the Go roles the session row of the Judge of task that the Bun server program added, so that the
// routes of the session find it, and the tool submit_verdicts finds the run.
func (e *Engine) RegisterJudge(task, session int64, spec OpenRequest, binding config.RoleBinding, level string) error {
	held, ok := e.judgeRuns.Load(task)
	if !ok {
		return refuse("The Judge of task %d does not run.", task)
	}
	run := held.(*judgeRun)
	run.mu.Lock()
	run.session = session
	run.mu.Unlock()
	e.addLiveAgent(&Agent{engine: e, id: session, spec: spec, dir: spec.Dir, binding: binding, level: level, bunRuns: true, roleState: roleState{judge: run}})
	return nil
}

// PrepareJudge sets the step of the check run, adds the reactions of the comments of the items of the Judge of task, and
// gives its prompt.
func (e *Engine) PrepareJudge(ctx context.Context, task int64) (string, error) {
	held, ok := e.judgeRuns.Load(task)
	if !ok {
		return "", refuse("The Judge of task %d does not run.", task)
	}
	j := held.(*judgeRun).job
	repository, err := e.repository(j.task.Repository)
	if err != nil {
		return "", err
	}
	if slices.Contains([]string{"reviewed", "checks", "approval"}, j.from) {
		if err := setJudgeStep(ctx, repository, j.pullRequest.GetHead().GetSHA()); err != nil {
			return "", err
		}
	}
	sections, _, err := e.repositorySections(ctx, repository, JudgeRole)
	if err != nil {
		return "", err
	}
	brief, err := e.workstreamBrief(ctx, j.task)
	if err != nil {
		return "", err
	}
	project, err := e.workstreamProject(ctx, j.task)
	if err != nil {
		return "", err
	}
	var items strings.Builder
	for _, item := range j.items {
		items.WriteString(item.text)
	}
	for _, item := range j.items {
		for _, id := range item.comments {
			launched(ctx, repository, item.thread != "", id)
		}
	}
	return fmt.Sprintf("%s\n%s# Brief\n\n%s\n\n%s# Issue\n\n#%d %s\n\n%s\n\n# Items\n%s", judgePrompt, sections, brief, project, j.task.Issue, j.title, j.body, items.String()), nil
}
