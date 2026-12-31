package engine

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"os"
	"slices"
	"strings"
	"time"

	gh "github.com/google/go-github/v93/github"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/runner"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

// checkErrorPolls is the number of polls in a row with an error of checkTask for one task before Mobius tells the Lead
// and the Owner. One or two failed polls can come from a network error or a GitHub rate limit, but an error on 10
// polls in a row is a permanent error.
const checkErrorPolls = 10

// checkTasks checks each live task of the repository, and adds the pull request of each task with work for an agent
// to work. A task that fails to check keeps its entry of the last poll. It first reads the pull requests of the
// reviewed tasks with one call, because GitHub does not document that a resolve of a review thread changes the update
// time of the pull request. It reads the pull requests of the tasks with an approval in the same call, because the
// approval needs the open threads and the dismissals. It reads the pull request of each ready for review Inbox item in
// the merging state, also a dismissed one, in the same call, because the approval of the item is new. When a task has a
// pull request, it reads the head of the default branch one time, for checkTask.
//
// When checkTask merges a pull request, the task ends in the same call. Then checkTasks reads the head of the default
// branch again for the later tasks. It also checks the new head of the merge queue one more time, when the loop
// checked that task before the merge. It does this one time in each call.
func (e *Engine) checkTasks(ctx context.Context, repository github.Repository, work map[int64]Work) error {
	tasks, err := e.queries.ListLiveTasks(ctx, repository.FullName)
	if err != nil {
		return err
	}
	merging, err := e.mergingPullRequests(ctx, repository.FullName)
	if err != nil {
		return err
	}
	var reviewed []int64
	hasPullRequest := false
	for _, task := range tasks {
		if (task.State == "reviewed" || awaitsMerge(task) || slices.Contains(merging, task.PullRequest.Int64)) && task.PullRequest.Valid {
			reviewed = append(reviewed, task.PullRequest.Int64)
		}
		hasPullRequest = hasPullRequest || task.PullRequest.Valid
	}
	if err := e.readPullRequests(ctx, repository, reviewed); err != nil {
		return err
	}
	baseHead := ""
	if hasPullRequest {
		if baseHead, err = repository.BranchHead(ctx, repository.DefaultBranch); err != nil {
			return err
		}
	}
	rechecked := false
	for i, task := range tasks {
		merged := e.checkAndCount(ctx, repository, task, baseHead, work)
		for merged {
			if baseHead, err = repository.BranchHead(ctx, repository.DefaultBranch); err != nil {
				return err
			}
			queueHead, err := e.queries.GetMergeQueueHead(ctx, repository.FullName)
			if errors.Is(err, sql.ErrNoRows) {
				break
			}
			if err != nil {
				return err
			}
			if rechecked || !slices.ContainsFunc(tasks[:i], func(checked store.Task) bool { return checked.ID == queueHead.ID }) {
				break
			}
			rechecked = true
			merged = e.checkAndCount(ctx, repository, queueHead, baseHead, work)
		}
	}
	e.forgetPulls(repository, tasks)
	return nil
}

// checkAndCount gives the task to checkTask, keeps its work, and counts its check errors. It tells if checkTask merged
// the pull request of the task.
func (e *Engine) checkAndCount(ctx context.Context, repository github.Repository, task store.Task, baseHead string, work map[int64]Work) bool {
	found, ok, merged, err := e.checkTask(ctx, repository, task, baseHead)
	if err != nil {
		log.Printf("check the task of %s#%d: %v", repository.FullName, task.Issue, err)
		found, ok = e.currentWork()[task.ID]
	}
	if countErr := e.countCheckErrors(ctx, task, err); countErr != nil {
		log.Printf("count the check errors of %s#%d: %v", repository.FullName, task.Issue, countErr)
	}
	if ok {
		work[task.ID] = found
	}
	return merged
}

// countCheckErrors adds 1 to the count of polls in a row with an error of checkTask for the task, or sets the count to
// 0 when checkErr is nil. It writes the count first. When the count becomes checkErrorPolls, it then tells the Lead
// the last error, so a failed write loses the message and never repeats it. It does not change the task.
func (e *Engine) countCheckErrors(ctx context.Context, task store.Task, checkErr error) error {
	count := task.CheckErrors + 1
	if checkErr == nil {
		count = 0
	}
	if count == task.CheckErrors {
		return nil
	}
	err := e.queries.SetTaskCheckErrors(ctx, store.SetTaskCheckErrorsParams{CheckErrors: count, ID: task.ID})
	if err != nil || count != checkErrorPolls {
		return err
	}
	title, err := e.queries.GetCopiedIssueTitle(ctx, store.GetCopiedIssueTitleParams{Repository: task.Repository, Number: task.Issue})
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	issueName, issueLink := taskEventName(task, title)
	links := []ChatLink{issueLink}
	pullRequest := ""
	if task.PullRequest.Valid {
		prName, prLink := pullEventName(task, task.PullRequest.Int64, title)
		pullRequest = fmt.Sprintf(", %s,", prName)
		links = append(links, prLink)
	}
	text := fmt.Sprintf("Mobius failed to check %s%s on %d polls in a row. The last error: %v.", issueName, pullRequest, checkErrorPolls, checkErr)
	return e.addLeadEvent(ctx, task.WorkstreamRepository, task.Workstream, task.Repository, sql.NullInt64{Int64: task.Issue, Valid: true}, "check_errors", time.Now().UTC().Format(timeFormat)+" "+text, links...)
}

// checkTask acts on the state of the issue and the pull request of the task, and gives the pull request when the task
// has work for an agent: the round that the task queues or runs, or the round that the check starts.
//   - A task whose issue is gone, or whose issue closed with no pull request, ends.
//   - A merged or closed pull request ends the task, and a merge closes the open issue (Mobius-rust#226).
//   - A task in dispatched with no branch, no pull request and no open question, whose issue has an open blocker, ends
//     and stores a Start of its issue (endBlockedDispatch). Else a task in dispatched for more than 2 hours, with no open
//     question, gives the Lead a reminder (remindDispatch).
//   - A task in needs_human continues with no Resume when its pull request has a merge conflict, or when the CI of the
//     task passes on its head, also on a new head (continueNeedsHuman).
//   - A pull request of a task in checks, approval or ready_for_review with a merge conflict gets a conflict round. A
//     pull request that is only behind its base gets no conflict round. A failed check run of another App on its head
//     gets a fix round.
//   - A task whose head failed its CI while the default branch has an open break of its CI waits, with no fix round and no
//     stop (waitsForBreak). When the break ends, the branch of the pull request updates (endBreakWait). The task of the
//     issue of the break does not wait.
//   - Else a task in checks, approval or ready_for_review with kept findings of the Lead gets a fix round with them
//     (startKeptRound).
//   - Else a task in checks moves to approval when the CI of the head passed (onChecks). When onChecks approved the
//     head with the approval of the Owner (approvedByPoll), the task goes on with that approval to mergeApproved in the
//     same call.
//   - Else a task in approval for more than 2 hours gives the Lead a reminder (remindApproval).
//   - Else an approved pull request enters the merge queue of its repository, and merges at its turn (mergeApproved).
//     After a merge, the task ends in the same call from a new read of the pull request (endMergedTask). It tells the
//     caller about the merge.
//   - Else the new comments of the pull request of a task in checks, approval, ready_for_review, reviewed or needs_human
//     go to the Judge.
func (e *Engine) checkTask(ctx context.Context, repository github.Repository, task store.Task, baseHead string) (Work, bool, bool, error) {
	issue, err := repository.Issue(ctx, task.Issue)
	if err != nil {
		return Work{}, false, false, err
	}
	if issue == nil || inOtherRepository(issue, repository.FullName) {
		return Work{}, false, false, e.endTask(ctx, repository, task)
	}
	if issue, err = e.withRowText(ctx, repository.FullName, issue); err != nil {
		return Work{}, false, false, err
	}
	var pullRequest *gh.PullRequest
	if task.PullRequest.Valid {
		if pullRequest, err = e.pullRequest(ctx, repository, task.PullRequest.Int64, baseHead, task.State == "checks"); err != nil {
			return Work{}, false, false, err
		}
	}
	if pullRequest != nil && pullRequest.GetState() == "closed" {
		return Work{}, false, false, e.endPullRequest(ctx, repository, task, issue, pullRequest)
	}
	if pullRequest == nil && issue.GetState() == "closed" {
		return Work{}, false, false, e.endTask(ctx, repository, task)
	}
	if task.State == "dispatched" {
		asked, err := e.hasOpenQuestion(ctx, repository.FullName, task.Issue)
		if err != nil {
			return Work{}, false, false, err
		}
		if !asked {
			blocked, err := e.endBlockedDispatch(ctx, repository, task)
			if err != nil {
				return Work{}, false, false, err
			}
			if blocked {
				return Work{}, false, false, nil
			}
			if err := e.remindDispatch(ctx, task, issue); err != nil {
				return Work{}, false, false, err
			}
		}
	}
	if pullRequest == nil {
		return Work{}, false, false, nil
	}
	if task, err = e.keepApproval(ctx, repository, task); err != nil {
		return Work{}, false, false, err
	}
	if updated, err := e.endBreakWait(ctx, repository, task, pullRequest); err != nil || updated {
		return Work{}, false, false, err
	}
	var state ci
	if afterReview(task.State) {
		if state, err = e.readCI(ctx, repository, pullRequest.GetHead().GetSHA()); err != nil {
			return Work{}, false, false, err
		}
	}
	breakWaits, err := e.waitsForBreak(ctx, repository, task, pullRequest, state)
	if err != nil {
		return Work{}, false, false, err
	}
	work := pullRequestWork(repository, pullRequest)
	conflict := pullRequest.Mergeable != nil && !pullRequest.GetMergeable()
	if conflict {
		if err := e.clearMergeQueue(ctx, &task); err != nil {
			return Work{}, false, false, err
		}
	}
	if task.State == "needs_human" {
		var round bool
		if task, round, err = e.continueNeedsHuman(ctx, repository, task, pullRequest, conflict); err != nil || round {
			return work, round, false, err
		}
	}
	switch {
	case task.State == "queued" || task.State == "working":
		return work, slices.Contains([]string{checkRoundWorker, conflictRoundWorker}, task.Worker.String), false, nil
	case !slices.Contains([]string{"checks", "approval", "ready_for_review", "reviewed", "needs_human"}, task.State):
		return Work{}, false, false, nil
	case afterReview(task.State) && conflict:
		round, err := e.onConflict(ctx, repository, task, pullRequest)
		return work, round, false, err
	case afterReview(task.State) && task.LeadFindings != "":
		round, err := e.startKeptRound(ctx, repository, round{task: task, title: issue.GetTitle(), pullRequest: pullRequest})
		return work, round, false, err
	case afterReview(task.State) && !breakWaits:
		if state.failedCheck || state.failedWorkflow {
			if err := e.clearMergeQueue(ctx, &task); err != nil {
				return Work{}, false, false, err
			}
		}
		round, err := e.onFailure(ctx, repository, task, pullRequest, state)
		if err != nil || round {
			return work, round, false, err
		}
		if task.State == "checks" {
			if err := e.onChecks(ctx, repository, task, pullRequest, state); err != nil {
				return Work{}, false, false, err
			}
			if approved, current, ok, err := e.approvedByPoll(ctx, repository, task, baseHead); err != nil {
				return Work{}, false, false, err
			} else if ok {
				task, pullRequest = approved, current
			}
		}
		if task.State == "approval" && !state.openCheckRun {
			if _, err := e.setTaskState(ctx, store.SetTaskStateParams{State: "checks", ID: task.ID, FromState: "approval"}); err != nil {
				return Work{}, false, false, err
			}
		} else if task.State == "approval" {
			if err := e.remindApproval(ctx, repository, task, pullRequest); err != nil {
				return Work{}, false, false, err
			}
		}
	}
	merged, err := e.mergeApprovedAfterApproval(ctx, repository, task, pullRequest)
	if merged && err == nil {
		err = e.endMergedTask(ctx, repository, task, issue)
	}
	if err != nil || merged {
		return Work{}, false, merged, err
	}
	waiting := false
	if task.State == "reviewed" {
		failed, err := e.unhandledFailure(ctx, repository, task, pullRequest)
		if err != nil {
			return Work{}, false, false, err
		}
		waiting = conflict || failed
	}
	judged, err := e.judge(ctx, repository, task, pullRequest, waiting)
	return work, judged, false, err
}

// neededLabel gives the Mobius state label that the issue of the live task needs: mobius:needs-human for needs_human,
// mobius:review for ready_for_review and for a Judge that runs from it, none for asked, answered, owner_action and stopped, and
// mobius:working else. A Judge that runs from needs_human needs none.
func neededLabel(task store.Task) string {
	switch {
	case judgesHuman(task), slices.Contains([]string{"stopped", "asked", "answered", "owner_action"}, task.State):
		return ""
	case task.State == "needs_human":
		return needsHumanLabel
	case task.State == "ready_for_review", task.State == "working" && task.Worker.String == JudgeRole && task.WorkerInput.String == "ready_for_review":
		return reviewLabel
	}
	return workingLabel
}

// judgesHuman tells if the Worker of the task is a Judge that runs from needs_human. The task keeps its Worker after the
// Judge ended, so the task must be in working.
func judgesHuman(task store.Task) bool {
	return task.State == "working" && task.Worker.String == JudgeRole && task.WorkerInput.String == "needs_human"
}

// continueNeedsHuman continues the task in needs_human with no Resume, and gives the task in its new state, and true
// when a conflict round started. Counters stay as they are.
//   - A pull request with a merge conflict gets a conflict round. A head gets one automatic round
//     (conflict_head), so a round that fails does not start again on each poll. A pull request older than stale_pr_age
//     gets no round, and no new event or Inbox item.
//   - A pull request with no conflict, whose CI stopped the task (ci_failed_head) and passes now on its head, which can
//     be a new head, moves to checks. The review was clean before the stop. A task that stopped for another reason, for
//     example the round limit, stays.
func (e *Engine) continueNeedsHuman(ctx context.Context, repository github.Repository, task store.Task, pullRequest *gh.PullRequest, conflict bool) (store.Task, bool, error) {
	head := pullRequest.GetHead().GetSHA()
	if conflict {
		if task.ConflictHead.String == head || time.Since(pullRequest.GetCreatedAt().Time) > e.config.StalePRAge {
			return task, false, nil
		}
		if err := e.conflictRound(ctx, repository, task, pullRequest); err != nil {
			return task, true, err
		}
		return task, true, e.dismissIssueItems(ctx, task.Repository, task.Issue, stoppedKind)
	}
	if !task.CiFailedHead.Valid || pullRequest.Mergeable == nil {
		return task, false, nil
	}
	state, err := e.readCI(ctx, repository, head)
	if err != nil || state.failedCheck || state.failedWorkflow || state.running || state.absent {
		return task, false, err
	}
	moved, err := e.setTaskState(ctx, store.SetTaskStateParams{State: "checks", ID: task.ID, FromState: "needs_human"})
	if moved == 0 {
		return task, false, err
	}
	dismissErr := e.dismissIssueItems(ctx, task.Repository, task.Issue, stoppedKind)
	if err != nil {
		return task, false, errors.Join(err, dismissErr)
	}
	task, err = e.queries.GetLiveTask(ctx, store.GetLiveTaskParams{Repository: task.Repository, Issue: task.Issue})
	return task, false, errors.Join(err, dismissErr)
}

// afterReview tells if the state is one of the states of a task whose Reviewer has no open finding: the task waits for
// CI, for the Lead, or for the Owner.
func afterReview(state string) bool {
	return slices.Contains([]string{"checks", "approval", "ready_for_review"}, state)
}

// endPullRequest ends the task of the closed pull request, closes the open issue of a merged pull request as completed,
// and gives the Lead an end event.
func (e *Engine) endPullRequest(ctx context.Context, repository github.Repository, task store.Task, issue *gh.Issue, pullRequest *gh.PullRequest) error {
	return e.endPullRequestWith(ctx, repository, task, issue, pullRequest, false)
}

func (e *Engine) endPullRequestWith(ctx context.Context, repository github.Repository, task store.Task, issue *gh.Issue, pullRequest *gh.PullRequest, ownCloseAdded bool) error {
	if pullRequest.GetMerged() {
		if issue.GetState() == "open" {
			var ownWrite int64
			addedOwn := false
			if !ownCloseAdded {
				hasOwn, err := e.queries.HasClosedOwnWrite(ctx, store.HasClosedOwnWriteParams{Repository: task.Repository, Number: task.Issue})
				if err != nil {
					return err
				}
				if !hasOwn {
					ownWrite, err = addOwnWrite(ctx, e.queries, task.Repository, task.Issue, stateField, "", closedChange)
					if err != nil {
						return err
					}
					addedOwn = true
				}
			}
			if _, err := repository.CloseIssue(ctx, task.Issue, "completed"); err != nil {
				if addedOwn {
					if delErr := e.queries.DeleteOwnWrite(ctx, ownWrite); delErr != nil {
						return errors.Join(err, delErr)
					}
				}
				return err
			}
		}
		if _, err := e.setCopiedIssueState(ctx, task.Repository, task.Issue, "closed"); err != nil {
			return err
		}
		e.wakePoll()
	}
	what := "closed with no merge"
	if pullRequest.GetMerged() {
		what = "merged"
	}
	issueName, issueLink := taskEventName(task, issue.GetTitle())
	prName, prLink := pullEventName(task, int64(pullRequest.GetNumber()), issue.GetTitle())
	text := fmt.Sprintf("%s end of %s: %s %s.", time.Now().UTC().Format(timeFormat), issueName, prName, what)
	if err := e.addLeadEvent(ctx, task.WorkstreamRepository, task.Workstream, task.Repository, sql.NullInt64{Int64: task.Issue, Valid: true}, "end", text, issueLink, prLink); err != nil {
		return err
	}
	return e.endTask(ctx, repository, task)
}

// endMergedTask ends the task of the pull request that mergeApproved merged, from a new read of the pull request and of
// the issue. When the pull request read does not show the merge yet, the task stays, and the next poll ends it.
func (e *Engine) endMergedTask(ctx context.Context, repository github.Repository, task store.Task, issue *gh.Issue) error {
	pullRequest, err := repository.PullRequest(ctx, task.PullRequest.Int64)
	if err != nil || pullRequest.GetState() != "closed" {
		return err
	}
	currentIssue, err := repository.Issue(ctx, task.Issue)
	if err != nil {
		return err
	}
	if currentIssue != nil {
		issue = currentIssue
	}
	return e.endPullRequestWith(ctx, repository, task, issue, pullRequest, true)
}

// stopTask stops the task and its Worker, and closes the open question of its issue. The state labels of the issue go
// away with the send of the state. The head of its pull request gets a failed Mobius check with summary. A task that is
// already stopped or ended stays as it is.
func (e *Engine) stopTask(ctx context.Context, repository github.Repository, task store.Task, summary string, event *stopEvent) error {
	stopped, change, err := e.stopTaskRow(ctx, task, event)
	if err != nil || stopped == 0 {
		return err
	}
	var pubErr error
	if task.MergeQueuedAt.Valid {
		pubErr = e.publishMergeQueue(ctx, task.Repository, task)
	}
	e.closeKept(task.ID)
	e.publish(Change{Workstreams: true})
	from := task.State
	if task.State == "working" && task.Worker.String == JudgeRole {
		from = task.WorkerInput.String
	}
	return errors.Join(pubErr, e.dismissReadyForReview(ctx, task, from), e.closeOwnerActions(ctx, task), e.finishStop(ctx, repository, task, summary, change))
}

// finishStop stops the Worker of the task, closes the open question of its issue, sends the change of the state labels,
// and sets the failed Mobius check on the head of the pull request. The labels change after the Worker stopped.
func (e *Engine) finishStop(ctx context.Context, repository github.Repository, task store.Task, summary string, change int64) error {
	if err := e.stopWorkersOf(ctx, task); err != nil {
		return err
	}
	if err := e.dismissIssueItems(ctx, task.Repository, task.Issue, questionKind); err != nil {
		return err
	}
	if err := e.sendLabelsNow(ctx, task.Repository, change); err != nil {
		return err
	}
	if task.PullRequest.Valid {
		pullRequest, err := repository.PullRequest(ctx, task.PullRequest.Int64)
		if err != nil {
			return err
		}
		return setCheckRun(ctx, repository, pullRequest.GetHead().GetSHA(), "completed", "failure", "Stopped", summary)
	}
	return nil
}

// lostAccess ends the live tasks of each repository that no App gives, and stops their Workers. The change of the state
// labels of each ended task stays pending until an App gives the repository again.
func (e *Engine) lostAccess(ctx context.Context, repositories []github.Repository) error {
	names, err := e.queries.ListLiveTaskRepositories(ctx)
	if err != nil {
		return err
	}
	for _, name := range names {
		if slices.ContainsFunc(repositories, func(repository github.Repository) bool { return repository.FullName == name }) {
			continue
		}
		tasks, err := e.queries.ListLiveTasks(ctx, name)
		if err != nil {
			return err
		}
		for _, task := range tasks {
			if _, err := e.endTaskRow(ctx, task.ID); err != nil {
				return err
			}
			e.closeKept(task.ID)
			e.publish(Change{Workstreams: true})
			if err := e.stopWorkersOf(ctx, task); err != nil {
				return err
			}
			e.removeCheckOutput(task.ID)
		}
	}
	return nil
}

// endTask ends the task, stops its Worker, and closes the open question of its issue. The state labels of the issue go
// away with the send of the state. A queued Worker of the task leaves the queue. The branch stays. When the issue of the
// task closed the last sub-issue of a Project, the Lead gets the project_done event before the row of the task ends.
func (e *Engine) endTask(ctx context.Context, _ github.Repository, task store.Task) error {
	if err := e.announceProjectDone(ctx, task); err != nil {
		return err
	}
	change, err := e.endTaskRow(ctx, task.ID)
	if err != nil {
		return err
	}
	return e.finishEnd(ctx, task, change)
}

// endBlockedDispatch ends a task in dispatched with no branch and no pull request when its issue has an open blocker, and
// stores a Start of the issue by the Mobius App in the same transaction, so that dispatchReady dispatches the issue after
// the last blocker closes. It does nothing when the task is no more in dispatched. It tells if the task qualified.
func (e *Engine) endBlockedDispatch(ctx context.Context, repository github.Repository, task store.Task) (bool, error) {
	if task.State != "dispatched" || task.Branch.Valid || task.PullRequest.Valid {
		return false, nil
	}
	blocked, err := e.queries.IsIssueBlocked(ctx, store.IsIssueBlockedParams{Repository: task.Repository, Number: task.Issue})
	if err != nil || !blocked {
		return false, err
	}
	moved, _, change, err := e.changeTask(ctx, task.ID, func(q *store.Queries) (int64, error) {
		var err error
		blocked, err = q.IsIssueBlocked(ctx, store.IsIssueBlockedParams{Repository: task.Repository, Number: task.Issue})
		if err != nil || !blocked {
			return 0, err
		}
		moved, err := q.EndDispatchedTask(ctx, task.ID)
		if err != nil || moved == 0 {
			return 0, err
		}
		return moved, q.SetIssueStart(ctx, store.SetIssueStartParams{
			StartRequestedAt: sql.NullString{String: now(), Valid: true},
			StartRequestedBy: appLogin(repository.AppSlug),
			Repository:       task.Repository,
			Number:           task.Issue,
		})
	})
	if err != nil || !blocked {
		return false, err
	}
	if moved == 0 {
		return true, nil
	}
	return true, e.finishEnd(ctx, task, change)
}

// finishEnd does the steps after the row of the task ended, and sends the change of the state labels at the end.
func (e *Engine) finishEnd(ctx context.Context, task store.Task, change int64) error {
	var pubErr error
	if task.MergeQueuedAt.Valid {
		pubErr = e.publishMergeQueue(ctx, task.Repository, task)
	}
	e.closeKept(task.ID)
	e.publish(Change{Workstreams: true})
	if err := e.dismissIssueItems(ctx, task.Repository, task.Issue, readyForReviewKind); err != nil {
		return errors.Join(pubErr, err)
	}
	if err := e.closeOwnerActions(ctx, task); err != nil {
		return errors.Join(pubErr, err)
	}
	if err := e.stopWorkersOf(ctx, task); err != nil {
		return errors.Join(pubErr, err)
	}
	e.removeCheckOutput(task.ID)
	if err := e.dismissIssueItems(ctx, task.Repository, task.Issue, questionKind); err != nil {
		return errors.Join(pubErr, err)
	}
	return errors.Join(pubErr, e.sendLabelsNow(ctx, task.Repository, change))
}

// stopWorkersOf stops the Worker of the task, wakes the queue, and removes the worktree of the task.
func (e *Engine) stopWorkersOf(ctx context.Context, task store.Task) error {
	e.stop(task.ID)
	e.WakeQueue()
	worktree := runner.TaskDir(e.config.DataDir, task.Repository, task.Issue)
	if err := e.gitMu.LockContext(ctx); err != nil {
		return err
	}
	defer e.gitMu.Unlock()
	if _, err := os.Stat(worktree); errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	return runner.RemoveWorktree(ctx, e.config.DataDir, task.Repository, worktree)
}

// decline ends the task of the issue with the reason as a comment. An open pull request of the task gets a failed
// Mobius check and the reason as a comment, and then it closes (Mobius-rust#255). The branch stays.
func (e *Engine) decline(ctx context.Context, c caller, repository github.Repository, input declineInput) (string, error) {
	if input.N < 1 {
		return "", refuse("n must be 1 or more.")
	}
	if empty(input.Reason) {
		return "", refuse("reason must not be empty.")
	}
	task, err := e.workstreamTask(ctx, repository, c.repository, c.workstream, input.N)
	if err != nil {
		return "", err
	}
	if _, err := e.existingIssue(ctx, repository, input.N); err != nil {
		return "", err
	}
	reason, err := e.withMark(ctx, c, repository.FullName, input.Reason)
	if err != nil {
		return "", err
	}
	if err := e.postCommentOnce(ctx, repository, input.N, reason); err != nil {
		return "", err
	}
	if err := e.closeOpenPullRequest(ctx, repository, task, "Declined", input.Reason, reason); err != nil {
		return "", err
	}
	if err := e.endTask(ctx, repository, task); err != nil {
		return "", err
	}
	return fmt.Sprintf("Declined #%d.", input.N), nil
}

// closeOpenPullRequest sets a failed Mobius check with title and reason on the open pull request of the task, posts
// comment on it, and closes it. It does nothing for a task with no open pull request.
func (e *Engine) closeOpenPullRequest(ctx context.Context, repository github.Repository, task store.Task, title, reason, comment string) error {
	if !task.PullRequest.Valid {
		return nil
	}
	number := task.PullRequest.Int64
	pullRequest, err := repository.PullRequest(ctx, number)
	if err != nil {
		return err
	}
	if pullRequest.GetState() != "open" {
		return nil
	}
	if err := setCheckRun(ctx, repository, pullRequest.GetHead().GetSHA(), "completed", "failure", title, reason); err != nil {
		return err
	}
	if err := e.postCommentOnce(ctx, repository, number, comment); err != nil {
		return err
	}
	return repository.ClosePullRequest(ctx, number)
}

func checkCloseProject(ctx context.Context, q *store.Queries, c caller, repository github.Repository, number int64) (store.ListCopiedTreeRow, error) {
	tree, err := q.ListCopiedTree(ctx, store.ListCopiedTreeParams{Repository: c.repository, Number: c.workstream})
	if err != nil {
		return store.ListCopiedTreeRow{}, err
	}
	at := slices.IndexFunc(tree, func(row store.ListCopiedTreeRow) bool {
		return row.Number == number && strings.EqualFold(row.IssueRepository, repository.FullName)
	})
	if at < 0 || tree[at].Kind != projectKind {
		return store.ListCopiedTreeRow{}, refuse("%s#%d is not a Project of this Workstream.", repository.FullName, number)
	}
	project := tree[at]
	if project.State == "closed" {
		return store.ListCopiedTreeRow{}, refuse("%s#%d is already closed.", repository.FullName, number)
	}
	if project.Evergreen {
		return store.ListCopiedTreeRow{}, refuse("%s#%d is an evergreen Project. It has no end.", repository.FullName, number)
	}
	var open []string
	for _, row := range tree {
		if row.Parent.Valid && row.Parent.Int64 == project.ID && row.State == "open" {
			open = append(open, fmt.Sprintf("%s#%d %q", row.IssueRepository, row.Number, row.Title))
		}
	}
	if len(open) > 0 {
		return store.ListCopiedTreeRow{}, refuse("%s#%d has open sub-issues: %s.", repository.FullName, number, strings.Join(open, ", "))
	}
	recurring, err := q.ListProjectRecurringTasks(ctx, store.ListProjectRecurringTasksParams{
		Repository: c.repository,
		Workstream: c.workstream,
		Project:    sql.NullInt64{Int64: number, Valid: true},
	})
	if err != nil {
		return store.ListCopiedTreeRow{}, err
	}
	if len(recurring) > 0 {
		tasks := make([]string, len(recurring))
		for i, task := range recurring {
			tasks[i] = fmt.Sprintf("%d %q", task.ID, task.Text)
		}
		return store.ListCopiedTreeRow{}, refuse("%s#%d has recurring tasks: %s.", repository.FullName, number, strings.Join(tasks, ", "))
	}
	return project, nil
}

// closeProject posts the report on the Project input.N of the Workstream of c and closes it as completed. It refuses an
// issue that is not a Project of the Workstream, a Project with an open sub-issue, a Project with a recurring task, and
// an evergreen Project.
func (e *Engine) closeProject(ctx context.Context, c caller, repository github.Repository, input closeProjectInput) (string, error) {
	if input.N < 1 {
		return "", refuse("n must be 1 or more.")
	}
	if empty(input.Report) {
		return "", refuse("report must not be empty.")
	}
	if err := e.readTx(ctx, func(q *store.Queries) error {
		_, err := checkCloseProject(ctx, q, c, repository, input.N)
		return err
	}); err != nil {
		return "", err
	}
	report, err := e.withMark(ctx, c, repository.FullName, input.Report)
	if err != nil {
		return "", err
	}
	if err := e.postCommentOnce(ctx, repository, input.N, report); err != nil {
		return "", err
	}
	var changeID int64
	err = e.inTx(ctx, func(q *store.Queries) error {
		project, err := checkCloseProject(ctx, q, c, repository, input.N)
		if err != nil {
			return err
		}
		if _, err := q.SetIssueState(ctx, store.SetIssueStateParams{State: "closed", ID: project.ID}); err != nil {
			return err
		}
		changeID, err = addIssueChange(ctx, q, repository.FullName, input.N, project.ID, stateField)
		return err
	})
	if err != nil {
		return "", err
	}
	e.publish(Change{Workstreams: true})
	if err := e.sendNow(ctx, repository, changeID); err != nil {
		return "", err
	}
	return e.sentOrLater(ctx, changeID,
		fmt.Sprintf("Closed %s#%d.", repository.FullName, input.N),
		fmt.Sprintf("Mobius closes %s#%d on GitHub later.", repository.FullName, input.N),
	)
}

// closeTask closes a task issue of the Workstream that has no work left. The branch stays.
func (e *Engine) closeTask(ctx context.Context, c caller, repository github.Repository, input declineInput) (string, error) {
	if input.N < 1 {
		return "", refuse("n must be 1 or more.")
	}
	if empty(input.Reason) {
		return "", refuse("reason must not be empty.")
	}
	issue, err := e.existingIssue(ctx, repository, input.N)
	if err != nil {
		return "", err
	}
	workstream, known, err := e.copiedWorkstreamOf(ctx, c.repository, input.N, issue.GetRepositoryURL())
	if err != nil {
		return "", err
	}
	if !known || workstream != c.workstream || repository.FullName == c.repository && input.N == c.workstream {
		return "", refuse("#%d is not a task issue of this Workstream.", input.N)
	}
	task, err := e.queries.GetLiveTask(ctx, store.GetLiveTaskParams{Repository: repository.FullName, Issue: input.N})
	live := err == nil
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}
	if live && (task.WorkstreamRepository != c.repository || task.Workstream != c.workstream) {
		return "", refuse("#%d has no live task in this Workstream.", input.N)
	}
	reason, err := e.withMark(ctx, c, repository.FullName, input.Reason)
	if err != nil {
		return "", err
	}
	if err := e.postCommentOnce(ctx, repository, input.N, reason); err != nil {
		return "", err
	}
	if live {
		if err := e.closeOpenPullRequest(ctx, repository, task, "Closed", input.Reason, reason); err != nil {
			return "", err
		}
		if err := e.endTask(ctx, repository, task); err != nil {
			return "", err
		}
	}
	if err := e.clearStart(ctx, repository.FullName, input.N); err != nil {
		return "", err
	}
	ownWrite, err := addOwnWrite(ctx, e.queries, repository.FullName, input.N, stateField, "", closedChange)
	if err != nil {
		return "", err
	}
	closed, err := repository.CloseIssue(ctx, input.N, "not_planned")
	if err != nil {
		if delErr := e.queries.DeleteOwnWrite(ctx, ownWrite); delErr != nil {
			return "", errors.Join(err, delErr)
		}
		return "", err
	}
	if _, err := e.setCopiedIssueState(ctx, repository.FullName, input.N, "closed"); err != nil {
		return "", err
	}
	e.wakePoll()
	changes, err := e.labelChangeCount(ctx, repository.FullName)
	if err != nil {
		return "", err
	}
	if _, err := e.updateCopy(ctx, repository, closed, changes); err != nil {
		return "", err
	}
	e.publish(Change{Workstreams: true})
	return fmt.Sprintf("Closed #%d.", input.N), nil
}
