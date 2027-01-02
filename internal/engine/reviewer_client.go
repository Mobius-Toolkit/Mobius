package engine

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log"
	"net/http"
	"sync"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

// reviewRun is a Reviewer session that the Bun server program runs. The run outlives the live agent of the session,
// because the end of the session removes that agent before reviewer reads its state.
type reviewRun struct {
	job *reviewJob
	mu  sync.Mutex
	// task is the task that the session reviews, as the Go host read it after the wait for the slot. It is the task
	// before that read until the Bun server program calls prepare.
	task store.Task
	// session is the row that RegisterReviewer got, or 0 when the Bun server program did not register a session.
	session int64
	// started tells that prepare added the comment of the review round of this run.
	started bool
	// agent is the live agent of the session, or nil.
	agent *Agent
}

type reviewerAnswer struct {
	Outcome string `json:"outcome"`
	Session int64  `json:"session"`
	Error   string `json:"error"`
}

// runReviewerSession runs the Reviewer session of the job in the Bun server program, and then acts on the open review
// threads. The end of ctx stops the session.
func (e *Engine) runReviewerSession(ctx context.Context, repository github.Repository, j *reviewJob, task store.Task) error {
	held := &reviewRun{job: j, task: task}
	e.reviewRuns.Store(task.ID, held)
	defer e.reviewRuns.Delete(task.ID)
	ended := context.WithoutCancel(ctx)
	done := make(chan struct{})
	defer close(done)
	go e.stopOnCancel(ctx, "/internal/reviewers/stop", task.ID, done)
	var answer reviewerAnswer
	err := e.bunCall(ended, http.MethodPost, "/internal/reviewers/run", map[string]any{
		"task": task.ID, "repository": task.Repository, "workstreamRepository": task.WorkstreamRepository,
		"workstream": task.Workstream, "issue": task.Issue, "pullRequest": j.pullRequest.GetNumber(),
		"parent": nullable(j.parent), "head": j.head, "defaultBranch": repository.DefaultBranch,
		"needs":    map[string]any{"prompt": deploymentNeedsPrompt, "waitPrompt": deploymentNeedsPrompt + " " + backgroundPrompt},
		"settings": e.bunSettings(ReviewerRole, "task"),
	}, &answer)
	if err != nil {
		return errors.Join(err, e.endLostReviewer(ended, held, task))
	}
	if answer.Session != 0 {
		e.tellCount()
	}
	held.mu.Lock()
	task, agent, started := held.task, held.agent, held.started
	held.mu.Unlock()
	abandon := func(reason string) {
		if !started {
			return
		}
		if err := e.abandonRound(ended, repository, task, reason); err != nil {
			log.Printf("update the review comment of %s#%d: %v", task.Repository, task.Issue, err)
		}
	}
	switch {
	case answer.Outcome == "left":
		return nil
	case ctx.Err() != nil || answer.Outcome == "stopped":
		abandon("The task stopped.")
		return nil
	case answer.Outcome == "moved":
		reason := "The Reviewer moved."
		if roles, err := e.mergedRoles(ctx); err == nil {
			reason = fmt.Sprintf("The Reviewer moved to %s.", roleBinding(&roles, ReviewerRole).Harness)
		}
		abandon(reason)
		return errMoved
	case answer.Outcome == "hung":
		abandon("The run failed: " + errHung.Error())
		return e.handOverHung(ended, OpenRequest{Role: ReviewerRole, Issue: sql.NullInt64{Int64: task.Issue, Valid: true}}, answer.Session, task, j.title)
	case answer.Outcome == "failed":
		abandon("The run failed: " + answer.Error)
		return errors.New(answer.Error)
	}
	ownerAction := ""
	if agent != nil {
		agent.mu.Lock()
		ownerAction = agent.ownerAction
		agent.mu.Unlock()
	}
	if err := e.endReview(ended, repository, j, answer.Session, ownerAction); err != nil {
		abandon("The run failed: " + err.Error())
		return errors.Join(err, e.failReviewer(ended, agent, err))
	}
	return e.endReviewer(ended, agent, answer.Session)
}

// endLostReviewer ends the session of a run that gave no answer, for example after a restart of the Bun server program.
// It fails the registered session, which removes the live agent and releases the count of the drain.
func (e *Engine) endLostReviewer(ctx context.Context, held *reviewRun, task store.Task) error {
	held.mu.Lock()
	session := held.session
	held.mu.Unlock()
	if session == 0 {
		return nil
	}
	a := e.liveAgent(session)
	if a == nil {
		return nil
	}
	return a.Fail(ctx, fmt.Errorf("the Reviewer of %s#%d lost its session", task.Repository, task.Issue))
}

// RegisterReviewer gives the Go roles the session row of the Reviewer of task that the Bun server program added, so that
// the routes of the session find it, and the tools of the Reviewer find the run.
func (e *Engine) RegisterReviewer(task, session, pullRequest int64, head string, spec OpenRequest, binding config.RoleBinding, level string) error {
	held, ok := e.reviewRuns.Load(task)
	if !ok {
		return refuse("The Reviewer of task %d does not run.", task)
	}
	run := held.(*reviewRun)
	spec.PullRequest = pullRequest
	a := &Agent{engine: e, id: session, spec: spec, dir: spec.Dir, binding: binding, level: level, bunRuns: true, roleState: roleState{head: head}}
	run.mu.Lock()
	run.session = session
	run.agent = a
	run.mu.Unlock()
	e.addLiveAgent(a)
	return nil
}

// PreparedReview is the answer of PrepareReviewer.
type PreparedReview struct {
	Gone   bool            `json:"gone"`
	Prompt string          `json:"prompt"`
	Images []preparedImage `json:"images"`
	Note   string          `json:"note"`
}

type preparedImage struct {
	MIMEType string `json:"mimeType"`
	Data     []byte `json:"data"`
}

// PrepareReviewer posts the comment of the review round of task and gives the prompt of its Reviewer. base is the base
// commit of the diff. It tells when the task ended.
func (e *Engine) PrepareReviewer(ctx context.Context, taskID int64, base string) (PreparedReview, error) {
	held, ok := e.reviewRuns.Load(taskID)
	if !ok {
		return PreparedReview{}, refuse("The Reviewer of task %d does not run.", taskID)
	}
	run := held.(*reviewRun)
	run.mu.Lock()
	task := run.task
	run.mu.Unlock()
	// A comment of a trusted user during the wait for the slot resets the counters of the task.
	task, err := e.queries.GetLiveTask(ctx, store.GetLiveTaskParams{Repository: task.Repository, Issue: task.Issue})
	if errors.Is(err, sql.ErrNoRows) {
		return PreparedReview{Gone: true}, nil
	}
	if err != nil {
		return PreparedReview{}, err
	}
	run.mu.Lock()
	run.task = task
	run.mu.Unlock()
	prompt, images, err := e.reviewPrompt(ctx, run.job, task, base, func() {
		run.mu.Lock()
		run.started = true
		run.mu.Unlock()
	})
	if err != nil {
		return PreparedReview{}, err
	}
	answer := PreparedReview{Prompt: prompt, Images: []preparedImage{}}
	for _, image := range images {
		answer.Images = append(answer.Images, preparedImage(image))
	}
	if len(images) > 0 {
		answer.Note = imagesNote(prompt, len(images))
	}
	return answer, nil
}

// ReviewerNeedsReported tells if the Reviewer of task made a valid report_deployment_needs call.
func (e *Engine) ReviewerNeedsReported(taskID int64) (bool, error) {
	held, ok := e.reviewRuns.Load(taskID)
	if !ok {
		return false, refuse("The Reviewer of task %d does not run.", taskID)
	}
	run := held.(*reviewRun)
	run.mu.Lock()
	a := run.agent
	run.mu.Unlock()
	if a == nil {
		return false, nil
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.reported, nil
}

// endReviewer ends the session of a Reviewer whose run gave the outcome done, after the Go host acted on the review
// threads.
func (e *Engine) endReviewer(ctx context.Context, a *Agent, session int64) error {
	if a == nil {
		return fmt.Errorf("the Reviewer session %d has no live agent", session)
	}
	return a.End(ctx, "done")
}

// failReviewer ends the session of a Reviewer with the error of the step after its run.
func (e *Engine) failReviewer(ctx context.Context, a *Agent, cause error) error {
	if a == nil {
		return nil
	}
	return a.Fail(ctx, cause)
}
