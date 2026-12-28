package engine

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"slices"
	"strings"
	"time"

	gh "github.com/google/go-github/v93/github"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/runner"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

// dispatchReady acts on the issues of repository with start_requested_at set, in the order of start_requested_at:
//   - A stopped task with a pull request continues (Mobius-rust#225, Mobius-rust#253). Each other issue with a live
//     task, also a task that waits for a human, clears its Start.
//   - An issue with no open Workstream, a closed issue, an issue with an open blocker, a Project, or an issue with
//     triage waits and keeps its Start.
//   - An issue with no live task continues its earlier task when the pull request of that task is still open.
//   - Each other issue gets a new task. A stopped task with no pull request ends first.
//
// The drain, the stop of a hard break of the CI, and the Start and Repairs switches hold each new dispatch and keep its
// Start columns.
func (e *Engine) dispatchReady(ctx context.Context, repository github.Repository) error {
	if e.draining() {
		return nil
	}
	stop, err := e.ciStop(ctx, repository.FullName)
	if err != nil {
		return err
	}
	e.stopMu.Lock()
	defer e.stopMu.Unlock()
	rows, err := e.queries.ListStartIssues(ctx, repository.FullName)
	if err != nil {
		return err
	}
	for _, row := range rows {
		if len(stop) > 0 && !stop[row.Number] {
			continue
		}
		task, err := e.queries.GetLiveTask(ctx, store.GetLiveTaskParams{Repository: repository.FullName, Issue: row.Number})
		live := err == nil
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		meta, err := parseMetadata(row.Metadata)
		if err != nil {
			return err
		}
		structural := slices.Contains(meta.Labels, bucketLabel) || slices.Contains(meta.Labels, workstreamLabel)
		switch {
		case live && task.State == "stopped" && task.PullRequest.Valid:
			if row.State != "open" || structural {
				continue
			}
			issue, ok, err := e.dispatchIssue(ctx, repository, row.Number)
			if err != nil || !ok {
				if err != nil {
					return err
				}
				continue
			}
			if err := e.resume(ctx, repository, issue, task, row.StartRequestedBy); err != nil {
				if skipFailedRead(err, repository.FullName, row.Number) {
					continue
				}
				return err
			}
			continue
		case live && task.State != "stopped":
			if err := e.clearStart(ctx, repository.FullName, row.Number); err != nil {
				return err
			}
			continue
		}
		if !row.Workstream.Valid || !row.WorkstreamRepository.Valid || !row.WorkstreamNumber.Valid || row.WorkstreamState.String != "open" {
			continue
		}
		pendingParent, err := e.queries.HasPendingIssueParent(ctx, store.HasPendingIssueParentParams{Repository: repository.FullName, Number: row.Number})
		if err != nil {
			return err
		}
		if pendingParent {
			_, ws, err := e.workstreamOf(ctx, repository, row.Number)
			if err != nil {
				skipFailedRead(readFailure{err}, repository.FullName, row.Number)
				continue
			}
			if ws == 0 {
				continue
			}
		}
		if row.State != "open" || row.Blocked || row.Kind == projectKind || row.Triage || structural {
			continue
		}
		if !live {
			earlier, found, err := e.endedTaskToContinue(ctx, repository, row.Number)
			if skipFailedRead(err, repository.FullName, row.Number) {
				continue
			}
			if err != nil {
				return err
			}
			if found {
				issue, ok, err := e.dispatchIssue(ctx, repository, row.Number)
				if err != nil || !ok {
					if err != nil {
						return err
					}
					continue
				}
				if err := e.continueEndedTask(ctx, repository, issue, earlier, row.StartRequestedBy); err != nil {
					if skipFailedRead(err, repository.FullName, row.Number) {
						continue
					}
					return err
				}
				continue
			}
		}
		off, err := e.holdStart(ctx, repository.FullName, row.Number)
		if err != nil {
			return err
		}
		if !off {
			off, err = e.holdRepairs(ctx, repository.FullName, row.Number)
			if err != nil {
				return err
			}
		}
		if off {
			continue
		}
		issue, ok, err := e.dispatchIssue(ctx, repository, row.Number)
		if err != nil || !ok {
			if err != nil {
				return err
			}
			continue
		}
		if live {
			change, err := e.endTaskRow(ctx, task.ID)
			if err != nil {
				return err
			}
			if err := e.sendLabelsNow(ctx, task.Repository, change); err != nil {
				return err
			}
			e.closeKept(task.ID)
			e.publish(Change{Workstreams: true})
		}
		if err := e.dispatch(ctx, repository, issue, row.WorkstreamRepository.String, row.WorkstreamNumber.Int64, row.StartRequestedBy); err != nil {
			return err
		}
	}
	return nil
}

// readFailure marks the error of a GitHub read of one issue, so that dispatchReady skips only that issue.
type readFailure struct{ error }

func (f readFailure) Unwrap() error { return f.error }

// skipFailedRead logs err and tells true when err is a readFailure.
func skipFailedRead(err error, repository string, number int64) bool {
	var failure readFailure
	if !errors.As(err, &failure) {
		return false
	}
	log.Printf("read GitHub for the dispatch of %s#%d: %v", repository, number, err)
	return true
}

// dispatchSteps runs dispatchReady and then startAutopilot. It holds dispatchMu, so the dispatch loop does not dispatch
// an issue that startAutopilot is about to dispatch.
func (e *Engine) dispatchSteps(ctx context.Context, repository github.Repository) error {
	e.dispatchMu.Lock()
	defer e.dispatchMu.Unlock()
	if err := e.dispatchReady(ctx, repository); err != nil {
		return err
	}
	return e.startAutopilot(ctx, repository)
}

// dispatchAll runs dispatchReady for each repository. A failed repository does not stop the next one.
func (e *Engine) dispatchAll(ctx context.Context) {
	for _, repository := range e.github.Repositories() {
		e.copyStepsMu.Lock()
		e.dispatchMu.Lock()
		err := e.dispatchReady(ctx, repository)
		e.dispatchMu.Unlock()
		e.copyStepsMu.Unlock()
		if err != nil {
			log.Printf("dispatch the ready issues of %s: %v", repository.FullName, err)
		}
	}
}

// dispatchBlockedByClosed runs the dispatch step again for each other repository that has an open issue that a closed
// issue of issues blocks. The poll of that repository can come before the poll that read the close.
func (e *Engine) dispatchBlockedByClosed(ctx context.Context, polled github.Repository, issues []*gh.Issue) {
	blocked := map[string]bool{}
	for _, issue := range issues {
		if issue.IsPullRequest() || issue.GetState() != "closed" {
			continue
		}
		repositories, err := e.queries.ListRepositoriesBlockedByIssue(ctx, store.ListRepositoriesBlockedByIssueParams{Repository: polled.FullName, Number: int64(issue.GetNumber())})
		if err != nil {
			log.Printf("read the issues that %s#%d blocks: %v", polled.FullName, issue.GetNumber(), err)
			continue
		}
		for _, repository := range repositories {
			blocked[strings.ToLower(repository)] = true
		}
	}
	for _, repository := range e.github.Repositories() {
		if !blocked[strings.ToLower(repository.FullName)] || strings.EqualFold(repository.FullName, polled.FullName) {
			continue
		}
		e.copyStepsMu.Lock()
		err := e.dispatchSteps(ctx, repository)
		e.copyStepsMu.Unlock()
		if err != nil {
			log.Printf("dispatch the issues of %s after the close of a blocker: %v", repository.FullName, err)
		}
	}
}

// wakePoll makes the poll run now.
func (e *Engine) wakePoll() {
	select {
	case e.pollWake <- struct{}{}:
	default:
	}
}

// wakeDispatch makes the dispatch loop run now.
func (e *Engine) wakeDispatch() {
	select {
	case e.dispatchWake <- struct{}{}:
	default:
	}
}

// dispatchIssue reads the issue number from GitHub when dispatchReady acts on it, refuses pull requests and
// structural issues, and stores a non-open state in the row so later polls skip it with no GitHub call. A failed
// GitHub read gives no issue and no error, so dispatchReady skips only this issue and the Start stays.
func (e *Engine) dispatchIssue(ctx context.Context, repository github.Repository, number int64) (*gh.Issue, bool, error) {
	issue, err := repository.Issue(ctx, number)
	if err != nil {
		log.Printf("read %s#%d for the dispatch: %v", repository.FullName, number, err)
		return nil, false, nil
	}
	if issue == nil || issue.IsPullRequest() || hasLabel(issue, bucketLabel) || hasLabel(issue, workstreamLabel) {
		return nil, false, nil
	}
	if issue.GetState() != "open" {
		e.copyWrite.Lock()
		changed, err := e.setCopiedIssueState(ctx, repository.FullName, number, issue.GetState())
		e.copyWrite.Unlock()
		if err != nil {
			return nil, false, err
		}
		if changed > 0 {
			e.publish(Change{Workstreams: true})
		}
		return nil, false, nil
	}
	return issue, true, nil
}

// dispatch adds a task for the issue in the Workstream, clears its Start columns in the same transaction, and adds a
// dispatch event for the Lead.
func (e *Engine) dispatch(ctx context.Context, repository github.Repository, issue *gh.Issue, workstreamRepository string, workstream int64, actor string) error {
	issue, err := e.withRowText(ctx, repository.FullName, issue)
	if err != nil {
		return err
	}
	number := int64(issue.GetNumber())
	var change int64
	e.copyWrite.Lock()
	err = e.inTx(ctx, func(q *store.Queries) error {
		if _, err := q.AddTask(ctx, store.AddTaskParams{Repository: repository.FullName, Issue: number, WorkstreamRepository: workstreamRepository, Workstream: workstream, DispatchedAt: now()}); err != nil {
			return err
		}
		if _, err := q.ClearIssueStart(ctx, store.ClearIssueStartParams{Repository: repository.FullName, Number: number}); err != nil {
			return err
		}
		var err error
		change, err = addStateLabelsChange(ctx, q, repository.FullName, number)
		return err
	})
	e.copyWrite.Unlock()
	if err != nil {
		return err
	}
	e.publish(Change{Workstreams: true})
	if err := e.sendNow(ctx, repository, change); err != nil {
		return err
	}
	text := eventText(time.Now(), "dispatch of", eventRef(workstreamRepository, repository.FullName, number), issue, actor, issue.GetBody())
	_, issueLink := eventName(workstreamRepository, repository.FullName, number, issue.GetTitle(), taskLink)
	return e.addLeadEvent(ctx, workstreamRepository, workstream, repository.FullName, sql.NullInt64{Int64: number, Valid: true}, "dispatch", text, issueLink)
}

// issueLink gives the GitHub URL of the issue, or an empty text for the issue 0 of a session with no Workstream.
func issueLink(repository string, number int64) string {
	if number == 0 {
		return ""
	}
	return fmt.Sprintf("https://github.com/%s/issues/%d", repository, number)
}

func pullRequestLink(repository string, number int64) string {
	return fmt.Sprintf("https://github.com/%s/pull/%d", repository, number)
}

// lastEvent gives the last event of kind with label in events, or nil when events has no such event.
func lastEvent(events []*gh.IssueEvent, kind, label string) *gh.IssueEvent {
	for _, event := range slices.Backward(events) {
		if event.GetEvent() == kind && event.GetLabel().GetName() == label {
			return event
		}
	}
	return nil
}

// commentEvents acts on the new comments of the issue of a live task: a new comment that is an event resets the
// counters of the task and goes to the Lead. It also continues a task in needs_human, as the author of the newest such
// comment, when that comment is newer than the move of the task to needs_human. When the newest such comment is newer
// than the question (questionTime), it answers the question: mobius:question goes away.
// Each such comment gets the reaction of an agent that gets it. For an issue with no live task, see commentsWithoutTask.
func (e *Engine) commentEvents(ctx context.Context, repository github.Repository, issue *gh.Issue, comments []*gh.IssueComment) error {
	number := int64(issue.GetNumber())
	task, err := e.queries.GetLiveTask(ctx, store.GetLiveTaskParams{Repository: repository.FullName, Issue: number})
	if errors.Is(err, sql.ErrNoRows) {
		return e.commentsWithoutTask(ctx, repository, issue, comments)
	}
	if err != nil {
		return err
	}
	replies, answered, err := e.newComments(ctx, repository, number, task, comments)
	if err != nil {
		return err
	}
	var questionsSection string
	var askedAt time.Time
	if answered {
		asked, err := e.hasOpenQuestion(ctx, repository.FullName, number)
		if err != nil {
			return err
		}
		if asked {
			if questionsSection, askedAt, err = e.openQuestionSection(ctx, repository, number, comments); err != nil {
				return err
			}
			if err := e.answerQuestions(ctx, repository, number, comments, replies); err != nil {
				return err
			}
			if err := e.closeQuestionItems(ctx, repository.FullName, number); err != nil {
				return err
			}
			if err := e.releaseEvents(ctx, task.WorkstreamRepository, task.Workstream); err != nil {
				return err
			}
		}
	}
	if task.State == "asked" || task.State == "answered" {
		if err := acknowledge(ctx, repository, replies); err != nil {
			return err
		}
		if answered && task.State == "asked" {
			return e.answerAsked(ctx, repository, issue, task)
		}
		return nil
	}
	if task.State == "needs_human" && len(replies) > 0 {
		newest := replies[0]
		for _, reply := range replies {
			if reply.GetCreatedAt().After(newest.GetCreatedAt().Time) {
				newest = reply
			}
		}
		var since time.Time
		if task.NeedsHumanAt.Valid {
			if since, err = time.Parse(time.RFC3339Nano, task.NeedsHumanAt.String); err != nil {
				return err
			}
		}
		if newest.GetCreatedAt().After(since) {
			if err := e.resumeNeedsHuman(ctx, repository, issue, task, newest.GetUser().GetLogin()); err != nil {
				return err
			}
			if task, err = e.queries.GetLiveTask(ctx, store.GetLiveTaskParams{Repository: repository.FullName, Issue: number}); err != nil {
				return err
			}
		}
	}
	return e.commentEventsOf(ctx, repository, task, issue, replies, questionsSection, askedAt)
}

// answerAsked acts on the reply of a trusted user to the question of the task in asked. With Autopilot on, the task
// waits in answered for a free slot. Else the task dispatches again at once. During the stop of a hard break of the CI,
// the task of another issue than a CI task waits in answered in both cases. So does each task while the Start switch
// is off.
func (e *Engine) answerAsked(ctx context.Context, repository github.Repository, issue *gh.Issue, task store.Task) error {
	level, err := e.workstreamLevel(ctx, task.WorkstreamRepository, task.Workstream)
	if err != nil {
		return err
	}
	stop, err := e.ciStop(ctx, repository.FullName)
	if err != nil {
		return err
	}
	off, err := e.holdStart(ctx, repository.FullName, task.Issue)
	if err != nil {
		return err
	}
	if !off {
		off, err = e.holdRepairs(ctx, repository.FullName, task.Issue)
		if err != nil {
			return err
		}
	}
	if startsTasks(level) || len(stop) > 0 && !stop[task.Issue] || off {
		_, err := e.setTaskState(ctx, store.SetTaskStateParams{State: "answered", ID: task.ID, FromState: "asked"})
		return err
	}
	return e.dispatchAnswer(ctx, repository, issue, task)
}

// answerQuestions stores the bodies of the comments of replies that are newer than the question, with no role mark and
// separated by a blank line, as the answer of each open question item of the issue. comments are the comments that
// questionAskedAt reads.
func (e *Engine) answerQuestions(ctx context.Context, repository github.Repository, number int64, comments, replies []*gh.IssueComment) error {
	items, err := e.openIssueItems(ctx, repository.FullName, number, questionKind)
	if err != nil {
		return err
	}
	for _, item := range items {
		asked, err := e.questionAskedAt(ctx, repository, item, comments)
		if err != nil {
			return err
		}
		var answers []string
		for _, reply := range replies {
			if reply.GetCreatedAt().After(asked) {
				answers = append(answers, runner.WithoutMark(reply.GetBody()))
			}
		}
		if len(answers) == 0 {
			continue
		}
		if err := e.queries.SetInboxItemAnswer(ctx, store.SetInboxItemAnswerParams{Answer: strings.Join(answers, "\n\n"), ID: item.ID}); err != nil {
			return err
		}
	}
	return nil
}

// chatAnswerPrefix starts the comment that closeQuestionTool posts, and the chat answer in the dispatch event.
const chatAnswerPrefix = "The Owner answered in the Lead chat:"

// questionAskedAt gives the time of the question of the Inbox item: the created_at of its question comment on GitHub.
// The item has no time of GitHub while the send of the comment waits, or after a person deleted the comment. The time
// of the item is then the time of the question. comments are the comments that Mobius already read. When the question
// comment is not in them, the function reads the comments of the issue.
func (e *Engine) questionAskedAt(ctx context.Context, repository github.Repository, item store.InboxItem, comments []*gh.IssueComment) (time.Time, error) {
	var metadata struct {
		GitHub struct {
			Question int64 `json:"question"`
		} `json:"github"`
	}
	if err := json.Unmarshal([]byte(item.Metadata), &metadata); err != nil {
		return time.Time{}, err
	}
	if id := metadata.GitHub.Question; id != 0 {
		byID := func(comment *gh.IssueComment) bool { return comment.GetID() == id }
		if !slices.ContainsFunc(comments, byID) {
			var err error
			if comments, err = repository.Comments(ctx, item.Issue); err != nil {
				return time.Time{}, err
			}
		}
		if i := slices.IndexFunc(comments, byID); i >= 0 {
			return comments[i].GetCreatedAt().Time, nil
		}
	}
	return time.Parse(time.RFC3339Nano, item.Time)
}

// questionTime gives the time of the newest question Inbox item of the issue number, also a dismissed one (see
// questionAskedAt), or the zero time. ask adds this item with the outgoing change of its question comment, so the item
// has a time also while the send of the comment waits.
func (e *Engine) questionTime(ctx context.Context, repository github.Repository, number int64, comments []*gh.IssueComment) (time.Time, error) {
	item, err := e.queries.GetNewestInboxItem(ctx, store.GetNewestInboxItemParams{Repository: repository.FullName, Issue: number, Kind: questionKind})
	if errors.Is(err, sql.ErrNoRows) {
		return time.Time{}, nil
	}
	if err != nil {
		return time.Time{}, err
	}
	return e.questionAskedAt(ctx, repository, item, comments)
}

// answerReplies returns the comments of a trusted user after the question of the Mobius App on the issue number, the
// comments that dispatchAnswer puts in the dispatch event. It also returns the time of that question (questionTime).
func (e *Engine) answerReplies(ctx context.Context, repository github.Repository, number int64, comments []*gh.IssueComment) ([]*gh.IssueComment, time.Time, error) {
	askedAt, err := e.questionTime(ctx, repository, number, comments)
	if err != nil {
		return nil, time.Time{}, err
	}
	var replies []*gh.IssueComment
	for _, comment := range comments {
		if !comment.GetCreatedAt().After(askedAt) {
			continue
		}
		isEvent, err := e.commentIsEvent(ctx, repository, comment)
		if err != nil {
			return nil, time.Time{}, err
		}
		if isEvent {
			replies = append(replies, comment)
		}
	}
	return replies, askedAt, nil
}

// dispatchAnswer dispatches the task in asked or answered again. The dispatch event has the body of the issue and each
// comment of a trusted user after the question (questionTime). It also has the answer that closeQuestion stored in the
// newest question item of the issue, also a dismissed one. The event keeps the newest reply of a trusted user as its comment.
func (e *Engine) dispatchAnswer(ctx context.Context, repository github.Repository, issue *gh.Issue, task store.Task) error {
	issue, err := e.withRowText(ctx, repository.FullName, issue)
	if err != nil {
		return err
	}
	comments, err := repository.Comments(ctx, task.Issue)
	if err != nil {
		return err
	}
	trusted, _, err := e.answerReplies(ctx, repository, task.Issue, comments)
	if err != nil {
		return err
	}
	var actor string
	var newest commentRef
	var newestAt time.Time
	var replies strings.Builder
	for _, comment := range comments {
		if !slices.Contains(trusted, comment) {
			continue
		}
		actor = comment.GetUser().GetLogin()
		replies.WriteString("\n\n" + eventText(comment.GetCreatedAt().Time, "reply on", taskEventRef(task, task.Issue), issue, actor, comment.GetBody()))
		if !comment.GetCreatedAt().Before(newestAt) {
			newest, newestAt = commentRef{id: comment.GetID()}, comment.GetCreatedAt().Time
		}
	}
	item, err := e.queries.GetNewestInboxItem(ctx, store.GetNewestInboxItemParams{Repository: repository.FullName, Issue: task.Issue, Kind: questionKind})
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if item.AnsweredInChat == 1 {
		if actor == "" {
			actor = appLogin(repository.AppSlug)
		}
		replies.WriteString("\n\n" + chatAnswerPrefix + "\n\n" + quote(item.Answer))
	}
	text := eventText(time.Now(), "answer of", taskEventRef(task, task.Issue), issue, actor, issue.GetBody()) + replies.String()
	if len(trusted) > 0 {
		section, err := askQuestionsSection(item.Questions)
		if err != nil {
			return err
		}
		text += section
	}
	_, err = e.redispatch(ctx, issue, task, text, newest)
	return err
}

// commentsWithoutTask acts on the new comments of an issue with no live task. Mobius does not act on a comment on a
// closed issue. Any other issue goes to workstreamCommentEvents.
func (e *Engine) commentsWithoutTask(ctx context.Context, repository github.Repository, issue *gh.Issue, comments []*gh.IssueComment) error {
	events, answered, err := e.replies(ctx, repository, int64(issue.GetNumber()), comments)
	if err != nil {
		return err
	}
	if len(events) == 0 {
		return nil
	}
	if issue.GetState() != "open" {
		fresh, err := repository.Issue(ctx, int64(issue.GetNumber()))
		if err != nil {
			return err
		}
		if fresh != nil && fresh.GetState() == "open" {
			issue = fresh
		} else {
			return e.declineComments(ctx, repository, int64(issue.GetNumber()), events, closedIssueReply)
		}
	}
	return e.workstreamCommentEvents(ctx, repository, issue, comments, events, answered)
}

// workstreamCommentEvents adds a comment event for the Lead for each comment of events on an open Workstream issue, or
// on an open issue below a Workstream, that has no live task. The event of the Workstream issue has no issue. An issue
// in no Workstream with the triage state goes to retriage. Mobius does not act on a comment on another issue in no
// Workstream. When answered is true, a comment on the Workstream issue answers its question: mobius:question goes
// away. events are comments of comments.
func (e *Engine) workstreamCommentEvents(ctx context.Context, repository github.Repository, issue *gh.Issue, comments, events []*gh.IssueComment, answered bool) error {
	number := int64(issue.GetNumber())
	workstreamRepository, workstream, err := e.commentWorkstream(ctx, repository, issue)
	if err != nil {
		return err
	}
	if workstream == 0 {
		triaging, err := e.triaging(ctx, repository, issue)
		if err != nil {
			return err
		}
		if triaging {
			return e.retriage(ctx, repository, issue, events)
		}
		return e.declineComments(ctx, repository, number, events, noWorkstreamReply)
	}
	if err := acknowledge(ctx, repository, events); err != nil {
		return err
	}
	var questionsSection string
	var askedAt time.Time
	if answered && workstreamRepository == repository.FullName && workstream == number {
		asked, err := e.hasOpenQuestion(ctx, repository.FullName, number)
		if err != nil {
			return err
		}
		if asked {
			if questionsSection, askedAt, err = e.openQuestionSection(ctx, repository, number, comments); err != nil {
				return err
			}
			if err := e.answerQuestions(ctx, repository, number, comments, events); err != nil {
				return err
			}
			if err := e.closeQuestionItems(ctx, repository.FullName, number); err != nil {
				return err
			}
			if err := e.releaseEvents(ctx, workstreamRepository, workstream); err != nil {
				return err
			}
		}
	}
	eventIssue := sql.NullInt64{Int64: number, Valid: workstreamRepository != repository.FullName || workstream != number}
	eventRepository := ""
	if eventIssue.Valid {
		eventRepository = repository.FullName
	}
	for _, comment := range events {
		text := eventText(comment.GetCreatedAt().Time, "comment on", eventRef(workstreamRepository, repository.FullName, number), issue, comment.GetUser().GetLogin(), comment.GetBody())
		if questionsSection != "" && comment.GetCreatedAt().After(askedAt) {
			text += questionsSection
		}
		link := taskLink
		if !eventIssue.Valid {
			link = workstreamLink
		}
		_, issueLink := eventName(workstreamRepository, repository.FullName, number, issue.GetTitle(), link)
		if err := e.addCommentLeadEvent(ctx, workstreamRepository, workstream, eventRepository, eventIssue, "comment", text, commentRef{id: comment.GetID()}, issueLink); err != nil {
			return err
		}
	}
	return nil
}

// commentWorkstream gives the repository and the number of the open Workstream of the issue, or the number 0 when the
// issue is in no open Workstream. It reads the local copy of the Workstream tree first.
func (e *Engine) commentWorkstream(ctx context.Context, repository github.Repository, issue *gh.Issue) (string, int64, error) {
	number := int64(issue.GetNumber())
	if hasLabel(issue, workstreamLabel) {
		return repository.FullName, number, nil
	}
	workstream, ok, err := e.copiedWorkstreamOf(ctx, repository.FullName, number, issue.GetRepositoryURL())
	if err != nil || ok {
		return repository.FullName, workstream, err
	}
	workstreamRepository, workstream, err := e.workstreamOf(ctx, repository, number)
	if err != nil || workstream == 0 {
		return "", 0, err
	}
	source, err := e.repository(workstreamRepository)
	if err != nil {
		return "", 0, err
	}
	open, err := source.Issue(ctx, workstream)
	if err != nil || open.GetState() != "open" {
		return "", 0, err
	}
	return workstreamRepository, workstream, nil
}

// pullRequestComments acts on the new comments of the pull request of a live task: a new comment or review comment of
// a trusted user resets the counters of the task. A comment goes to the Lead or to the Judge, never to both
// (Mobius-rust#274). The Judge takes the new comments when the task is in checks, approval, ready_for_review, reviewed or needs_human,
// also the comments from a round before that state. A stopped or dispatched task waits for a human or the Lead, so
// each new comment that is an event, and each new review comment of a trusted user in an open thread, goes to the
// Lead and becomes the last item of the Judge.
//
// Each conversation comment that is an event, and each review comment of a trusted user, gets a reaction. A comment of a
// live task gets the reaction of an agent that gets it, in every state of the task: the Lead gets a conversation comment
// of a stopped or dispatched task, and the Judge gets the other comments after the round of the task. The Judge gets a
// review comment only when its thread is open. Mobius does not act on a comment on a pull request with no live task.
func (e *Engine) pullRequestComments(ctx context.Context, repository github.Repository, pullRequest *gh.Issue, comments []*gh.IssueComment, reviewComments []*gh.PullRequestComment) error {
	number := int64(pullRequest.GetNumber())
	task, err := e.queries.GetLiveTaskByPullRequest(ctx, store.GetLiveTaskByPullRequestParams{
		Repository:  repository.FullName,
		PullRequest: sql.NullInt64{Int64: number, Valid: true},
	})
	if errors.Is(err, sql.ErrNoRows) {
		return e.declineOnPullRequest(ctx, repository, number, comments, reviewComments)
	}
	if err != nil {
		return err
	}
	for _, comment := range reviewComments {
		if e.trustedUser(comment.GetUser().GetLogin()) {
			if err := e.queries.ResetTaskCounters(ctx, task.ID); err != nil {
				return err
			}
			break
		}
	}
	state := e.pull(repository, number)
	for _, comment := range comments {
		state.conversation[comment.GetID()] = comment
	}
	open, err := e.answerReviewComments(ctx, repository, number, reviewComments)
	if err != nil {
		return err
	}
	replies, _, err := e.newComments(ctx, repository, number, task, comments)
	if err != nil {
		return err
	}
	if task.State != "stopped" && task.State != "dispatched" || len(replies)+len(open) == 0 {
		if err := acknowledge(ctx, repository, replies); err != nil {
			return err
		}
		return acknowledgeReviewComments(ctx, repository, open)
	}
	var newest time.Time
	for _, comment := range replies {
		newest = laterOf(newest, comment.GetCreatedAt().Time)
	}
	for _, comment := range open {
		newest = laterOf(newest, comment.GetCreatedAt().Time)
	}
	if err := e.queries.SetJudgedAt(ctx, store.SetJudgedAtParams{
		JudgedAt: sql.NullString{String: newest.UTC().Format(time.RFC3339Nano), Valid: true},
		ID:       task.ID,
	}); err != nil {
		return err
	}
	if err := acknowledgeReviewComments(ctx, repository, open); err != nil {
		return err
	}
	for _, comment := range open {
		if err := e.addCommentEvent(ctx, task, pullRequest, commentRef{comment.GetID(), true}, comment.GetCreatedAt().Time, "review comment on", comment.GetUser().GetLogin(), comment.GetBody(), ""); err != nil {
			return err
		}
	}
	return e.commentEventsOf(ctx, repository, task, pullRequest, replies, "", time.Time{})
}

func laterOf(a, b time.Time) time.Time {
	if b.After(a) {
		return b
	}
	return a
}

// declineOnPullRequest declines each conversation comment that is an event, and each review comment of a trusted user,
// on the pull request number with no live task.
func (e *Engine) declineOnPullRequest(ctx context.Context, repository github.Repository, number int64, comments []*gh.IssueComment, reviewComments []*gh.PullRequestComment) error {
	events, _, err := e.replies(ctx, repository, number, comments)
	if err != nil {
		return err
	}
	if err := e.declineComments(ctx, repository, number, events, noTaskReply); err != nil {
		return err
	}
	for _, comment := range reviewComments {
		if !e.trustedUser(comment.GetUser().GetLogin()) {
			continue
		}
		if err := e.declineReviewComment(ctx, repository, number, comment, noTaskReply); err != nil {
			return err
		}
	}
	return nil
}

// newComments resets the counters of the task when comments have a comment that is an event. It gives the comments
// that are events, and true when the newest of them is newer than the question (questionTime).
func (e *Engine) newComments(ctx context.Context, repository github.Repository, number int64, task store.Task, comments []*gh.IssueComment) ([]*gh.IssueComment, bool, error) {
	replies, answered, err := e.replies(ctx, repository, number, comments)
	if err != nil {
		return nil, false, err
	}
	if len(replies) > 0 {
		if err := e.queries.ResetTaskCounters(ctx, task.ID); err != nil {
			return nil, false, err
		}
	}
	return replies, answered, nil
}

// commentEventsOf adds a comment event for the Lead for each comment on the issue or the pull request of the task, and
// the reaction of an agent that gets the comment. The event gives the state of the task, so the Lead can tell the Owner
// the next step.
func (e *Engine) commentEventsOf(ctx context.Context, repository github.Repository, task store.Task, issue *gh.Issue, comments []*gh.IssueComment, questionsSection string, askedAt time.Time) error {
	if err := acknowledge(ctx, repository, comments); err != nil {
		return err
	}
	for _, comment := range comments {
		extra := ""
		if questionsSection != "" && comment.GetCreatedAt().After(askedAt) {
			extra = questionsSection
		}
		if err := e.addCommentEvent(ctx, task, issue, commentRef{id: comment.GetID()}, comment.GetCreatedAt().Time, "comment on", comment.GetUser().GetLogin(), comment.GetBody(), extra); err != nil {
			return err
		}
	}
	return nil
}

// addCommentEvent adds a comment event for the Lead of the Workstream of the task. what tells the kind of comment.
func (e *Engine) addCommentEvent(ctx context.Context, task store.Task, issue *gh.Issue, comment commentRef, at time.Time, what, author, body, extra string) error {
	text := eventText(at, what, taskEventRef(task, int64(issue.GetNumber())), issue, author, body) + extra + fmt.Sprintf("\n\nThe state of the task of %s is %s.", taskEventRef(task, task.Issue), task.State)
	link := taskLink
	if int64(issue.GetNumber()) != task.Issue {
		link = pullLink
	}
	_, issueLink := eventName(task.WorkstreamRepository, task.Repository, int64(issue.GetNumber()), issue.GetTitle(), link)
	return e.addCommentLeadEvent(ctx, task.WorkstreamRepository, task.Workstream, task.Repository, sql.NullInt64{Int64: task.Issue, Valid: true}, "comment", text, comment, issueLink)
}

// openQuestionSection returns the questions section and the question time of the newest open question Inbox item of the
// issue number of repository, or an empty text when the item has fewer than 2 questions.
func (e *Engine) openQuestionSection(ctx context.Context, repository github.Repository, number int64, comments []*gh.IssueComment) (string, time.Time, error) {
	items, err := e.openIssueItems(ctx, repository.FullName, number, questionKind)
	if err != nil || len(items) == 0 {
		return "", time.Time{}, err
	}
	item := items[len(items)-1]
	section, err := askQuestionsSection(item.Questions)
	if err != nil || section == "" {
		return "", time.Time{}, err
	}
	askedAt, err := e.questionAskedAt(ctx, repository, item, comments)
	if err != nil {
		return "", time.Time{}, err
	}
	return section, askedAt, nil
}

// askQuestionsSection gives the section that lists each question of an ask with 2 or more questions, and tells the
// Lead to ask again each question that the reply does not answer. It gives an empty text for no questions or 1
// question.
func askQuestionsSection(stored string) (string, error) {
	if stored == "" {
		return "", nil
	}
	var questions []Question
	if err := json.Unmarshal([]byte(stored), &questions); err != nil {
		return "", err
	}
	if len(questions) < 2 {
		return "", nil
	}
	var section strings.Builder
	section.WriteString("\n\n## Questions of the ask\n")
	for i, question := range questions {
		fmt.Fprintf(&section, "\n%d. %s", i+1, strings.TrimSpace(question.Text))
	}
	section.WriteString("\n\nAsk again each question that the reply does not answer, in one `ask`.")
	return section.String(), nil
}

// trustedUser tells if login is a trusted user.
func (e *Engine) trustedUser(login string) bool {
	return slices.ContainsFunc(e.config.TrustedUsers, func(user string) bool { return strings.EqualFold(user, login) })
}

// replies gives the comments that are events, and true when the newest of them is newer than the question of the Mobius
// App on the issue number (questionTime).
func (e *Engine) replies(ctx context.Context, repository github.Repository, number int64, comments []*gh.IssueComment) ([]*gh.IssueComment, bool, error) {
	askedAt, err := e.questionTime(ctx, repository, number, comments)
	if err != nil {
		return nil, false, err
	}
	var repliedAt time.Time
	var replies []*gh.IssueComment
	for _, comment := range comments {
		isEvent, err := e.commentIsEvent(ctx, repository, comment)
		if err != nil {
			return nil, false, err
		}
		if isEvent {
			replies = append(replies, comment)
			if createdAt := comment.GetCreatedAt().Time; createdAt.After(repliedAt) {
				repliedAt = createdAt
			}
		}
	}
	return replies, len(replies) > 0 && repliedAt.After(askedAt), nil
}

// commentIsEvent tells if the comment is an event for the Lead: a comment of a trusted user. A comment of the Lead
// session has a trusted user as its author and the Mobius App in performed_via_github_app, so it is no event. An
// answer of the Owner from the app has the same marks, and its id is in $.github.answers of an Inbox item of the issue.
func (e *Engine) commentIsEvent(ctx context.Context, repository github.Repository, comment *gh.IssueComment) (bool, error) {
	if !e.trustedUser(comment.GetUser().GetLogin()) {
		return false, nil
	}
	if comment.GetPerformedViaGithubApp().GetSlug() != repository.AppSlug {
		return true, nil
	}
	return e.queries.IsAnswerComment(ctx, store.IsAnswerCommentParams{Repository: repository.FullName, Issue: issueCommentNumber(comment), Comment: comment.GetID()})
}

// ask posts the question text on the issue of a live task of the Workstream or on the Workstream issue, and adds an
// Inbox item that replaces the stopped item of the issue. The send of the state labels then adds mobius:question. The
// reply comes later as a comment event. A dispatched task moves to asked and frees its Autopilot slot, and the reply
// dispatches it again.
func (e *Engine) ask(ctx context.Context, c caller, repository github.Repository, input taskAskInput) (string, error) {
	if input.N < 1 {
		return "", refuse("n must be 1 or more.")
	}
	if err := refuseQuestions(input.Text, input.Questions); err != nil {
		return "", err
	}
	comment, questions, err := questionsComment(input.askInput)
	if err != nil {
		return "", err
	}
	if comment, err = e.withMark(ctx, c, repository.FullName, comment); err != nil {
		return "", err
	}
	var task store.Task
	if repository.FullName != c.repository || input.N != c.workstream {
		var err error
		if task, err = e.workstreamTask(ctx, repository, c.repository, c.workstream, input.N); err != nil {
			return "", err
		}
	}
	issue, err := e.existingIssue(ctx, repository, input.N)
	if err != nil {
		return "", err
	}
	replaced, err := e.openIssueItems(ctx, repository.FullName, input.N, questionKind)
	if err != nil {
		return "", err
	}
	var asked store.InboxItem
	var message store.ChatMessage
	var change, labels int64
	var dismissed []store.InboxItem
	err = e.inTx(ctx, func(q *store.Queries) error {
		for _, item := range replaced {
			dismissedItem, err := q.DismissInboxItem(ctx, store.DismissInboxItemParams{DismissedAt: sql.NullString{String: now(), Valid: true}, ID: item.ID})
			if err != nil {
				return err
			}
			dismissed = append(dismissed, dismissedItem)
		}
		var err error
		if change, err = e.addOutgoingChange(ctx, q, repository.FullName, input.N, 0, questionField, comment); err != nil {
			return err
		}
		asked, message, err = e.storeQuestion(ctx, q, store.AddInboxItemParams{
			Kind:                 questionKind,
			Organization:         repository.Owner(),
			Repository:           repository.FullName,
			WorkstreamRepository: c.repository,
			Workstream:           c.workstream,
			Issue:                input.N,
			Title:                issue.GetTitle(),
			Reason:               "The Lead asks a question",
			Text:                 input.Text,
			Questions:            questions,
			Link:                 issue.GetHTMLURL(),
		})
		if err != nil {
			return err
		}
		labels, err = addStateLabelsChange(ctx, q, repository.FullName, input.N)
		return err
	})
	if err != nil {
		return "", err
	}
	for _, item := range dismissed {
		e.publish(Change{Inbox: &item})
	}
	if err := e.announceQuestion(ctx, asked, message); err != nil {
		return "", err
	}
	if err := e.sendNow(ctx, repository, change); err != nil {
		return "", err
	}
	if err := e.sendNow(ctx, repository, labels); err != nil {
		return "", err
	}
	if err := e.dismissIssueItems(ctx, repository.FullName, input.N, stoppedKind); err != nil {
		return "", err
	}
	if task.State == "dispatched" {
		if _, err := e.setTaskState(ctx, store.SetTaskStateParams{State: "asked", ID: task.ID, FromState: "dispatched"}); err != nil {
			return "", err
		}
	}
	result := fmt.Sprintf("Asked on #%d.", input.N)
	for _, item := range replaced {
		result += fmt.Sprintf(" This question replaced the open question \"%s\".", firstLine(item.Text))
	}
	return result, nil
}

// firstLine gives the first line of text that is not empty, with no space around it.
func firstLine(text string) string {
	for line := range strings.Lines(text) {
		if line = strings.TrimSpace(line); line != "" {
			return line
		}
	}
	return ""
}

// refuseQuestions refuses an empty text, a question with no text, a question with fewer than 2 options, and an option
// with no title.
func refuseQuestions(text string, questions []Question) error {
	if empty(text) {
		return refuse("text must not be empty.")
	}
	for _, question := range questions {
		if empty(question.Text) {
			return refuse("The text of a question must not be empty.")
		}
		if len(question.Options) < 2 {
			return refuse("A question needs 2 options or more.")
		}
		for _, option := range question.Options {
			if empty(option.Title) {
				return refuse("The title of an option must not be empty.")
			}
		}
	}
	return nil
}

// questionsComment gives the comment of ask and the JSON of the questions for the Inbox item. The JSON is empty for a
// call with no questions.
func questionsComment(input askInput) (string, string, error) {
	stored, err := questionsJSON(input.Questions)
	if err != nil || stored == "" {
		return input.Text, "", err
	}
	var comment strings.Builder
	comment.WriteString(input.Text)
	for i, question := range input.Questions {
		selection := "Select one."
		if question.Multiple {
			selection = "Select one or more."
		}
		fmt.Fprintf(&comment, "\n\n**%d. %s** %s\n", i+1, question.Text, selection)
		for j, option := range question.Options {
			if option.Details == "" {
				fmt.Fprintf(&comment, "\n%d. **%s**", j+1, option.Title)
			} else {
				fmt.Fprintf(&comment, "\n%d. **%s**: %s", j+1, option.Title, option.Details)
			}
		}
	}
	return comment.String(), stored, nil
}

// questionsJSON gives the JSON of the questions for the Inbox item, or an empty text for no questions.
func questionsJSON(questions []Question) (string, error) {
	if len(questions) == 0 {
		return "", nil
	}
	stored, err := json.Marshal(questions)
	return string(stored), err
}

// closeQuestion posts text on the issue as the Mobius App, continues a task in asked as after a reply on the issue, and
// dismisses the open question items of the issue (closeQuestionItems). mobius:question stays until the dismiss, so a failed call can run again.
// task is the zero value for the Workstream issue. answer is the answer of the Owner that each dismissed question item
// keeps, or empty. A non-empty answer is stored before answerAsked, because dispatchAnswer reads it.
func (e *Engine) closeQuestion(ctx context.Context, repository github.Repository, issue *gh.Issue, task store.Task, text, answer string) error {
	number := int64(issue.GetNumber())
	if err := e.postCommentOnce(ctx, repository, number, text); err != nil {
		return err
	}
	if answer != "" {
		items, err := e.openIssueItems(ctx, repository.FullName, number, questionKind)
		if err != nil {
			return err
		}
		for _, item := range items {
			if err := e.queries.SetInboxItemChatAnswer(ctx, store.SetInboxItemChatAnswerParams{Answer: answer, ID: item.ID}); err != nil {
				return err
			}
		}
	}
	if task.State == "asked" {
		if err := e.answerAsked(ctx, repository, issue, task); err != nil {
			return err
		}
	}
	return e.closeQuestionItems(ctx, repository.FullName, number)
}

// closeQuestionItems dismisses the open question items of the issue number of repository. The send of the state labels
// then removes mobius:question. An issue whose task is in needs_human gets its stopped item back.
func (e *Engine) closeQuestionItems(ctx context.Context, repository string, number int64) error {
	items, err := e.openIssueItems(ctx, repository, number, questionKind)
	if err != nil {
		return err
	}
	for _, item := range items {
		if err := e.reopenStoppedItem(ctx, item); err != nil {
			return err
		}
		if err := e.Dismiss(ctx, item.ID); err != nil {
			return err
		}
	}
	return nil
}

// closeQuestionTool closes the question of the Lead on the Workstream issue or on the issue of a live task of the
// Workstream, after the Owner answered it in the chat.
func (e *Engine) closeQuestionTool(ctx context.Context, c caller, repository github.Repository, input answerInput) (string, error) {
	if input.N < 1 {
		return "", refuse("n must be 1 or more.")
	}
	if empty(input.Answer) {
		return "", refuse("answer must not be empty.")
	}
	var task store.Task
	if repository.FullName != c.repository || input.N != c.workstream {
		var err error
		if task, err = e.workstreamTask(ctx, repository, c.repository, c.workstream, input.N); err != nil {
			return "", err
		}
	}
	issue, err := e.existingIssue(ctx, repository, input.N)
	if err != nil {
		return "", err
	}
	asked, err := e.hasOpenQuestion(ctx, repository.FullName, input.N)
	if err != nil {
		return "", err
	}
	if !asked {
		return "", refuse("%s has no open question. An answer of the Owner on GitHub closes the question, so the Lead calls no close_question for it.", eventRef(c.repository, repository.FullName, input.N))
	}
	text, err := e.withMark(ctx, c, repository.FullName, chatAnswerPrefix+"\n\n"+quote(input.Answer))
	if err != nil {
		return "", err
	}
	if err := e.closeQuestion(ctx, repository, issue, task, text, input.Answer); err != nil {
		return "", err
	}
	return fmt.Sprintf("Closed the question on #%d.", input.N), nil
}

// workstreamTask gives the live task of the issue number of repository in the Workstream of workstreamRepository.
func (e *Engine) workstreamTask(ctx context.Context, repository github.Repository, workstreamRepository string, workstream, number int64) (store.Task, error) {
	task, err := e.queries.GetLiveTask(ctx, store.GetLiveTaskParams{Repository: repository.FullName, Issue: number})
	if errors.Is(err, sql.ErrNoRows) || err == nil && (task.WorkstreamRepository != workstreamRepository || task.Workstream != workstream) {
		return store.Task{}, refuse("#%d has no live task in this Workstream.", number)
	}
	return task, err
}

// startAutopilot dispatches the tasks of each open Workstream with Autopilot, in the order of the tree in issues, while
// fewer tasks are active than roles.implementer.max. An issue that had a task, also an ended one, gets no new task: only a
// trusted user starts it again. A task in answered in a Workstream with Autopilot off dispatches again at once. The
// drain holds each new dispatch. During the stop of a hard break of the CI, Autopilot starts only the issues in stop.
func (e *Engine) startAutopilot(ctx context.Context, repository github.Repository) error {
	if e.draining() {
		return nil
	}
	stop, err := e.ciStop(ctx, repository.FullName)
	if err != nil {
		return err
	}
	if err := e.dispatchAnsweredWithoutAutopilot(ctx, repository, stop); err != nil {
		return err
	}
	if !e.copied[repository.FullName] {
		return nil
	}
	workstreams, err := e.queries.ListAutopilotWorkstreams(ctx, repository.FullName)
	if err != nil {
		return err
	}
	for _, workstream := range workstreams {
		full, err := e.autopilotTree(ctx, repository, workstream, stop)
		if err != nil || full {
			return err
		}
	}
	return nil
}

// dispatchAnsweredWithoutAutopilot dispatches again each task in answered whose Workstream has Autopilot off, for
// example when the Owner turned Autopilot off after the reply. The task of an issue that is not in stop waits.
func (e *Engine) dispatchAnsweredWithoutAutopilot(ctx context.Context, repository github.Repository, stop map[int64]bool) error {
	tasks, err := e.queries.ListLiveTasks(ctx, repository.FullName)
	if err != nil {
		return err
	}
	for _, task := range tasks {
		if task.State != "answered" || len(stop) > 0 && !stop[task.Issue] {
			continue
		}
		level, err := e.workstreamLevel(ctx, task.WorkstreamRepository, task.Workstream)
		if err != nil {
			return err
		}
		if startsTasks(level) {
			continue
		}
		off, err := e.holdStart(ctx, repository.FullName, task.Issue)
		if err != nil {
			return err
		}
		if !off {
			off, err = e.holdRepairs(ctx, repository.FullName, task.Issue)
			if err != nil {
				return err
			}
		}
		if off {
			continue
		}
		issue, err := repository.Issue(ctx, task.Issue)
		if err != nil || issue == nil {
			return err
		}
		if err := e.dispatchAnswer(ctx, repository, issue, task); err != nil {
			return err
		}
	}
	return nil
}

// autopilotTree dispatches the tasks below the Workstream, depth first, also a task issue of another repository. It
// gives true when as many tasks are active as roles.implementer.max. When stop has some issues of repository, it
// starts only these. A task issue of another repository follows the stop of its own repository.
func (e *Engine) autopilotTree(ctx context.Context, repository github.Repository, workstream int64, stop map[int64]bool) (bool, error) {
	return e.walkTasks(ctx, repository, workstream, func(source github.Repository, issue treeIssue) (bool, error) {
		number := issue.number
		if issue.state != "open" || issue.blocked || issue.kind == projectKind || issue.triage {
			return false, nil
		}
		task, err := e.queries.GetLiveTask(ctx, store.GetLiveTaskParams{Repository: source.FullName, Issue: number})
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return false, err
		}
		answered := err == nil && task.State == "answered"
		start := answered
		if errors.Is(err, sql.ErrNoRows) && e.TrustedAuthor(source.AppSlug, issue.author) {
			had, err := e.queries.HasTask(ctx, store.HasTaskParams{Repository: source.FullName, Issue: number})
			if err != nil {
				return false, err
			}
			start = !had
		}
		if !start {
			return false, nil
		}
		issueStop := stop
		if source.FullName != repository.FullName {
			if issueStop, err = e.ciStop(ctx, source.FullName); err != nil {
				return false, err
			}
		}
		if len(issueStop) > 0 && !issueStop[number] {
			return false, nil
		}
		if off, err := e.holdStart(ctx, source.FullName, number); err != nil || off {
			return false, err
		}
		if off, err := e.holdRepairs(ctx, source.FullName, number); err != nil || off {
			return false, err
		}
		active, err := e.countedTasks(ctx)
		if err != nil {
			return false, err
		}
		limit, err := e.implementerMax(ctx)
		if err != nil {
			return false, err
		}
		if active >= int64(limit) {
			return true, nil
		}
		current, err := source.Issue(ctx, number)
		if err != nil || current == nil {
			return false, err
		}
		if answered {
			err = e.dispatchAnswer(ctx, source, current, task)
		} else {
			err = e.dispatch(ctx, source, current, repository.FullName, workstream, appLogin(source.AppSlug))
		}
		return false, err
	})
}

// resume continues the task of the issue that waits for a human, or the stopped task with a pull request, for the
// actor: a task with a pull request continues as continueTask says, and a task with no pull request goes back to the
// Lead with a dispatch event. The counters of the task go back to 0 for each actor except the Mobius App and "record".
func (e *Engine) resume(ctx context.Context, repository github.Repository, issue *gh.Issue, task store.Task, actor string) error {
	issue, err := e.withRowText(ctx, repository.FullName, issue)
	if err != nil {
		return err
	}
	if !strings.EqualFold(actor, appLogin(repository.AppSlug)) && actor != "record" {
		if err := e.queries.ResetTaskCounters(ctx, task.ID); err != nil {
			return err
		}
	}
	stopped, err := e.openIssueItems(ctx, task.Repository, task.Issue, stoppedKind)
	if err != nil {
		return err
	}
	var moved bool
	if task.PullRequest.Valid {
		var pullRequest *gh.PullRequest
		if pullRequest, err = repository.PullRequest(ctx, task.PullRequest.Int64); err != nil {
			return readFailure{err}
		}
		moved, err = e.continueTask(ctx, repository, issue.GetTitle(), task, pullRequest, task.State)
	} else {
		moved, err = e.redispatch(ctx, issue, task, eventText(time.Now(), "resume of", taskEventRef(task, task.Issue), issue, actor, issue.GetBody()), commentRef{})
	}
	if err != nil || !moved {
		return err
	}
	return e.dismissItems(ctx, stopped)
}

// restoreIssueStart puts back a Start that setTaskStateClearStart cleared when the step after the move fails and rolls
// back the state of the task.
func (e *Engine) restoreIssueStart(ctx context.Context, repository string, number int64, start store.GetIssueStartRow, hadStart bool) error {
	if !hadStart || !start.StartRequestedAt.Valid {
		return nil
	}
	e.copyWrite.Lock()
	defer e.copyWrite.Unlock()
	return e.queries.SetIssueStart(ctx, store.SetIssueStartParams{
		StartRequestedAt: start.StartRequestedAt,
		StartRequestedBy: start.StartRequestedBy,
		Repository:       repository,
		Number:           number,
	})
}

// redispatch gives the task with no pull request back to the Lead with a dispatch event that has text and comment. It
// tells if the task moved.
func (e *Engine) redispatch(ctx context.Context, issue *gh.Issue, task store.Task, text string, comment commentRef) (bool, error) {
	start, startErr := e.queries.GetIssueStart(ctx, store.GetIssueStartParams{Repository: task.Repository, Number: task.Issue})
	if startErr != nil && !errors.Is(startErr, sql.ErrNoRows) {
		return false, startErr
	}
	moved, err := e.setTaskStateClearStart(ctx, store.SetTaskStateParams{State: "dispatched", ID: task.ID, FromState: task.State}, task.Repository, task.Issue)
	if err != nil || moved == 0 {
		return false, err
	}
	_, issueLink := taskEventName(task, issue.GetTitle())
	err = e.addCommentLeadEvent(ctx, task.WorkstreamRepository, task.Workstream, task.Repository, sql.NullInt64{Int64: int64(issue.GetNumber()), Valid: true}, "dispatch", text, comment, issueLink)
	if err != nil {
		_, stateErr := e.setTaskState(ctx, store.SetTaskStateParams{State: task.State, ID: task.ID, FromState: "dispatched"})
		restoreErr := e.restoreIssueStart(ctx, task.Repository, task.Issue, start, startErr == nil)
		return false, errors.Join(err, stateErr, restoreErr)
	}
	return true, nil
}

// continueTask continues the task with the pull request. A pull request with a merge conflict gets a conflict round.
// Another pull request gets a fix round with its open review threads and the failed check runs of its head. The task
// moves from the state from, and goes back to that state when the round fails to start. It tells if the task
// moved.
func (e *Engine) continueTask(ctx context.Context, repository github.Repository, title string, task store.Task, pullRequest *gh.PullRequest, from string) (bool, error) {
	conflict := pullRequest.Mergeable != nil && !pullRequest.GetMergeable()
	to := "working"
	if conflict {
		to = "checks"
	}
	parent, err := e.newestSession(ctx, task)
	if err != nil {
		return false, err
	}
	items, ci := "", ""
	if !conflict {
		head := pullRequest.GetHead().GetSHA()
		if ci, err = ciItems(ctx, repository, head); err != nil {
			return false, readFailure{err}
		}
		if ci != "" {
			diagnosis, err := e.endedDiagnosis(ctx, repository, int64(pullRequest.GetNumber()), head)
			if err != nil {
				return false, err
			}
			ci += diagnosis
		}
		if items, err = e.continueItems(ctx, repository, task, title, pullRequest.GetNumber(), ci); err != nil {
			return false, err
		}
	}
	ownerAction := ""
	if from == "owner_action" {
		actions, err := e.queries.ListOpenOwnerActionsOfTask(ctx, task.ID)
		if err != nil {
			return false, err
		}
		if len(actions) > 0 {
			ownerAction = ownerActionSection(actions[0])
		}
	}
	start, startErr := e.queries.GetIssueStart(ctx, store.GetIssueStartParams{Repository: task.Repository, Number: task.Issue})
	if startErr != nil && !errors.Is(startErr, sql.ErrNoRows) {
		return false, startErr
	}
	moved, err := e.setTaskStateClearStart(ctx, store.SetTaskStateParams{State: to, ID: task.ID, FromState: from}, task.Repository, task.Issue)
	if err != nil || moved == 0 {
		return false, err
	}
	if conflict {
		task.State = to
		err = e.conflictRound(ctx, repository, task, pullRequest)
	} else {
		cause := reviewCause
		if ci != "" {
			cause = ciCause
		}
		err = e.fixRound(ctx, repository, round{task: task, title: title, pullRequest: pullRequest, counts: true, items: items, parent: parent, failedCheck: ci != "", cause: cause, ownerAction: ownerAction})
	}
	if err != nil {
		_, stateErr := e.setTaskState(ctx, store.SetTaskStateParams{State: from, ID: task.ID, FromState: to})
		restoreErr := e.restoreIssueStart(ctx, task.Repository, task.Issue, start, startErr == nil)
		return false, errors.Join(err, stateErr, restoreErr)
	}
	if ci != "" {
		head := sql.NullString{String: pullRequest.GetHead().GetSHA(), Valid: true}
		if err := e.queries.SetTaskCheckHead(ctx, store.SetTaskCheckHeadParams{CheckHead: head, ID: task.ID}); err != nil {
			return false, err
		}
	}
	return true, nil
}

// finishTheIssue is the items text of a fix round that continues a pull request with no open thread and no CI item.
const finishTheIssue = "\nThe human continued the task. Finish the issue.\n"

// continueItems gives the items of a fix round that continues the pull request number of the task: each open review
// thread, with the action fix, and then ci. It first sends the follow-up threads to the Lead. With no open thread and
// no ci, it tells the Implementer to finish the issue.
func (e *Engine) continueItems(ctx context.Context, repository github.Repository, task store.Task, title string, number int, ci string) (string, error) {
	trusted := func(login string) bool { return e.TrustedAuthor(repository.AppSlug, login) }
	threads, err := repository.ReviewThreads(ctx, int64(number))
	if err != nil {
		return "", readFailure{err}
	}
	if err := e.sendFollowUps(ctx, repository, task, title, number, threads, appLogin(repository.AppSlug), trusted); err != nil {
		return "", err
	}
	var open []int64
	for _, thread := range threads {
		if openThread(thread, trusted, appLogin(repository.AppSlug)) {
			open = append(open, thread.Comment)
		}
	}
	items, err := fixThreads(ctx, repository, int64(number), open, trusted)
	if err != nil {
		return "", readFailure{err}
	}
	items += ci
	if items == "" {
		return finishTheIssue, nil
	}
	return items, nil
}

// openThread tells if the review thread is open: it is not resolved, a trusted author started it, and its last trusted
// comment is not a reply of the Mobius App with the login app. The first comment of the Mobius App is a finding of the
// Reviewer, except in a follow-up thread with no reply of a trusted user, which is for the Lead.
func openThread(thread github.ReviewThread, trusted func(string) bool, app string) bool {
	var authors []string
	for _, author := range thread.Authors {
		if trusted(author) {
			authors = append(authors, author)
		}
	}
	if _, isFollowUp := followUpBody(thread, app, trusted); thread.Resolved || isFollowUp || len(authors) == 0 || thread.Authors[0] != authors[0] {
		return false
	}
	return len(authors) == 1 || !strings.EqualFold(authors[len(authors)-1], app)
}
