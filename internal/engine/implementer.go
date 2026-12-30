package engine

import (
	"context"
	"database/sql"
	_ "embed"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	gh "github.com/google/go-github/v93/github"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/runner"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

//go:embed prompts/implementer.md
var implementerPrompt string

const (
	// checkRunName is the name of the check run of Mobius on the head of a pull request.
	checkRunName = "Mobius"
	// conflictRoundWorker is the Worker of a task in a conflict round, in the tasks table.
	conflictRoundWorker = "conflict_round"
	// checkRoundWorker is the Worker of a task in a fix round for a failed check run, in the tasks table.
	checkRoundWorker = "check_round"
	// logTail is the number of characters of the end of the output of a check or init script in a maintenance issue.
	logTail = 60_000
	// checkOutputLines is the number of lines of the end of the output of a failed check or init script in a prompt, a
	// stop notice, a Lead event and a check run summary.
	checkOutputLines = 30
	// diskFull is in the output of a check that failed on a full disk.
	diskFull = "No space left on device"
)

// job is the work of an Implementer: a new ticket, a fix round or a conflict round.
type job struct {
	task  store.Task
	title string
	// branch is the branch of the task, or "" before the first worktree of the task.
	branch string
	// pullRequest is the pull request that the job works on, or nil for a new ticket. A start after a cannot_do in a
	// fix round or a conflict round works on the pull request of that round.
	pullRequest   *gh.PullRequest
	conflictRound bool
	// reviewItems tells that the job is a fix round with open review items.
	reviewItems bool
	// ownerAction is the prompt section of the action of the Owner that started the round, or "".
	ownerAction string
	// replied tells that the round posted a reply in a review thread or a conversation comment.
	replied bool
	// repliedThreads are the first comments of the review threads that the round replied to.
	repliedThreads []int64
	// oldHead is the head of the pull request before the first try to push, or "" before that try.
	oldHead string
	prompt  string
	// first is the first prompt of the attempt. It is the short prompt when the attempt continues the kept session.
	first string
	// assets are the files of the attachments in the texts of the job. attachments are the paths of the files that
	// prompt names with a mark, and firstAttachments are those of first, in the order of the marks.
	assets           assetFiles
	attachments      []string
	firstAttachments []string
	// cont tells that the round can continue the kept session of the task.
	cont bool
	// reused tells that the attempt continues the kept session, so it does not open a Harness.
	reused bool
	// items is the text of the open items of a fix round, or "".
	items string
	// brief, project, issueBody, comments and report are the texts that the session got, for the short prompt of a later
	// round. project is the section "# Project", or "".
	brief     string
	project   string
	issueBody string
	comments  string
	report    string
	// parent is the session of the agent that started the work, or the newest session of the issue when Mobius started it.
	parent sql.NullInt64
	// replies and details are the held replies and the new details of a session that moved. The next session of the job
	// takes them.
	replies []heldReply
	details []string
}

// markReplied records a reply to target. The caller holds the lock of the agent of the job.
func (j *job) markReplied(target replyTarget) {
	j.replied = true
	if target.review {
		j.repliedThreads = append(j.repliedThreads, target.id)
	}
}

// outcome is the end of an Implementer session with no error. It is the end reason of the session.
type outcome string

const (
	done          outcome = "done"
	cannotDo      outcome = "cannot_do"
	checkFailed   outcome = "check_failed"
	notMerged     outcome = "not_merged"
	pushRejected  outcome = "push_rejected"
	noCommits     outcome = "no_commits"
	noChange      outcome = "no_change"
	mergeConflict outcome = "merge_conflict"
)

// checkFailure holds the absolute file path of the full output of a failed check and its last lines.
type checkFailure struct {
	path string
	tail string
}

// result is the outcome of an Implementer session with its text: the reason of cannot_do, the end of the output of
// the failed check, the error of the rejected push, or the error of the merge with conflicts.
type result struct {
	outcome outcome
	text    string
	path    string
	pushed  pushed
}

// pushed is the head that a done Implementer pushed, with its pull request.
type pushed struct {
	pullRequest *gh.PullRequest
	head        string
}

// round is a fix round on the pull request of the task with the open items.
type round struct {
	task        store.Task
	title       string
	pullRequest *gh.PullRequest
	// counts tells that the round counts toward max_fix_rounds. A round with no fix action does not count.
	counts bool
	// items is the prompt text of the open items with their actions.
	items string
	// parent is the session of the agent whose result started the round.
	parent sql.NullInt64
	// failedCheck tells that the round is for a failed check run. Only such a round goes before a new task in the queue.
	failedCheck bool
	cause       roundCause
	// ownerAction is the prompt section of the action of the Owner that started the round. It is empty for another round.
	ownerAction string
}

// roundCause tells what started a fix round. The title of the Mobius check run shows it.
type roundCause string

const (
	reviewCause   roundCause = "review"
	leadCause     roundCause = "Lead"
	ciCause       roundCause = "CI"
	judgeCause    roundCause = "Judge"
	conflictCause roundCause = "conflict"
)

// startImplementer starts an Implementer for the dispatched task of the issue number in the Workstream. The Implementer
// gets the Brief, the issue and the instructions.
func (e *Engine) startImplementer(ctx context.Context, repository github.Repository, workstreamRepository string, workstream, number int64, instructions string, parent sql.NullInt64) (string, error) {
	task, err := e.workstreamTask(ctx, repository, workstreamRepository, workstream, number)
	if err != nil {
		return "", err
	}
	defer e.holdWorker(task.ID)()
	brief, err := e.workstreamBrief(ctx, task)
	if err != nil {
		return "", err
	}
	project, err := e.workstreamProject(ctx, task)
	if err != nil {
		return "", err
	}
	sections, _, err := e.repositorySections(ctx, repository, ImplementerRole)
	if err != nil {
		return "", err
	}
	issue, err := e.existingIssue(ctx, repository, number)
	if err != nil {
		return "", err
	}
	files := assetFiles{}
	if err := e.downloadBriefAssets(ctx, task, files); err != nil {
		return "", err
	}
	text, err := e.readIssue(ctx, repository, number, files)
	if err != nil {
		return "", err
	}
	var pullRequest *gh.PullRequest
	if task.PullRequest.Valid {
		if pullRequest, err = repository.PullRequest(ctx, task.PullRequest.Int64); err != nil {
			return "", err
		}
	}
	queued, err := e.queueTask(ctx, store.QueueTaskParams{QueuedAt: sql.NullString{String: now(), Valid: true}, ID: task.ID, FromState: "dispatched"})
	if err != nil {
		return "", err
	}
	if queued == 0 {
		if task.State == "stopped" {
			return "", refuse("The task of #%d is stopped. Wait for a Start of the Owner. Call mark_ready only when the Owner asks for it.", number)
		}
		return "", refuse("The task of #%d is %s, not dispatched.", number, task.State)
	}
	if err := e.closeQuestionItems(ctx, repository.FullName, number); err != nil {
		log.Printf("close the question of %s#%d: %v", repository.FullName, number, err)
	}
	prompt, attachments := files.mark(fmt.Sprintf("%s\n%s# Brief\n\n%s\n\n%s# Issue\n\n%s\n# Lead instructions\n\n%s", implementerPrompt, sections, brief, project, text, instructions))
	j := job{
		task:        task,
		title:       issue.GetTitle(),
		branch:      task.Branch.String,
		pullRequest: pullRequest,
		prompt:      prompt,
		assets:      files,
		attachments: attachments,
		brief:       brief,
		project:     project,
		issueBody:   issue.GetBody(),
		parent:      parent,
	}
	if err := e.setWorker(ctx, task.ID, ImplementerRole, j.prompt); err != nil {
		return "", err
	}
	e.runImplementer(j)
	return fmt.Sprintf("Started an Implementer for #%d.", number), nil
}

func (e *Engine) startImplementerTool(ctx context.Context, c caller, repository github.Repository, input implementerInput) (string, error) {
	if input.N < 1 {
		return "", refuse("n must be 1 or more.")
	}
	if empty(input.Instructions) {
		return "", refuse("instructions must not be empty.")
	}
	if err := e.startOffRefused(ctx); err != nil {
		return "", err
	}
	if err := e.repairsOffRefused(ctx, repository.FullName, input.N); err != nil {
		return "", err
	}
	if err := e.ciStopRefusal(ctx, repository, input.N); err != nil {
		return "", err
	}
	return e.startImplementer(ctx, repository, c.repository, c.workstream, input.N, input.Instructions, sql.NullInt64{Int64: c.session, Valid: true})
}

func (e *Engine) startFixRound(ctx context.Context, c caller, repository github.Repository, input findingsInput) (string, error) {
	if input.N < 1 {
		return "", refuse("n must be 1 or more.")
	}
	if empty(input.Findings) {
		return "", refuse("findings must not be empty.")
	}
	if err := e.startOffRefused(ctx); err != nil {
		return "", err
	}
	task, err := e.workstreamTask(ctx, repository, c.repository, c.workstream, input.N)
	if err != nil {
		return "", err
	}
	if task.State == "queued" || task.State == "working" || task.State == "reviewed" {
		stored, err := e.queries.KeepLeadFindings(ctx, store.KeepLeadFindingsParams{Findings: input.Findings + "\n", ID: task.ID})
		if err != nil {
			return "", err
		}
		if stored == 0 {
			return "", refuse("The task of #%d is not queued, working or reviewed any more.", input.N)
		}
		return fmt.Sprintf("Kept the findings on #%d. The next fix round gets them.", input.N), nil
	}
	defer e.holdWorker(task.ID)()
	if !task.PullRequest.Valid || !task.Branch.Valid {
		return "", refuse("The task of #%d has no pull request.", input.N)
	}
	pullRequest, err := repository.PullRequest(ctx, task.PullRequest.Int64)
	if err != nil {
		return "", err
	}
	issue, err := e.existingIssue(ctx, repository, input.N)
	if err != nil {
		return "", err
	}
	if task.State != "checks" && task.State != "approval" && task.State != "ready_for_review" {
		return "", refuse("The task of #%d is %s, not queued, working, reviewed, checks, approval or ready_for_review.", input.N, task.State)
	}
	r := round{task: task, title: issue.GetTitle(), pullRequest: pullRequest, counts: true, items: "\nFindings of the Lead:\n" + input.Findings + "\n", parent: sql.NullInt64{Int64: c.session, Valid: true}, cause: leadCause}
	moved, err := e.startRound(ctx, repository, r)
	if err != nil {
		return "", err
	}
	if !moved {
		return "", refuse("The task of #%d is not %s any more.", input.N, task.State)
	}
	return fmt.Sprintf("Sent the findings to a fix round of #%d. At max_fix_rounds, Mobius stops the task instead.", input.N), nil
}

// startRound moves the task of the round from r.task.State to working and starts the round. It tells if the task moved.
// The task goes back to its state when the round fails to start.
func (e *Engine) startRound(ctx context.Context, repository github.Repository, r round) (bool, error) {
	moved, err := e.setTaskState(ctx, store.SetTaskStateParams{State: "working", ID: r.task.ID, FromState: r.task.State})
	if err != nil || moved == 0 {
		return false, err
	}
	if err := e.fixRound(ctx, repository, r); err != nil {
		_, stateErr := e.setTaskState(ctx, store.SetTaskStateParams{State: r.task.State, ID: r.task.ID, FromState: "working"})
		return false, errors.Join(err, stateErr)
	}
	return true, e.dismissReadyForReview(ctx, r.task, r.task.State)
}

// startKeptRound starts a fix round with the findings that the Lead kept on the task of the round, when it has some. The
// task is in r.task.State now. The Lead keeps findings only in queued, working and reviewed, so Mobius reads them after the task
// left that state. It tells if a round started. The poll calls it again for a task in checks, approval or
// ready_for_review with kept findings, so a failed start gets a retry.
func (e *Engine) startKeptRound(ctx context.Context, repository github.Repository, r round) (bool, error) {
	kept, err := e.queries.GetLeadFindings(ctx, r.task.ID)
	if err != nil || kept == "" {
		return false, err
	}
	if r.parent, err = e.newestSession(ctx, r.task); err != nil {
		return false, err
	}
	r.cause = leadCause
	return e.startRound(ctx, repository, r)
}

// approvePullRequest moves the task from approval to ready_for_review, sets the Mobius check of the head to success,
// makes a draft pull request ready for review, and adds the Inbox item for the Owner. Before the check, it posts the report of the Lead as a comment on the pull request. With a merge level, it
// then approves the pull request for the Owner (autoApprove), and a failure of that does not fail the approval. It also adds
// a todo for each new deployment need of the task. Before the check of the new head passes, it ends an approval of Mobius
// from an earlier head, so the poll cannot merge the new head while a todo blocks.
func (e *Engine) approvePullRequest(ctx context.Context, c caller, repository github.Repository, input approveInput) (string, error) {
	if input.N < 1 {
		return "", refuse("n must be 1 or more.")
	}
	if empty(input.Report) {
		return "", refuse("report must not be empty.")
	}
	task, err := e.workstreamTask(ctx, repository, c.repository, c.workstream, input.N)
	if err != nil {
		return "", err
	}
	if !task.PullRequest.Valid {
		return "", refuse("The task of #%d has no pull request.", input.N)
	}
	if task.State == "checks" {
		return "", refuse("The task of #%d still waits for CI, so it is not ready for approval.", input.N)
	}
	if task.State != "approval" {
		return "", refuse("The task of #%d is %s, not approval.", input.N, task.State)
	}
	pullRequest, err := repository.PullRequest(ctx, task.PullRequest.Int64)
	if err != nil {
		return "", err
	}
	checkRun, err := openCheckRun(ctx, repository, pullRequest.GetHead().GetSHA())
	if err != nil {
		return "", err
	}
	if checkRun == 0 {
		e.markPushed(repository, task.PullRequest.Int64)
		if _, err := e.setTaskState(ctx, store.SetTaskStateParams{State: "checks", ID: task.ID, FromState: "approval"}); err != nil {
			return "", err
		}
		return "", refuse("The head of the pull request of #%d changed after the CI passed. The task waits for the CI of the new head.", input.N)
	}
	mark, err := e.mark(ctx, c, repository.FullName)
	if err != nil {
		return "", err
	}
	issue, err := e.existingIssue(ctx, repository, input.N)
	if err != nil {
		return "", err
	}
	level, err := e.workstreamLevel(ctx, task.WorkstreamRepository, task.Workstream)
	if err != nil {
		return "", err
	}
	result, err := e.finishApproval(ctx, repository, task, issue, pullRequest, level, checkRun, runner.WithMark(input.Report, mark), mark, input.Report, false)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("Approved pull request #%d of #%d. %s", pullRequest.GetNumber(), task.Issue, result), nil
}

// finishApproval does the steps of an approval after its reads: it moves the task from approval to ready_for_review,
// approves the pull request with comment, adds a todo for each new deployment need, and with a merge level starts the
// merge. comment is the text to post on the pull request. mark is the role mark of the Lead for the question text, or
// "" when Mobius writes the comment. leadReport is stored as the report of the approval, or "" keeps the stored report.
// again tells that Mobius approves the head again for the Lead. It gives the result text for the Lead. It holds approvalMu
// from the state change to the end of the merge start, also on the path that sets the state back after an error of
// approve. Thus a poll never reads the task between these steps.
func (e *Engine) finishApproval(ctx context.Context, repository github.Repository, task store.Task, issue *gh.Issue, pullRequest *gh.PullRequest, level string, checkRun int64, comment, mark, leadReport string, again bool) (string, error) {
	e.approvalMu.Lock()
	defer e.approvalMu.Unlock()
	moved, err := e.setTaskState(ctx, store.SetTaskStateParams{State: "ready_for_review", ID: task.ID, FromState: "approval"})
	if err != nil {
		return "", err
	}
	if moved == 0 {
		return "", refuse("The task of #%d is not approval any more.", task.Issue)
	}
	if task.AutoMerge == 1 && awaitsMerge(task) {
		err := e.queries.SetTaskRefusedReview(ctx, store.SetTaskRefusedReviewParams{RefusedReview: task.ApprovedReview, ID: task.ID})
		if err != nil {
			return "", err
		}
		task.RefusedReview = task.ApprovedReview
	}
	if err := e.approve(ctx, repository, task, issue, pullRequest, checkRun, comment, mark, leadReport, again); err != nil {
		_, stateErr := e.setTaskState(ctx, store.SetTaskStateParams{State: "approval", ID: task.ID, FromState: "ready_for_review"})
		return "", errors.Join(err, stateErr)
	}
	text := ""
	todos, err := e.addDeploymentTodos(ctx, repository, task, int64(pullRequest.GetNumber()))
	if len(todos) > 0 {
		text = fmt.Sprintf("The Owner got the deployment todos: %s. ", strings.Join(todos, ", "))
	}
	if writeErr := e.writeTodos(ctx, repository, task.ID, int64(pullRequest.GetNumber())); writeErr != nil {
		text += fmt.Sprintf("Mobius did not write the deployment todos in the description of the pull request: %v. ", writeErr)
	}
	if err != nil {
		return text + fmt.Sprintf("The Owner got it for review. Mobius did not add all deployment todos: %v", err), nil
	}
	if !mergesPullRequests(level) {
		draft, err := e.blockedByTodos(ctx, task)
		if err != nil {
			return text + fmt.Sprintf("The Owner got it for review. Mobius did not read the todos: %v", err), nil
		}
		if draft {
			return text + "The Owner got it for review. The pull request stays a draft until the Owner closes the open todos.", nil
		}
		return text + "The Owner got it for review.", nil
	}
	blocked, err := e.autoApprove(ctx, repository, task, pullRequest)
	if err != nil {
		return text + fmt.Sprintf("The Owner got it for review. Mobius did not start the merge: %v", err), nil
	}
	switch blocked {
	case openTodosReason:
		return text + "Mobius merges it after the Owner closes the open todos.", nil
	case mergePausedReason:
		return text + "Mobius merges it after the Owner turns the Merge switch on.", nil
	case mergeRetryReason:
		return text + "GitHub gave a server error for the approval of the Owner. Mobius tries the approval again, then it merges.", nil
	}
	return text + "Mobius merges it after its checks pass.", nil
}

// openCheckRun returns the id of the Mobius check run of the head that is not complete, or 0 when it has none. A head
// that passed the CI check of Mobius has one.
func openCheckRun(ctx context.Context, repository github.Repository, head string) (int64, error) {
	runs, err := repository.CheckRuns(ctx, head)
	if err != nil {
		return 0, err
	}
	for _, run := range runs {
		if run.GetName() == checkRunName && run.GetStatus() != "completed" {
			return run.GetID(), nil
		}
	}
	return 0, nil
}

// setCheckRun sets the Mobius check run of the head. It changes the check run that is not complete, or adds one when
// the head has none. A head has a maximum of one Mobius check run that is not complete.
func setCheckRun(ctx context.Context, repository github.Repository, head, status, conclusion, title, summary string) error {
	checkRun, err := openCheckRun(ctx, repository, head)
	if err != nil {
		return err
	}
	if checkRun == 0 {
		return repository.CreateCheckRun(ctx, checkRunName, head, status, conclusion, title, summary)
	}
	return repository.UpdateCheckRun(ctx, checkRun, checkRunName, status, conclusion, title, summary)
}

// setStep sets the title and the summary of the Mobius check run of the head. The check run stays in progress.
func setStep(ctx context.Context, repository github.Repository, head, title, summary string) error {
	return setCheckRun(ctx, repository, head, "in_progress", "", title, summary)
}

// setReviewStep sets the step of the Reviewer on the head. afterConflict tells that a conflict round pushed the head.
func (e *Engine) setReviewStep(ctx context.Context, repository github.Repository, head string, task store.Task, afterConflict bool) error {
	return setStep(ctx, repository, head, "Review"+e.roundText(task, afterConflict), "The Reviewer reviews the head commit.")
}

// setFixRoundStep sets the step of a fix round on the open Mobius check run of the head. It does nothing when the head
// has none, because a complete check run stays complete. A round with count 0 does not count toward max_fix_rounds.
func (e *Engine) setFixRoundStep(ctx context.Context, repository github.Repository, head string, cause roundCause, count int64) error {
	title := "Fix round, " + string(cause)
	if count > 0 {
		title = fmt.Sprintf("Fix round %d of %d, %s", count, e.config.MaxFixRounds, cause)
	}
	checkRun, err := openCheckRun(ctx, repository, head)
	if err != nil || checkRun == 0 {
		return err
	}
	return repository.UpdateCheckRun(ctx, checkRun, checkRunName, "in_progress", "", title, "The Implementer works on a fix round. Cause: "+string(cause)+".")
}

func setCIWaitStep(ctx context.Context, repository github.Repository, head string) error {
	return setStep(ctx, repository, head, "Wait for the CI", "Mobius waits for the CI of the head commit.")
}

func setApprovalWaitStep(ctx context.Context, repository github.Repository, head string) error {
	return setStep(ctx, repository, head, "Wait for the Lead approval", "The CI passed. Mobius waits for the Lead to approve the pull request.")
}

func setJudgeStep(ctx context.Context, repository github.Repository, head string) error {
	return setStep(ctx, repository, head, "Judge", "The Judge decides what to do with the new comments.")
}

// replaceCheckRun completes the Mobius check run of the old head that is not complete, because a new head replaced the
// old head.
func replaceCheckRun(ctx context.Context, repository github.Repository, head string) error {
	checkRun, err := openCheckRun(ctx, repository, head)
	if err != nil || checkRun == 0 {
		return err
	}
	return repository.UpdateCheckRun(ctx, checkRun, checkRunName, "completed", "neutral", "Replaced by a new head", "A new head of the pull request replaced this commit.")
}

// approvalAgainComment gives the comment of the approval again. Mobius writes it, so it has no role mark. reportHead
// is the head whose approval has report. The comment keeps the end of a report that is too long for GitHub.
func approvalAgainComment(branch, head, approved, reportHead, report string) string {
	header := fmt.Sprintf("Mobius approved the head %.8s again. Only clean merges of %s came after the head %.8s, and the changed lines of the pull request are the same. The report of the approval of %.8s:\n\n", head, branch, approved, reportHead)
	return header + tail(report, commentLimit-utf8.RuneCountInString(header))
}

// approve adds comment as an outgoing change on the pull request, sets the Mobius check of the head to success, stores leadReport in the
// task, makes a draft pull request ready for review, or a ready pull request a draft while a deployment need blocks
// (blockedByTodos), and adds the Inbox item for the Owner. While a todo blocks, the item is not merging, even when the task has an approval, and it gets
// the reason openTodosReason. It stores the approved head last, so a retry after a failed write still sees the earlier approval.
// It completes the check after each GitHub write that can be refused, so a refused write leaves the check open and a
// task in approval stays there instead of calling onChecks again at each poll.
// mark is the role mark of the Lead for the question text, or "" when Mobius writes the comment. A leadReport of ""
// keeps the stored report of the approval. again tells that Mobius approves the head again. When mark is "", the
// stored head of the comment stays, so a retry for the same head does not add the comment a second time.
func (e *Engine) approve(ctx context.Context, repository github.Repository, task store.Task, issue *gh.Issue, pullRequest *gh.PullRequest, checkRun int64, comment, mark, leadReport string, again bool) error {
	head := pullRequest.GetHead().GetSHA()
	if mark != "" {
		asked, err := e.hasOpenQuestion(ctx, repository.FullName, task.Issue)
		if err != nil {
			return err
		}
		if asked {
			if err := e.closeQuestion(ctx, repository, issue, task, runner.WithMark(fmt.Sprintf("The Lead approved PR #%d, so the question is closed.", pullRequest.GetNumber()), mark), ""); err != nil {
				return err
			}
		}
	}
	summary := "The Lead approved the pull request."
	switch {
	case again:
		summary = "Mobius approved the head again: only clean merges of the default branch came after the approved head."
	case mark == "":
		summary = "Mobius approved the pull request: the Reviewer found no open finding on this head, and each check of the head passed."
	}
	newComment := mark != "" || task.ApprovedAgainHead.String != head
	var change int64
	if newComment {
		var err error
		if change, err = e.addApprovalComment(ctx, repository, task, head, int64(pullRequest.GetNumber()), comment, mark == ""); err != nil {
			return err
		}
	}
	if leadReport != "" {
		if err := e.queries.SetTaskApprovedReport(ctx, store.SetTaskApprovedReportParams{
			ApprovedReport:     sql.NullString{String: leadReport, Valid: true},
			ApprovedReportHead: sql.NullString{String: head, Valid: true},
			ID:                 task.ID,
		}); err != nil {
			return err
		}
	}
	blocked, err := e.blockedByTodos(ctx, task)
	if err != nil {
		return err
	}
	if blocked {
		if err := makeDraft(ctx, repository, pullRequest); err != nil {
			return err
		}
	} else if pullRequest.GetDraft() {
		if err := repository.MarkReadyForReview(ctx, pullRequest.GetNodeID()); err != nil {
			return err
		}
	}
	if err := repository.UpdateCheckRun(ctx, checkRun, checkRunName, "completed", "success", "Approved", summary); err != nil {
		return err
	}
	title := issue.GetTitle()
	var merging int64
	if awaitsMerge(task) && !blocked {
		merging = 1
	}
	if err := e.addInboxItem(ctx, store.AddInboxItemParams{
		Kind:                 readyForReviewKind,
		Organization:         repository.Owner(),
		Repository:           task.Repository,
		WorkstreamRepository: task.WorkstreamRepository,
		Workstream:           task.Workstream,
		Issue:                task.Issue,
		Title:                title,
		Reason:               fmt.Sprintf("PR #%d is ready to merge", pullRequest.GetNumber()),
		Text:                 fmt.Sprintf("Pull request #%d of #%d \"%s\" is ready for review.", pullRequest.GetNumber(), task.Issue, title),
		Link:                 issueLink(task.Repository, task.Issue),
		PullRequest:          int64(pullRequest.GetNumber()),
		Merging:              merging,
	}); err != nil {
		return err
	}
	if newComment {
		if err := e.sendNow(ctx, repository, change); err != nil {
			return err
		}
	}
	if err := e.linkSentApproval(ctx, task); err != nil {
		return err
	}
	if blocked && awaitsMerge(task) {
		if err := e.refuseMergeItem(ctx, task, openTodosReason); err != nil {
			return err
		}
	}
	return e.queries.SetTaskApprovedHead(ctx, store.SetTaskApprovedHeadParams{ApprovedHead: sql.NullString{String: head, Valid: true}, ID: task.ID})
}

// addApprovalComment adds the approval comment on the pull request as an outgoing change, and gives its id. In the same
// transaction, the task stores the id as its newest approval change, and the send stores the URL of the comment there.
// approve sends the change after it added the Inbox item, and linkSentApproval gives the item the URL of a comment that
// a poll sent earlier. When Mobius writes the comment (byMobius), the task also stores head as the head of the comment,
// so a retry of approve for the same head adds no second change.
func (e *Engine) addApprovalComment(ctx context.Context, repository github.Repository, task store.Task, head string, pullRequest int64, comment string, byMobius bool) (int64, error) {
	var id int64
	err := e.inTx(ctx, func(q *store.Queries) error {
		var err error
		if id, err = e.addOutgoingChange(ctx, q, repository.FullName, pullRequest, 0, approvalCommentField, comment); err != nil {
			return err
		}
		if err := q.SetTaskApprovalChange(ctx, store.SetTaskApprovalChangeParams{ApprovedAgainChange: sql.NullInt64{Int64: id, Valid: true}, ID: task.ID}); err != nil {
			return err
		}
		if !byMobius {
			return nil
		}
		return q.SetTaskApprovedAgainHead(ctx, store.SetTaskApprovedAgainHeadParams{ApprovedAgainHead: sql.NullString{String: head, Valid: true}, ID: task.ID})
	})
	return id, err
}

// linkSentApproval gives the newest ready_for_review Inbox item of the task the URL of the approval comment of the task,
// when the comment is on GitHub. A poll can send the comment before approve adds the item, and then the send finds no
// item of this approval.
func (e *Engine) linkSentApproval(ctx context.Context, task store.Task) error {
	current, err := e.queries.GetTask(ctx, task.ID)
	if err != nil || !current.ApprovedAgainComment.Valid {
		return err
	}
	item, err := linkReport(ctx, e.queries, current, current.ApprovedAgainComment.String, time.Time{})
	if err == nil && item != nil {
		e.publish(Change{Inbox: item})
	}
	return err
}

// cannotDo ends the turn of the Implementer with the reason for the Lead.
func (e *Engine) cannotDo(ctx context.Context, c caller, repository github.Repository, input reasonInput) (string, error) {
	if empty(input.Reason) {
		return "", refuse("reason must not be empty.")
	}
	task, err := e.workstreamTask(ctx, repository, c.agent.spec.WorkstreamRepository, c.workstream, c.agent.spec.Issue.Int64)
	if err != nil {
		return "", err
	}
	unpushed, err := runner.HasUnpushedWork(ctx, e.config.DataDir, c.agent.dir, task.Branch.String, repository.DefaultBranch)
	if err != nil {
		return "", err
	}
	if unpushed {
		return "", refuse("Your worktree has work that Mobius did not push. Commit your work and end the turn normally. Mobius then runs the check and pushes the work. Do not call `cannot_do` to wait for a command or for the check.")
	}
	if err := c.agent.setCannotDo(ctx, input.Reason); err != nil {
		return "", err
	}
	return "Mobius ends this turn.", c.agent.cancel(ctx)
}

// holdReply posts the reply of the Implementer of a fix round at once when the worktree has nothing to push. Else it
// keeps the reply until the push of the commits.
func (e *Engine) holdReply(ctx context.Context, c caller, repository github.Repository, input threadInput) (string, error) {
	if empty(input.Text) {
		return "", refuse("text must not be empty.")
	}
	text, err := e.withMark(ctx, c, repository.FullName, input.Text)
	if err != nil {
		return "", err
	}
	pullRequest := c.agent.spec.PullRequest
	if pullRequest == 0 {
		return "", refuse("Only an Implementer of a fix round can reply in a thread.")
	}
	target, found, err := findTarget(ctx, repository, pullRequest, input.Thread)
	if err != nil {
		return "", err
	}
	if !found {
		return "", refuse("%d is not a review thread or a comment of pull request #%d.", input.Thread, pullRequest)
	}
	task, err := e.workstreamTask(ctx, repository, c.agent.spec.WorkstreamRepository, c.workstream, c.agent.spec.Issue.Int64)
	if err != nil {
		return "", err
	}
	unpushed, err := runner.HasUnpushedWork(ctx, e.config.DataDir, c.agent.dir, task.Branch.String, repository.DefaultBranch)
	if err != nil {
		return "", err
	}
	if !unpushed {
		id, err := e.sendReply(ctx, repository, pullRequest, target, text)
		if err != nil {
			return "", err
		}
		c.agent.setReplied(target)
		return e.sentOrLater(ctx, id, "Mobius posted the reply.", "Mobius posts the reply later. Do not reply again.")
	}
	c.agent.mu.Lock()
	c.agent.replies = append(c.agent.replies, heldReply{target: target, text: text})
	c.agent.mu.Unlock()
	return "Mobius posts the reply after it pushes your commits.", nil
}

// fixRound starts a fix round of the Implementer on the pull request of the working task. The pull request is a draft
// during the round. The round gets the findings that the Lead kept on the task, and it counts then. At max_fix_rounds, a
// round that counts hands the task to a human instead, and the kept findings stay. The count comes after the GitHub
// reads, so a failed start does not use a round. A task that is not working, for example after a decline, gets no round.
// The steps after the queue step run in the Worker, so an error there starts the Implementer of the round again. The
// Worker drops the kept findings after it stores the prompt that has them.
func (e *Engine) fixRound(ctx context.Context, repository github.Repository, r round) error {
	if err := makeDraft(ctx, repository, r.pullRequest); err != nil {
		return err
	}
	kept, err := e.queries.GetLeadFindings(ctx, r.task.ID)
	if err != nil {
		return err
	}
	if kept != "" {
		r.items += "\nFindings of the Lead:\n" + kept
	}
	brief, err := e.workstreamBrief(ctx, r.task)
	if err != nil {
		return err
	}
	project, err := e.workstreamProject(ctx, r.task)
	if err != nil {
		return err
	}
	sections, _, err := e.repositorySections(ctx, repository, ImplementerRole)
	if err != nil {
		return err
	}
	issue, err := e.existingIssue(ctx, repository, r.task.Issue)
	if err != nil {
		return err
	}
	files := assetFiles{}
	if err := e.downloadBriefAssets(ctx, r.task, files); err != nil {
		return err
	}
	if err := e.downloadAssets(ctx, repository, issueItem(r.task.Issue), issue.GetBody(), files); err != nil {
		return err
	}
	comments, err := e.readPullRequestComments(ctx, repository, int64(r.pullRequest.GetNumber()), files)
	if err != nil {
		return err
	}
	count := int64(0)
	if r.counts || kept != "" {
		added, err := e.queries.AddFixRound(ctx, store.AddFixRoundParams{ID: r.task.ID, Max: int64(e.config.MaxFixRounds)})
		if err != nil {
			return err
		}
		if added == 0 {
			return e.stopAtLimit(ctx, r, "fix")
		}
		current, err := e.queries.GetLiveTask(ctx, store.GetLiveTaskParams{Repository: r.task.Repository, Issue: r.task.Issue})
		if err != nil {
			return err
		}
		count = current.FixRounds
	}
	queued, err := e.queueTask(ctx, store.QueueTaskParams{QueuedAt: sql.NullString{String: now(), Valid: true}, ID: r.task.ID, FromState: "working"})
	if err != nil || queued == 0 {
		return err
	}
	openReviewItems := !r.failedCheck &&
		(r.cause == reviewCause || r.cause == leadCause || r.cause == judgeCause) &&
		r.items != "" && r.items != finishTheIssue
	prompt, attachments := files.mark(fmt.Sprintf("%s\n%s# Brief\n\n%s\n\n%s# Issue\n\n#%d %s\n\n%s\n\n%s\n%s%s# Open items\n%s",
		implementerPrompt, sections, brief, project, r.task.Issue, issue.GetTitle(), issue.GetBody(), comments, reportPrompt(r.task.Report), r.ownerAction, r.items))
	j := job{
		task:        r.task,
		title:       r.title,
		branch:      r.task.Branch.String,
		pullRequest: r.pullRequest,
		prompt:      prompt,
		assets:      files,
		attachments: attachments,
		cont:        true,
		items:       r.items,
		brief:       brief,
		project:     project,
		issueBody:   issue.GetBody(),
		comments:    comments,
		report:      r.task.Report,
		parent:      r.parent,
		reviewItems: openReviewItems,
		ownerAction: r.ownerAction,
	}
	worker := ImplementerRole
	if r.failedCheck {
		worker = checkRoundWorker
	}
	e.runPreparedWorker(j.task, &j.title, "Implementer", false, func(ctx context.Context) (bool, error) {
		if err := e.setWorker(ctx, r.task.ID, worker, j.prompt); err != nil {
			return false, err
		}
		if err := e.queries.DropLeadFindings(ctx, store.DropLeadFindingsParams{Taken: kept, ID: r.task.ID}); err != nil {
			return false, err
		}
		if err := e.setFixRoundStep(ctx, repository, r.pullRequest.GetHead().GetSHA(), r.cause, count); err != nil {
			return false, err
		}
		if r.failedCheck {
			e.addWork(r.task.ID, pullRequestWork(repository, r.pullRequest))
		}
		return true, nil
	}, func(ctx context.Context) error { return e.implementer(ctx, &j) })
	return nil
}

// makeDraft makes the pull request a draft, so that a pull request that is ready for review is a draft during the round.
func makeDraft(ctx context.Context, repository github.Repository, pullRequest *gh.PullRequest) error {
	if pullRequest.GetDraft() {
		return nil
	}
	if err := repository.ConvertToDraft(ctx, pullRequest.GetNodeID()); err != nil {
		return err
	}
	pullRequest.Draft = new(true)
	return nil
}

// conflictRound starts a conflict round of the Implementer on the pull request of the task in task.State, which is
// ready_for_review, checks, approval or needs_human. It stores the head of the pull request in conflict_head, so that
// the poll starts no automatic round of a task in needs_human on the same head again. A round that fails stores the
// head that it pushed. The pull request is a draft during the round. The prompt has the issue body, and the round makes no change other than
// the merge of the base branch (Mobius-rust#227).
func (e *Engine) conflictRound(ctx context.Context, repository github.Repository, task store.Task, pullRequest *gh.PullRequest) (err error) {
	brief, err := e.workstreamBrief(ctx, task)
	if err != nil {
		return err
	}
	project, err := e.workstreamProject(ctx, task)
	if err != nil {
		return err
	}
	sections, _, err := e.repositorySections(ctx, repository, ImplementerRole)
	if err != nil {
		return err
	}
	issue, err := e.existingIssue(ctx, repository, task.Issue)
	if err != nil {
		return err
	}
	files := assetFiles{}
	if err := e.downloadBriefAssets(ctx, task, files); err != nil {
		return err
	}
	if err := e.downloadAssets(ctx, repository, issueItem(task.Issue), issue.GetBody(), files); err != nil {
		return err
	}
	comments, err := e.readPullRequestComments(ctx, repository, int64(pullRequest.GetNumber()), files)
	if err != nil {
		return err
	}
	parent, err := e.newestSession(ctx, task)
	if err != nil {
		return err
	}
	if err := makeDraft(ctx, repository, pullRequest); err != nil {
		return err
	}
	if err := e.setFixRoundStep(ctx, repository, pullRequest.GetHead().GetSHA(), conflictCause, 0); err != nil {
		return err
	}
	queued, err := e.queueTask(ctx, store.QueueTaskParams{QueuedAt: sql.NullString{String: now(), Valid: true}, ID: task.ID, FromState: task.State})
	if err != nil || queued == 0 {
		return err
	}
	head := sql.NullString{String: pullRequest.GetHead().GetSHA(), Valid: true}
	if err := e.queries.SetTaskConflictHead(ctx, store.SetTaskConflictHeadParams{ConflictHead: head, ID: task.ID}); err != nil {
		return err
	}
	defer func() {
		err = errors.Join(err, e.dismissReadyForReview(ctx, task, task.State))
	}()
	prompt, attachments := files.mark(fmt.Sprintf("%s\n%s# Brief\n\n%s\n\n%s# Issue\n\n#%d %s\n\n%s\n\n%s\n# Base branch\n\norigin/%s\n\nMerge the base branch and remove the conflicts. Make no other change.",
		implementerPrompt, sections, brief, project, task.Issue, issue.GetTitle(), issue.GetBody(), comments, repository.DefaultBranch))
	j := job{
		task:          task,
		title:         issue.GetTitle(),
		branch:        task.Branch.String,
		pullRequest:   pullRequest,
		conflictRound: true,
		prompt:        prompt,
		assets:        files,
		attachments:   attachments,
		brief:         brief,
		project:       project,
		issueBody:     issue.GetBody(),
		parent:        parent,
	}
	if err := e.setWorker(ctx, task.ID, conflictRoundWorker, j.prompt); err != nil {
		return err
	}
	e.addWork(task.ID, pullRequestWork(repository, pullRequest))
	e.runImplementer(j)
	return nil
}

// restartImplementer starts the Implementer of the queued or working task again with the same prompt, after a
// restart of the server, or after the poll found it with no Worker (lost). The task keeps its place in the queue. An
// error in the steps before the session starts the Worker again.
func (e *Engine) restartImplementer(repository github.Repository, task store.Task, lost bool) {
	if !task.WorkerInput.Valid {
		return
	}
	var j job
	e.runPreparedWorker(task, &j.title, "Implementer", lost, func(ctx context.Context) (bool, error) {
		issue, err := e.existingIssue(ctx, repository, task.Issue)
		if err != nil {
			return false, err
		}
		j.title = issue.GetTitle()
		var pullRequest *gh.PullRequest
		if task.PullRequest.Valid {
			if pullRequest, err = repository.PullRequest(ctx, task.PullRequest.Int64); err != nil {
				return false, err
			}
		}
		parent, err := e.restartParent(ctx, task, ImplementerRole)
		if err != nil {
			return false, err
		}
		queued, err := e.requeueTask(ctx, task.ID)
		if err != nil || queued == 0 {
			return false, err
		}
		// The prompt comes from worker_input, so the texts of the Brief and of the issue that the session gets are
		// unknown. A later short prompt sends them again. The marks of the prompt give its attachments.
		j = job{
			task:          task,
			title:         j.title,
			branch:        task.Branch.String,
			pullRequest:   pullRequest,
			conflictRound: task.Worker.String == conflictRoundWorker,
			prompt:        task.WorkerInput.String,
			attachments:   markedPaths(e.config.DataDir, task.WorkerInput.String),
			parent:        parent,
		}
		return true, nil
	}, func(ctx context.Context) error { return e.implementer(ctx, &j) })
}

func (e *Engine) setWorker(ctx context.Context, task int64, worker, input string) error {
	return e.setTaskWorker(ctx, store.SetTaskWorkerParams{
		Worker:      sql.NullString{String: worker, Valid: true},
		WorkerInput: sql.NullString{String: input, Valid: true},
		ID:          task,
	})
}

// runImplementer runs the job in the background until the task stops. After a failure, the Implementer starts again
// after the wait of RestartWorker.
func (e *Engine) runImplementer(j job) {
	e.runWorker(j.task, &j.title, "Implementer", false, func(ctx context.Context) error { return e.implementer(ctx, &j) })
}

// runPreparedWorker runs work like runWorker, after prepare. prepare gives false when the task stopped, and then work
// does not run. After an error of prepare, prepare runs again before work. After its success, only work runs again.
func (e *Engine) runPreparedWorker(task store.Task, title *string, name string, lost bool, prepare func(context.Context) (bool, error), work func(context.Context) error) {
	prepared := false
	e.runWorker(task, title, name, lost, func(ctx context.Context) error {
		if !prepared {
			ok, err := prepare(ctx)
			if err != nil || !ok {
				return err
			}
			prepared = true
		}
		return work(ctx)
	})
}

// runWorker runs work, the Worker name of the task, in the background until the task stops. title points to the title
// of the issue of the task, which is empty until work reads it. An error of work tells that the Worker must start
// again: after the wait of RestartWorker, the queued or working task goes to the queue and work runs again. The error
// errMoved is no failure: the task goes to the queue at its place with no wait and no count, and work runs again. A task in
// another state, for example after a decline, does not start again. A Worker that a newer Worker replaced, for example
// the Reviewer after it started a fix round, does not start again, also when it started during the wait.
//
// lost tells that the poll found the task with no Worker. Then runWorker starts only when no Worker of the task runs.
// The first run of work reads the task again, because a Worker can end between the poll and the start. When the task is
// still queued or working, that run is an error, so that the restart counts and waits like the restart after any other
// error. Otherwise the Worker ends with no count.
func (e *Engine) runWorker(task store.Task, title *string, name string, lost bool, work func(context.Context) error) {
	begin := e.startNumberedWorker
	if lost {
		begin = e.startIdleWorker
		run := work
		work = func(ctx context.Context) error {
			work = run
			current, err := e.queries.GetLiveTask(ctx, store.GetLiveTaskParams{Repository: task.Repository, Issue: task.Issue})
			if errors.Is(err, sql.ErrNoRows) || err == nil && (current.ID != task.ID || current.State != "queued" && current.State != "working") {
				return nil
			}
			if err != nil {
				return err
			}
			return errWorkerLost
		}
	}
	begin(task.ID, func(ctx context.Context, start int) {
		for {
			err := work(ctx)
			if err == nil {
				return
			}
			log.Printf("%s of %s#%d: %v", name, task.Repository, task.Issue, err)
			if e.startedAfter(task.ID, start) {
				return
			}
			if errors.Is(err, errMoved) {
				queued, err := e.requeueTask(ctx, task.ID)
				if err != nil && ctx.Err() == nil {
					log.Printf("queue %s#%d again after the move: %v", task.Repository, task.Issue, err)
				}
				if err != nil || queued == 0 {
					return
				}
				continue
			}
			again, err := e.RestartWorker(ctx, task, *title, err)
			if err == nil && again {
				if e.startedAfter(task.ID, start) {
					return
				}
				again, err = e.queueAgain(ctx, task.ID)
			}
			if err != nil && ctx.Err() == nil {
				log.Printf("restart of %s#%d: %v", task.Repository, task.Issue, err)
			}
			if err != nil || !again {
				return
			}
		}
	})
}

// queueAgain puts a working task at the end of the queue, and keeps the place of a queued task. It tells if the task
// was working or queued.
func (e *Engine) queueAgain(ctx context.Context, task int64) (bool, error) {
	queued, err := e.queueTask(ctx, store.QueueTaskParams{QueuedAt: sql.NullString{String: now(), Valid: true}, ID: task, FromState: "working"})
	if err == nil && queued == 0 {
		queued, err = e.requeueTask(ctx, task)
	}
	return queued > 0, err
}

// implementer runs one Implementer session of the job, and acts on its outcome. The end of ctx stops the session.
// An error tells that the Worker must start again.
func (e *Engine) implementer(ctx context.Context, j *job) error {
	task := j.task
	j.reused = false
	j.first, j.firstAttachments = j.prompt, j.attachments
	spec := OpenRequest{
		Role:                 ImplementerRole,
		Organization:         owner(task.Repository),
		Repository:           task.Repository,
		WorkstreamRepository: task.WorkstreamRepository,
		Workstream:           task.Workstream,
		Issue:                sql.NullInt64{Int64: task.Issue, Valid: true},
		Parent:               j.parent,
		Task:                 task.ID,
		Continues:            j.cont,
		Dir:                  runner.TaskDir(e.config.DataDir, task.Repository, task.Issue),
	}
	if j.pullRequest != nil {
		spec.PullRequest = int64(j.pullRequest.GetNumber())
	}
	a, err := e.addAgent(ctx, spec)
	if err != nil {
		if errors.Is(err, ErrLeftQueue) || ctx.Err() != nil {
			return nil
		}
		return err
	}
	a.job = j
	a.takeJobState(j)
	// a.report is the report text that the session knows: the report of its prompt, or the report of its own
	// submit_report call. A continued session gets a new report only when shortPrompt sends one.
	a.report = j.report
	if j.cont {
		if kept := e.takeKeptSession(task.ID, a.binding); kept != nil {
			if err := a.continueSession(ctx, kept); err != nil {
				return a.Fail(context.WithoutCancel(ctx), err)
			}
			if afterContinue != nil {
				afterContinue(a)
			}
			j.reused = true
			j.first, j.firstAttachments = shortPrompt(*j, kept)
			if j.report != "" {
				a.report = j.report
			}
		}
	} else {
		e.closeKept(task.ID)
	}
	ended := context.WithoutCancel(ctx)
	r, err := e.implement(ctx, a, j)
	switch {
	case ctx.Err() != nil:
		return a.End(ended, "stopped")
	case errors.Is(err, errMoved):
		j.replies, j.details = a.handOver()
		return errors.Join(err, a.End(ended, "moved"))
	case errors.Is(err, errHung):
		return e.endHungTask(ended, a, task, j.title)
	case err != nil:
		return a.Fail(ended, err)
	}
	if r.outcome == done {
		if err := e.keepImplementer(ended, a, task, j); err != nil {
			return err
		}
	} else if err := a.End(ended, string(r.outcome)); err != nil {
		return err
	}
	switch r.outcome {
	case done:
		return e.review(ended, j, r.pushed, a.id)
	case cannotDo:
		// A task that the Lead declined during the turn gets no event.
		moved, err := e.setTaskState(ended, store.SetTaskStateParams{State: "dispatched", ID: task.ID, FromState: "working"})
		if err != nil || moved == 0 {
			return err
		}
		checkErr := e.failCheckRun(ended, task, "Cannot do", "The Implementer could not do the task. The Lead decides the next step.")
		issueName, issueLink := taskEventName(task, j.title)
		text := fmt.Sprintf("%s cannot_do on %s by the Implementer:\n\n%s", time.Now().UTC().Format(timeFormat), issueName, quote(r.text))
		return errors.Join(checkErr, e.addLeadEvent(ended, task.WorkstreamRepository, task.Workstream, task.Repository, sql.NullInt64{Int64: task.Issue, Valid: true}, "cannot_do", text, issueLink))
	case checkFailed:
		return e.handOver(ended, task, j.title, fmt.Sprintf(".mobius/check failed %d times. Mobius pushed the work, set the Mobius check to failure, and added mobius:needs-human. The full output is in `%s`. The last output ends with these lines:\n\n```\n%s\n```", e.config.MaxCheckAttempts, r.path, r.text), stopNotice{
			reason: "Local check failed",
			text:   fmt.Sprintf("The local check .mobius/check failed %d times. Mobius pushed the work. The full output is in `%s`. The last output ends with these lines:\n\n```\n%s\n```", e.config.MaxCheckAttempts, r.path, r.text),
			next:   "Read the output of the check. Fix the cause, then Resume.",
		})
	case notMerged:
		return e.handOver(ended, task, j.title, "the conflict round did not merge the base branch. Mobius pushed the work, set the Mobius check to failure, and added mobius:needs-human.", stopNotice{
			reason: "Base branch not merged",
			text:   "The conflict round did not merge the base branch. Mobius pushed the work.",
			next:   fmt.Sprintf("Merge the base branch into the branch of PR #%d and resolve the conflicts. Then Resume.", j.pullRequest.GetNumber()),
		})
	case noCommits:
		return e.handOver(ended, task, j.title, fmt.Sprintf("the branch has no commit, so GitHub opened no pull request. Mobius added mobius:needs-human. GitHub gave this error: %s. The work of the Implementer is in %s.", r.text, a.dir), stopNotice{
			reason: "No commit",
			text:   "The branch has no commit, so GitHub opened no pull request.",
			output: fmt.Sprintf("GitHub gave this error: %s\nThe worktree is %s.", r.text, a.dir),
			next:   "Read the Transcript of the Implementer. Commit the work in the worktree, or tell the Lead the next step. Then Resume.",
		})
	case noChange:
		return e.handOverFailed(ended, task, j.title, fmt.Sprintf("the fix round of session %d made no commit, no reply and no new report. Mobius added mobius:needs-human.", a.id), "No change", "The fix round made no commit, no reply and no new report.", stopNotice{
			reason: "No change",
			text:   fmt.Sprintf("The fix round of session %d made no commit, no reply and no new report.", a.id),
			next:   "Resume starts a new fix round with the open review threads. With no open thread, the round gets no finding of the Lead, so the Lead must send the findings again after the Resume.",
		})
	case mergeConflict:
		return e.handOver(ended, task, j.title, fmt.Sprintf("the local branch diverged from origin/%s, and the merge had conflicts. Mobius pushed nothing and added mobius:needs-human. Git gave this error: %s. Resume gives the same conflict. First, in %s, merge origin/%s into the local branch and resolve the conflicts, or reset the local branch to origin/%s.", j.branch, r.text, a.dir, j.branch, j.branch), stopNotice{
			reason: "Local branch diverged",
			text:   "The local branch diverged from the remote branch, and the merge had conflicts. Mobius pushed nothing.",
			output: fmt.Sprintf("Git gave this error: %s\nThe local branch is in %s.", r.text, a.dir),
			next:   "Merge the remote branch into the local branch and resolve the conflicts, or reset the local branch to the remote branch. Then Resume.",
		})
	}
	return e.handOverFailed(ended, task, j.title, fmt.Sprintf("GitHub rejected the push. Mobius added mobius:needs-human. Git gave this error:\n\n```\n%s\n```", r.text), "Push rejected", "GitHub rejected the push of the work.", stopNotice{
		reason: "Push rejected",
		text:   "GitHub rejected the push of the work.",
		output: fmt.Sprintf("Git gave this error:\n\n```\n%s\n```", r.text),
		next:   "Read the error in the Lead chat or the Inbox. Fix the cause, then Resume.",
	})
}

// shortPrompt gives the first prompt of a round that continues the kept session, and the paths of the files that it
// names with a mark. It has only the open items, and the Brief, the Project, the issue, the pull request comments or the
// report when they changed since the earlier round. Thus it has only the attachments of these texts.
func shortPrompt(j job, kept *keptSession) (string, []string) {
	var text strings.Builder
	text.WriteString(j.ownerAction)
	text.WriteString("# Open items\n")
	text.WriteString(j.items)
	text.WriteString("\nIf your change makes your report wrong, call `submit_report` with the full new report.\n")
	if j.brief != kept.Brief {
		fmt.Fprintf(&text, "\n# Brief\n\n%s\n\nThis Brief replaces the Brief that the earlier round read.\n", j.brief)
	}
	if j.project != "" && j.project != kept.Project {
		fmt.Fprintf(&text, "\n%sThis Project replaces the Project that the earlier round read.\n", j.project)
	}
	if j.issueBody != kept.Issue {
		fmt.Fprintf(&text, "\n# Issue\n\n#%d %s\n\n%s\n\nThis issue text replaces the issue text that the earlier round read.\n", j.task.Issue, j.title, j.issueBody)
	}
	if j.comments != kept.Comments {
		fmt.Fprintf(&text, "\n%s\nThese comments replace the comments that the earlier round read.\n", j.comments)
	}
	if j.report != kept.Report {
		fmt.Fprintf(&text, "\n# Report\n\n%s\n\nThis report replaces the report that the earlier round read.\n", j.report)
	}
	return j.assets.mark(text.String())
}

// keepImplementer ends the row of the done round and keeps its Harness process for the next round of the task. The
// row ends as each other, so a kept session holds no slot. The keep runs before end frees the drain count, because a
// drain that completes in between lets the restart leave the Harness process behind.
func (e *Engine) keepImplementer(ctx context.Context, a *Agent, task store.Task, j *job) error {
	k := &keptSession{row: a.id, binding: a.binding, level: a.level, keptState: keptState{Brief: j.brief, Project: j.project, Issue: j.issueBody, Comments: j.comments}}
	err := a.end(ctx, string(done), func() {
		a.mu.Lock()
		k.CopiedSkills = a.copiedSkills
		k.Report = a.report
		a.mu.Unlock()
		k.session, k.key = a.session, a.key
		a.session, a.key = nil, ""
		if k.session == nil {
			e.closeMCPKey(k.key)
			a.usageCall("/internal/usage/forget", map[string]any{"session": a.id})
			return
		}
		beforeKeep(task.ID, k.session)
		list, listErr := e.implementerBindings(ctx)
		stale := k.level == LevelRole && (listErr != nil || !hasBinding(list, k.binding))
		if !stale {
			e.keepSession(task.ID, k)
		}
		if stale {
			e.closeUnkept(k)
			return
		}
		if !e.taskContinues(ctx, task) {
			e.closeKept(task.ID)
		}
	})
	if err != nil {
		a.closeHarness()
		return err
	}
	return nil
}

// taskContinues tells if the task of the round still runs in working, so that a later round of the task continues the
// kept process. A stop or an end that runs between the end of the round and the keep leaves another state, and its
// closeKept finds no kept session yet. Thus the keep reads the state again, and one of the two steps closes the process.
func (e *Engine) taskContinues(ctx context.Context, task store.Task) bool {
	current, err := e.queries.GetLiveTask(ctx, store.GetLiveTaskParams{Repository: task.Repository, Issue: task.Issue})
	return err == nil && current.ID == task.ID && current.State == "working"
}

// stopAtLimit hands the task of the round to a human, because the pull request has open items after max_fix_rounds
// rounds of limit, for example "fix". The head of the pull request gets a failed Mobius check.
func (e *Engine) stopAtLimit(ctx context.Context, r round, limit string) error {
	rounds := e.config.MaxFixRounds
	summary := fmt.Sprintf("The pull request has open items after %d %s rounds.", rounds, limit)
	reason := fmt.Sprintf("the pull request has open items after %d %s rounds. Mobius set the Mobius check to failure and added mobius:needs-human.", rounds, limit)
	next := fmt.Sprintf("Read the open items of PR #%d. Resolve the items that need no change. Then Resume, or close the pull request. Resume resets the round count.", r.pullRequest.GetNumber())
	return e.stopForLimit(ctx, r, summary, reason, next)
}

// stopBeforeReview hands the task of the round to a human, because max_fix_rounds review rounds are done and Mobius
// does not start the Reviewer. The pull request can have no open item.
func (e *Engine) stopBeforeReview(ctx context.Context, r round) error {
	summary := fmt.Sprintf("The pull request needs a review after %d review rounds. Mobius did not start the Reviewer.", e.config.MaxFixRounds)
	reason := fmt.Sprintf("the pull request needs a review after %d review rounds. Mobius did not start the Reviewer. Mobius set the Mobius check to failure and added mobius:needs-human.", e.config.MaxFixRounds)
	return e.stopForLimit(ctx, r, summary, reason, "Resume, or close the pull request. Resume resets the round count.")
}

func (e *Engine) stopForLimit(ctx context.Context, r round, summary, reason, next string) error {
	handed, err := e.handToHuman(ctx, r.task, r.title, stopText(r.task, r.title, reason), "", stopNotice{
		reason:       "Round limit",
		text:         summary,
		next:         next,
		checkTitle:   "Round limit",
		checkSummary: summary,
		createCheck:  true,
	})
	if err != nil || !handed {
		return err
	}
	return e.sendStopNotices(ctx, r.task.Repository, r.task.ID)
}

// handOver hands the task to a human, and gives the Lead a stop event with reason, and the Owner a comment and an Inbox
// item with notice. A task that is not queued or working, for example after a decline, gets none of them.
func (e *Engine) handOver(ctx context.Context, task store.Task, title, reason string, notice stopNotice) error {
	return e.handOverFailed(ctx, task, title, reason, "", "", notice)
}

// handOverFailed does handOver, and completes the Mobius check of the pull request of the task as failure with
// checkTitle and checkSummary. An empty checkTitle leaves the check as it is. The Lead and the Owner get the stop event
// and the Inbox item also when the check fails. The comment waits for the check.
func (e *Engine) handOverFailed(ctx context.Context, task store.Task, title, reason, checkTitle, checkSummary string, notice stopNotice) error {
	notice.checkTitle = checkTitle
	notice.checkSummary = checkSummary
	handed, err := e.handToHuman(ctx, task, title, stopText(task, title, reason), "", notice)
	if err != nil || !handed {
		return err
	}
	return e.sendStopNotices(ctx, task.Repository, task.ID)
}

// failCheckRun completes the open Mobius check of the head of the pull request of the task as failure. It reads the task
// again, because task can be older than its pull request. A task with no pull request has no check.
func (e *Engine) failCheckRun(ctx context.Context, task store.Task, title, summary string) error {
	current, err := e.queries.GetLiveTask(ctx, store.GetLiveTaskParams{Repository: task.Repository, Issue: task.Issue})
	if err != nil || !current.PullRequest.Valid {
		return err
	}
	repository, err := e.repository(task.Repository)
	if err != nil {
		return err
	}
	pullRequest, err := repository.PullRequest(ctx, current.PullRequest.Int64)
	if err != nil {
		return err
	}
	return failOpenCheckRun(ctx, repository, pullRequest.GetHead().GetSHA(), title, summary)
}

// failOpenCheckRun completes the Mobius check run of the head that is not complete as failure. A head with no such
// check run, for example one that Mobius approved, stays as it is.
func failOpenCheckRun(ctx context.Context, repository github.Repository, head, title, summary string) error {
	checkRun, err := openCheckRun(ctx, repository, head)
	if err != nil || checkRun == 0 {
		return err
	}
	return repository.UpdateCheckRun(ctx, checkRun, checkRunName, "completed", "failure", title, summary)
}

func stopText(task store.Task, title, reason string) string {
	name, _ := taskEventName(task, title)
	return fmt.Sprintf("%s stop of %s: %s", time.Now().UTC().Format(timeFormat), name, reason)
}

// implement makes the worktree, runs the turns of the agent with the local check, and delivers the work.
func (e *Engine) implement(ctx context.Context, a *Agent, j *job) (result, error) {
	dataDir := e.config.DataDir
	worktree := a.dir
	prepareStartedAt := now()
	added, err := e.prepareWorktree(ctx, j, worktree)
	a.endStep(ctx, "prepare", prepareStartedAt, sql.NullInt64{}, err)
	if errors.Is(err, runner.ErrMergeConflict) {
		return result{outcome: mergeConflict, text: err.Error()}, nil
	} else if err != nil {
		return result{}, err
	}
	if added {
		failure, err := e.initWorktree(ctx, a, j)
		if err != nil {
			return result{}, err
		}
		j.first = failure + j.first
	}
	repository, err := e.repository(j.task.Repository)
	if err != nil {
		return result{}, err
	}
	// All worktrees share the refs of the bare clone, so a fetch of another task can move the base during the round
	// (Mobius-rust#228).
	baseCommit, err := runner.RevParse(ctx, dataDir, worktree, "origin/"+repository.DefaultBranch)
	if err != nil {
		return result{}, err
	}
	if !j.reused {
		if err := a.open(ctx); err != nil {
			return result{}, err
		}
	}
	e.detailsMu.Lock()
	e.implementers[j.task.ID] = a
	e.detailsMu.Unlock()
	r, failed, err := e.turnsAndChecks(ctx, a, j)
	e.detailsMu.Lock()
	delete(e.implementers, j.task.ID)
	e.detailsMu.Unlock()
	if err != nil {
		return result{}, err
	}
	if r != nil {
		return *r, nil
	}
	merged := true
	if j.conflictRound {
		if merged, err = runner.HeadContains(ctx, dataDir, worktree, baseCommit); err != nil {
			return result{}, err
		}
	}
	return e.deliver(ctx, a, j, failed, merged)
}

// prepareWorktree makes the worktree of the task on a new branch, or on the branch of the task when the worktree is
// gone, and merges the commits that others pushed to the branch. It gives true when it added the worktree.
func (e *Engine) prepareWorktree(ctx context.Context, j *job, worktree string) (bool, error) {
	repository, err := e.repository(j.task.Repository)
	if err != nil {
		return false, err
	}
	_, statErr := os.Stat(filepath.Join(worktree, ".git"))
	missing := errors.Is(statErr, fs.ErrNotExist)
	login := appLogin(repository.AppSlug)
	email := ""
	if j.branch == "" || missing {
		id, err := repository.UserID(ctx, login)
		if err != nil {
			return false, err
		}
		email = fmt.Sprintf("%d+%s@users.noreply.github.com", id, login)
	}
	dataDir, name := e.config.DataDir, repository.FullName
	if err := e.fetchRepository(ctx, repository); err != nil {
		return false, err
	}
	if err := e.gitMu.LockContext(ctx); err != nil {
		return false, err
	}
	defer e.gitMu.Unlock()
	if _, err := os.Stat(worktree); missing && err == nil {
		if err := runner.RemoveWorktree(ctx, dataDir, name, worktree); err != nil {
			return false, err
		}
	}
	if j.branch == "" {
		branch, err := runner.FreeBranch(ctx, dataDir, name, j.task.Issue)
		if err != nil {
			return false, err
		}
		if err := runner.AddWorktree(ctx, dataDir, name, worktree, branch, "origin/"+repository.DefaultBranch, login, email); err != nil {
			return false, err
		}
		j.branch = branch
		return true, e.queries.SetTaskBranch(ctx, store.SetTaskBranchParams{Branch: sql.NullString{String: branch, Valid: true}, ID: j.task.ID})
	}
	if missing {
		if err := runner.AddWorktree(ctx, dataDir, name, worktree, j.branch, "origin/"+j.branch, login, email); err != nil {
			return false, err
		}
	}
	return missing, runner.Pull(ctx, dataDir, worktree, j.branch)
}

// initWorktree runs .mobius/init of the new worktree of a. It gives the section that starts the first prompt when the
// script fails or does not end in check_timeout, and an empty text in each other case.
func (e *Engine) initWorktree(ctx context.Context, a *Agent, j *job) (string, error) {
	if _, err := os.Stat(filepath.Join(a.dir, ".mobius", "init")); errors.Is(err, fs.ErrNotExist) {
		return "", nil
	}
	if err := a.checkPhase(ctx, initRunsWait, ".mobius/init started."); err != nil {
		return "", err
	}
	started := time.Now()
	startedAt := now()
	portKey, err := e.openPorts(ctx)
	if err != nil {
		a.endStep(ctx, "init", startedAt, sql.NullInt64{}, err)
		return "", err
	}
	output, passed, err := runner.Init(ctx, e.config.DataDir, a.dir, e.agents.Path, portURL(e.agents.Addr, portKey), e.config.CheckTimeout)
	e.closePorts(portKey)
	if err != nil {
		a.endStep(ctx, "init", startedAt, sql.NullInt64{}, err)
		return "", err
	}
	endedAt := now()
	elapsed := time.Since(started).Round(time.Millisecond)
	timedOut := !passed && elapsed >= e.config.CheckTimeout
	text, result, reason := fmt.Sprintf(".mobius/init failed in %s.", elapsed), "fail", "failed"
	switch {
	case passed:
		text, result = fmt.Sprintf(".mobius/init passed in %s.", elapsed), "pass"
	case timedOut:
		reason = fmt.Sprintf("did not end in %s", e.config.CheckTimeout)
		text, result = fmt.Sprintf(".mobius/init %s.", reason), "timeout"
	}
	if err := a.addStep(ctx, "init", startedAt, endedAt, sql.NullInt64{}, result); err != nil {
		log.Printf("add the init step of the session %d: %v", a.id, err)
	}
	if err := a.checkPhase(ctx, queueWait{}, text); err != nil {
		return "", err
	}
	if passed {
		return "", nil
	}
	if err := e.recordInitFailure(ctx, a, j, result, output); err != nil {
		log.Printf("store the failure of the init script of the session %d: %v", a.id, err)
	}
	path, err := e.writeCheckOutput(j.task.ID, "init", 1, output)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("# Setup failed\n\nThe setup script `.mobius/init` of the new worktree %s. Do the setup yourself before you run tests or lint. The full output is in `%s`. Read it for the first error. The output ends with these lines:\n\n```\n%s\n```\n\n", reason, path, lastLines(output, checkOutputLines)), nil
}

// checkOutputDir gives the directory that holds the failed check and init output files of task.
func checkOutputDir(dataDir string, task int64) string {
	if abs, err := filepath.Abs(dataDir); err == nil {
		dataDir = abs
	}
	return filepath.Join(dataDir, "check-output", strconv.FormatInt(task, 10))
}

// writeCheckOutput writes the full output of a failed check or init run of task to its file and gives its absolute path.
func (e *Engine) writeCheckOutput(task int64, kind string, attempt int, output string) (string, error) {
	dir := checkOutputDir(e.config.DataDir, task)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return "", err
	}
	path := filepath.Join(dir, fmt.Sprintf("%s-%d.log", kind, attempt))
	if err := os.WriteFile(path, []byte(output), 0o600); err != nil {
		return "", err
	}
	return path, nil
}

// removeCheckOutput removes the directory of the failed check and init output files of task.
func (e *Engine) removeCheckOutput(task int64) {
	if err := os.RemoveAll(checkOutputDir(e.config.DataDir, task)); err != nil {
		log.Printf("remove the check output of the task %d: %v", task, err)
	}
}

// lastLines gives the last count lines of text after trimming trailing newlines.
func lastLines(text string, count int) string {
	lines := strings.Split(strings.TrimRight(text, "\n"), "\n")
	return strings.Join(lines[max(0, len(lines)-count):], "\n")
}

// turnsAndChecks runs the turns of the agent until the local check passes. After each prompt, it waits for the
// background tasks of the agent before the check. It gives a result when the Implementer
// calls cannot_do, and the failure of the last check when the check fails max_check_attempts times. New
// details of the Owner go into the turn that runs when the Harness has steering. Else they stop the turn and go to the
// agent as the next prompt, with no check and no attempt of their own. A check that does not end in check_timeout is
// no fault of the code, so it counts as an attempt and runs again with no prompt.
func (e *Engine) turnsAndChecks(ctx context.Context, a *Agent, j *job) (*result, checkFailure, error) {
	prompt := j.first
	images, err := assetImages(j.firstAttachments)
	if err != nil {
		return nil, checkFailure{}, err
	}
	attempts := 1
	timedOut := false
	for {
		if !timedOut {
			err := a.Prompt(ctx, prompt, images)
			images = nil
			if err == nil {
				err = a.waitBackground(ctx, implementerBackgroundPrompt)
			}
			if errors.Is(err, errMoved) {
				return nil, checkFailure{}, err
			}
			reason, reasonErr := a.cannotDoReason(ctx)
			if reasonErr != nil {
				return nil, checkFailure{}, reasonErr
			}
			if reason != "" {
				return &result{outcome: cannotDo, text: reason}, checkFailure{}, nil
			}
			if details := e.takeDetails(e.implementers, j.task.ID, a, false); details != "" && ctx.Err() == nil {
				prompt = detailsPrompt("task", details)
				continue
			}
			if err != nil {
				return nil, checkFailure{}, err
			}
		}
		if !timedOut && attempts < e.config.MaxCheckAttempts {
			uncommitted, err := runner.HasUncommittedChanges(ctx, e.config.DataDir, a.dir)
			if err != nil {
				return nil, checkFailure{}, err
			}
			if uncommitted {
				attempts++
				prompt = "Your worktree has changes with no commit. Mobius pushes only commits. Wait for each command that you started, commit all work, and end the turn."
				continue
			}
		}
		var output string
		var passed bool
		var err error
		output, passed, timedOut, err = e.check(ctx, a, j, sql.NullInt64{Int64: int64(attempts), Valid: true})
		if err != nil {
			return nil, checkFailure{}, err
		}
		last := passed || attempts >= e.config.MaxCheckAttempts
		if details := e.takeDetails(e.implementers, j.task.ID, a, last); details != "" && ctx.Err() == nil {
			prompt = detailsPrompt("task", details)
			timedOut = false
			continue
		}
		if passed {
			return nil, checkFailure{}, nil
		}
		path, err := e.writeCheckOutput(j.task.ID, "check", attempts, output)
		if err != nil {
			return nil, checkFailure{}, err
		}
		snippet := lastLines(output, checkOutputLines)
		if last {
			return nil, checkFailure{path: path, tail: snippet}, nil
		}
		attempts++
		if timedOut {
			continue
		}
		prompt = fmt.Sprintf("The local check `.mobius/check` failed. Fix the code and commit your work. The full output is in `%s`. Read it for the first error. The output ends with these lines:\n\n```\n%s\n```", path, snippet)
	}
}

func detailsPrompt(subject, details string) string {
	return fmt.Sprintf("The Owner gave new details for the %s. They replace the old text where they differ.\n\n%s", subject, details)
}

// takeDetails gives the new details that wait for the session a, and clears them. With last, and no details, the
// session leaves open in the same step, so a later send finds no open session. open holds a under id.
func (e *Engine) takeDetails(open map[int64]*Agent, id int64, a *Agent, last bool) string {
	e.detailsMu.Lock()
	defer e.detailsMu.Unlock()
	details := a.takeAllDetails()
	if last && details == "" {
		delete(open, id)
	}
	return details
}

// addDetails gives text as new details to the open session id of open. A turn that runs gets them at once: with
// steering they go into the turn, else the turn ends. It tells if the session is open.
func (e *Engine) addDetails(open map[int64]*Agent, id int64, text string) bool {
	e.detailsMu.Lock()
	defer e.detailsMu.Unlock()
	a, ok := open[id]
	return ok && a.pushDetails(text)
}

type sendMessageInput struct {
	ID         int64  `json:"id"`
	Repository string `json:"repository"`
	N          int64  `json:"n"`
	Text       string `json:"text"`
}

// sendMessage gives a message to the Implementer of the task repository#n, or to the Researcher or the Operator id of
// the Workstream.
func (e *Engine) sendMessage(ctx context.Context, c caller, _ github.Repository, input sendMessageInput) (string, error) {
	if empty(input.Text) {
		return "", refuse("text must not be empty.")
	}
	byID := input.ID != 0
	byTask := input.Repository != "" || input.N != 0
	if byID == byTask {
		return "", refuse("Give id for a Researcher or an Operator, or give repository and n for an Implementer. Give only one of the two forms.")
	}
	if byID {
		return e.sendAgentMessage(c, input.ID, input.Text)
	}
	repository, err := e.organizationRepository(c.organization, input.Repository)
	if err != nil {
		return "", err
	}
	return e.sendDetails(ctx, c, repository, textInput{repositoryInput{input.Repository}, input.N, input.Text})
}

// sendAgentMessage gives the text to the Researcher or the Operator id that runs for the Workstream of c.
func (e *Engine) sendAgentMessage(c caller, id int64, text string) (string, error) {
	e.detailsMu.Lock()
	open, role := e.researchers, "Researcher"
	a := ownedLocked(c, open, id)
	if a == nil {
		open, role = e.operators, "Operator"
		a = ownedLocked(c, open, id)
	}
	e.detailsMu.Unlock()
	if a == nil || !e.addDetails(open, id, text) {
		return "", refuse("No Researcher or Operator %d of this Workstream runs now.", id)
	}
	return fmt.Sprintf("Sent the details to the %s %d.", role, id), nil
}

// sendDetails gives new details of the Owner to the open Implementer session of the task. With steering, the details
// go into the turn that runs. Else the turn ends, and the details go to the agent as the next prompt.
func (e *Engine) sendDetails(ctx context.Context, c caller, repository github.Repository, input textInput) (string, error) {
	if empty(input.Text) {
		return "", refuse("text must not be empty.")
	}
	task, err := e.workstreamTask(ctx, repository, c.repository, c.workstream, input.N)
	if err != nil {
		return "", err
	}
	if !e.addDetails(e.implementers, task.ID, input.Text) {
		if task.State == "dispatched" {
			return "", refuse("No Implementer of #%d runs. The issue body has the new details. Call `start_implementer` to continue the task.", input.N)
		}
		return "", refuse("No Implementer session of #%d is open now. A later session reads the updated issue body.", input.N)
	}
	return fmt.Sprintf("Sent the details to the Implementer of #%d.", input.N), nil
}

// check runs the local check of the worktree of a in a check slot, and gives its output, true when it passes, and true
// when it did not end in check_timeout. A timeout adds a record for the maintenance issue. A
// check on a full disk waits for free space and runs again, with no new attempt (Mobius-rust#231). The session shows
// each phase of the check in its queue reason and in its Transcript (Mobius-rust#401).
func (e *Engine) check(ctx context.Context, a *Agent, j *job, attempt sql.NullInt64) (string, bool, bool, error) {
	for {
		select {
		case e.checks <- struct{}{}:
		default:
			slotWaitedAt := now()
			err := a.checkPhase(ctx, queueWait{waitCheckSlot, "waits for a check slot"}, "The session waits for a check slot.")
			if err == nil {
				err = a.waitForCheckSlot(ctx)
			}
			a.endStep(ctx, "check_slot", slotWaitedAt, sql.NullInt64{}, err)
			if err != nil {
				return "", false, false, err
			}
		}
		err := e.waitForLowLoad(ctx, a, j)
		started := time.Now()
		if err == nil {
			err = a.checkPhase(ctx, checkRunsWait, ".mobius/check started.")
		}
		var output string
		var passed bool
		var startedAt, endedAt string
		if err == nil {
			startedAt = now()
			var portKey string
			portKey, err = e.openPorts(ctx)
			if err == nil {
				output, passed, err = runner.Check(ctx, e.config.DataDir, a.dir, e.agents.Path, portURL(e.agents.Addr, portKey), e.config.CheckTimeout)
				e.closePorts(portKey)
			}
			if err != nil {
				a.endStep(ctx, "check", startedAt, attempt, err)
			}
		}
		endedAt = now()
		<-e.checks
		if err != nil {
			return "", false, false, err
		}
		elapsed := time.Since(started).Round(time.Millisecond)
		timedOut := false
		text, result := fmt.Sprintf(".mobius/check failed in %s.", elapsed), "fail"
		switch {
		case passed:
			text, result = fmt.Sprintf(".mobius/check passed in %s.", elapsed), "pass"
		case elapsed >= e.config.CheckTimeout:
			text, result = fmt.Sprintf(".mobius/check did not end in %s.", e.config.CheckTimeout), "timeout"
			timedOut = true
		}
		if err := a.addStep(ctx, "check", startedAt, endedAt, attempt, result); err != nil {
			log.Printf("add the check run of the session %d: %v", a.id, err)
		}
		if err := a.checkPhase(ctx, queueWait{}, text); err != nil {
			return "", false, false, err
		}
		if passed || !strings.Contains(output, diskFull) {
			if timedOut {
				if err := e.recordCheckTimeout(ctx, a, j, output); err != nil {
					log.Printf("store the timeout of the check of the session %d: %v", a.id, err)
				}
			}
			return output, passed, timedOut, nil
		}
		if err := e.waitForDisk(ctx, j.task, j.title); err != nil {
			return "", false, false, err
		}
	}
}

// checkPhase shows the phase of the check of the session in its queue reason and its wait kind, or no wait for the
// zero phase, and adds a check row with text to its Transcript.
func (a *Agent) checkPhase(ctx context.Context, phase queueWait, text string) error {
	e := a.engine
	session, err := e.setQueueWait(ctx, a.id, phase)
	if err != nil {
		return err
	}
	e.publish(Change{Node: new(e.node(session))})
	row, err := compact(map[string]string{"text": text})
	if err != nil {
		return err
	}
	return e.addRow(ctx, a.id, "check", row)
}

// waitForCheckSlot takes a check slot. While the drain is on, the drain does not count the session, and the session
// takes no slot. After the end of the drain, the session counts again before it takes a slot. After seal, it takes no
// slot: it waits until abortDrain or the restart ends it.
func (a *Agent) waitForCheckSlot(ctx context.Context) error {
	e := a.engine
	for {
		changed := e.pausesChanged.wait()
		draining := e.draining()
		mode := countAgain
		if draining {
			mode = countNever
		}
		if !a.countSession(mode) || draining {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-changed:
				continue
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case e.checks <- struct{}{}:
			return nil
		case <-changed:
		}
	}
}

// deliver pushes the work and records it on the pull request. After a passed check, a failed try repeats only these
// steps, with no new session, after the wait of RestartWorker (Mobius-rust#402). A push that GitHub rejects does not
// repeat (Mobius-rust#400).
func (e *Engine) deliver(ctx context.Context, a *Agent, j *job, failed checkFailure, merged bool) (result, error) {
	for {
		r, err := e.push(ctx, a, j, failed, merged)
		if err == nil || failed.path != "" {
			return r, err
		}
		again, restartErr := e.RestartWorker(ctx, j.task, j.title, err)
		if restartErr != nil || !again {
			return result{}, errors.Join(err, restartErr)
		}
	}
}

// hasNoCommits tells if err is the answer of GitHub for a pull request whose head has no commit that the base does not
// have.
func hasNoCommits(err error) bool {
	var response *gh.ErrorResponse
	if !errors.As(err, &response) || response.Response.StatusCode != http.StatusUnprocessableEntity {
		return false
	}
	return slices.ContainsFunc(response.Errors, func(detail gh.Error) bool { return strings.HasPrefix(detail.Message, "No commits between") })
}

// push merges the commits that others pushed to the branch (Mobius-rust#229), runs the local check again when the merge
// brought new commits, pushes, opens the draft pull request of a new ticket, posts the held replies, and adds the
// Mobius check run of the head. Each try uses the installation token of the last poll (Mobius-rust#398).
func (e *Engine) push(ctx context.Context, a *Agent, j *job, failed checkFailure, merged bool) (result, error) {
	dataDir, worktree := e.config.DataDir, a.dir
	repository, err := e.repository(j.task.Repository)
	if err != nil {
		return result{}, err
	}
	token, err := repository.Token(ctx)
	if err != nil {
		return result{}, err
	}
	before, err := runner.RevParse(ctx, dataDir, worktree, "HEAD")
	if err != nil {
		return result{}, err
	}
	pullStartedAt := now()
	err = e.fetchRepository(ctx, repository)
	if err == nil {
		err = e.gitMu.LockContext(ctx)
		if err == nil {
			err = runner.Pull(ctx, dataDir, worktree, j.branch)
			e.gitMu.Unlock()
		}
	}
	a.endStep(ctx, "pull", pullStartedAt, sql.NullInt64{}, err)
	if errors.Is(err, runner.ErrMergeConflict) {
		return result{outcome: mergeConflict, text: err.Error()}, nil
	}
	if err != nil {
		return result{}, err
	}
	after, err := runner.RevParse(ctx, dataDir, worktree, "HEAD")
	if err != nil {
		return result{}, err
	}
	if failed.path == "" && after != before {
		output, passed, _, err := e.check(ctx, a, j, sql.NullInt64{})
		if err != nil {
			return result{}, err
		}
		if !passed {
			path, err := e.writeCheckOutput(j.task.ID, "check", 0, output)
			if err != nil {
				return result{}, err
			}
			failed = checkFailure{path: path, tail: lastLines(output, checkOutputLines)}
		}
	}
	if j.pullRequest != nil && j.oldHead == "" {
		current, err := repository.PullRequest(ctx, int64(j.pullRequest.GetNumber()))
		if err != nil {
			return result{}, err
		}
		j.oldHead = current.GetHead().GetSHA()
	}
	section, err := e.reportSection(ctx, repository, j.task)
	if err != nil {
		return result{}, err
	}
	if j.pullRequest != nil {
		if err := writeReport(ctx, repository, int64(j.pullRequest.GetNumber()), section); err != nil {
			return result{}, err
		}
	}
	pushStartedAt := now()
	var head string
	err = e.gitMu.LockContext(ctx)
	if err == nil {
		head, err = runner.Push(ctx, dataDir, worktree, token, j.branch)
		e.gitMu.Unlock()
	}
	a.endStep(ctx, "push", pushStartedAt, sql.NullInt64{}, err)
	if err != nil && strings.Contains(err.Error(), "[remote rejected]") && !strings.Contains(err.Error(), "(Internal Server Error)") {
		return result{outcome: pushRejected, text: err.Error()}, nil
	}
	if err != nil {
		return result{}, err
	}
	if j.pullRequest != nil {
		e.markPushed(repository, int64(j.pullRequest.GetNumber()))
	}
	if j.pullRequest == nil {
		source, err := e.repository(j.task.WorkstreamRepository)
		if err != nil {
			return result{}, err
		}
		workstream := fmt.Sprintf("#%d", j.task.Workstream)
		if source.FullName != repository.FullName {
			workstream = fmt.Sprintf("%s#%d", source.FullName, j.task.Workstream)
		}
		pullRequest, err := repository.CreateDraftPullRequest(ctx, j.title, j.branch, repository.DefaultBranch, withReport(e.withChatLink(source, j.task.Workstream, fmt.Sprintf("Workstream:\n- %s\n\nIssue:\n- #%d\n\nCloses #%d", workstream, j.task.Issue, j.task.Issue)), section))
		if hasNoCommits(err) {
			return result{outcome: noCommits, text: err.Error()}, nil
		}
		if err != nil {
			return result{}, err
		}
		j.pullRequest = pullRequest
		if err := e.queries.SetTaskPullRequest(ctx, store.SetTaskPullRequestParams{PullRequest: sql.NullInt64{Int64: int64(pullRequest.GetNumber()), Valid: true}, ID: j.task.ID}); err != nil {
			return result{}, err
		}
		// The agents page shows the pull request of the session.
		session, err := e.queries.GetSession(ctx, a.id)
		if err != nil {
			return result{}, err
		}
		e.publish(Change{Node: new(e.node(session))})
	}
	if j.oldHead != head && j.oldHead != "" {
		if err := replaceCheckRun(ctx, repository, j.oldHead); err != nil {
			return result{}, err
		}
	}
	if err := e.postReplies(ctx, a, repository, int64(j.pullRequest.GetNumber())); err != nil {
		return result{}, err
	}
	if j.conflictRound && (failed.path != "" || !merged) {
		if err := e.queries.SetTaskConflictHead(ctx, store.SetTaskConflictHeadParams{ConflictHead: sql.NullString{String: head, Valid: true}, ID: j.task.ID}); err != nil {
			return result{}, err
		}
	}
	if failed.path == "" && !merged {
		summary := fmt.Sprintf("The Implementer did not merge `origin/%s`.", repository.DefaultBranch)
		return result{outcome: notMerged}, setCheckRun(ctx, repository, head, "completed", "failure", "Conflict round failed", summary)
	}
	if failed.path != "" {
		summary := fmt.Sprintf("`.mobius/check` failed %d times. The full output is in `%s`. The last output ends with these lines:\n\n```\n%s\n```", e.config.MaxCheckAttempts, failed.path, failed.tail)
		return result{outcome: checkFailed, text: failed.tail, path: failed.path}, setCheckRun(ctx, repository, head, "completed", "failure", "Local check failed", summary)
	}
	pushedHead := result{outcome: done, pushed: pushed{j.pullRequest, head}}
	// The round count of j.task can be old, because the review of a fix round counts its round before the push.
	task, err := e.queries.GetLiveTask(ctx, store.GetLiveTaskParams{Repository: j.task.Repository, Issue: j.task.Issue})
	if errors.Is(err, sql.ErrNoRows) {
		return pushedHead, nil
	}
	if err != nil {
		return result{}, err
	}
	if j.reviewItems && head == j.oldHead && !a.hasReplied() && task.Report == j.report {
		return result{outcome: noChange}, nil
	}
	if !j.conflictRound && task.ReviewRounds >= int64(e.config.MaxFixRounds) {
		return pushedHead, nil
	}
	return pushedHead, e.setReviewStep(ctx, repository, head, task, j.conflictRound)
}

// postReplies sends the held replies of the Implementer on the pull request. A sent reply leaves the list.
func (e *Engine) postReplies(ctx context.Context, a *Agent, repository github.Repository, pullRequest int64) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	for len(a.replies) > 0 {
		held := a.replies[0]
		if _, err := e.sendReply(ctx, repository, pullRequest, held.target, held.text); err != nil {
			return err
		}
		a.job.markReplied(held.target)
		a.replies = a.replies[1:]
	}
	return nil
}

// workstreamBrief gives the Brief of the Workstream of the task, which can be in another repository than the task.
func (e *Engine) workstreamBrief(ctx context.Context, task store.Task) (string, error) {
	row, err := e.brief(ctx, task.WorkstreamRepository, task.Workstream)
	return row.Body, err
}

// workstreamProject gives the section "# Project" with the title and the body of the nearest ancestor Project of the
// task issue, and a blank line after it. It gives "" when the task has no Project.
func (e *Engine) workstreamProject(ctx context.Context, task store.Task) (string, error) {
	row, err := e.queries.GetIssueProject(ctx, store.GetIssueProjectParams{Repository: task.Repository, Number: task.Issue})
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("# Project\n\n%s#%d %s\n\n%s\n\n", row.Repository, row.Number.Int64, row.Title, row.Body), nil
}

// existingIssue gives the issue number, or a refusal when it does not exist. The title and the body are the text of
// its row in issues, when it has one.
func (e *Engine) existingIssue(ctx context.Context, repository github.Repository, number int64) (*gh.Issue, error) {
	issue, err := repository.Issue(ctx, number)
	if err != nil {
		return nil, err
	}
	if issue == nil {
		return nil, refuse("#%d does not exist.", number)
	}
	return e.withRowText(ctx, repository.FullName, issue)
}

// withRowText gives a copy of the issue with the title and the body of its row in issues. It gives the issue itself
// when the issue has no row, or when GitHub moved the issue to another repository, because the row of that number in
// repository is another issue.
func (e *Engine) withRowText(ctx context.Context, repository string, issue *gh.Issue) (*gh.Issue, error) {
	if inOtherRepository(issue, repository) {
		return issue, nil
	}
	row, err := e.queries.GetIssueText(ctx, store.GetIssueTextParams{Repository: repository, Number: int64(issue.GetNumber())})
	if errors.Is(err, sql.ErrNoRows) {
		return issue, nil
	}
	if err != nil {
		return nil, err
	}
	text := *issue
	text.Title = &row.Title
	text.Body = &row.Body
	return &text, nil
}

// newestSession gives the newest session of the issue of the task.
func (e *Engine) newestSession(ctx context.Context, task store.Task) (sql.NullInt64, error) {
	return e.lastSession(ctx, task, func(store.Session) bool { return true })
}

// restartParent gives the parent of the newest session of role of the issue of the task. A session that replaces an
// ended session has the same parent.
func (e *Engine) restartParent(ctx context.Context, task store.Task, role string) (sql.NullInt64, error) {
	session, err := e.lastSession(ctx, task, func(session store.Session) bool { return session.Role == role })
	if err != nil || !session.Valid {
		return sql.NullInt64{}, err
	}
	found, err := e.queries.GetSession(ctx, session.Int64)
	return found.Parent, err
}

// lastSession gives the newest session of the issue of the task that matches.
func (e *Engine) lastSession(ctx context.Context, task store.Task, matches func(store.Session) bool) (sql.NullInt64, error) {
	sessions, err := e.queries.ListSessions(ctx, store.ListSessionsParams{Organization: owner(task.Repository), WorkstreamRepository: task.WorkstreamRepository, Workstream: task.Workstream})
	if err != nil {
		return sql.NullInt64{}, err
	}
	for i := len(sessions) - 1; i >= 0; i-- {
		if sessions[i].Repository == task.Repository && sessions[i].Issue == (sql.NullInt64{Int64: task.Issue, Valid: true}) && matches(sessions[i]) {
			return sql.NullInt64{Int64: sessions[i].ID, Valid: true}, nil
		}
	}
	return sql.NullInt64{}, nil
}

// owner gives the owner of the repository "owner/name".
func owner(repository string) string {
	organization, _, _ := strings.Cut(repository, "/")
	return organization
}
