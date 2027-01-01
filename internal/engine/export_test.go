package engine

import (
	"encoding/json"

	"context"
	"database/sql"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	gh "github.com/google/go-github/v93/github"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

// UseProgram makes the upgrade replace the program at path, until the end of the test.
func UseProgram(t *testing.T, path string) {
	t.Helper()
	previous := executable
	executable = func() (string, error) { return path, nil }
	t.Cleanup(func() { executable = previous })
}

// ResumeNeedsHuman calls resumeNeedsHuman for the issue number of the repository with the task that the caller read.
func (e *Engine) ResumeNeedsHuman(ctx context.Context, repositoryName string, number int64, task store.Task, actor string) error {
	repository, err := e.repository(repositoryName)
	if err != nil {
		return err
	}
	issue, err := repository.Issue(ctx, number)
	if err != nil {
		return err
	}
	return e.resumeNeedsHuman(ctx, repository, issue, task, actor)
}

// Resume ends the pause of harness through the route of the Bun server program.
func (e *Engine) Resume(ctx context.Context, harness string) (string, error) {
	var answer struct {
		Record string `json:"record"`
	}
	err := e.bunCall(ctx, http.MethodPost, "/api/pauses/"+url.PathEscape(harness)+"/resume", nil, &answer)
	return answer.Record, err
}

// TimeStep calls timeStep on an engine that reads its time from clock.
func TimeStep(clock func() time.Time, name string, always bool, step func() error) error {
	e := &Engine{}
	e.SetClock(clock)
	return e.timeStep(name, always, step)
}

// The tests make these waits short.
var (
	ToolsTimeout             = &toolsTimeout
	RestartDelays            = &restartDelays
	RateLimitGrace           = &rateLimitGrace
	HangTimeout              = &hangTimeout
	AfterActionRun           = &afterActionRun
	AfterDownload            = &afterDownload
	AfterTriagerStop         = &afterTriagerStop
	AfterCopiedTasksTree     = &afterCopiedTasksTree
	BeforeRecopyTrees        = &beforeRecopyTrees
	BeforeLeadIssueWait      = &beforeLeadIssueWait
	BeforeRemoveResearchCopy = &beforeRemoveResearchCopy
	ErrHung                  = errHung
	AbsorbTimeout            = &absorbTimeout
	BeforeSendNowLock        = &beforeSendNowLock
	BackgroundTimeout        = &backgroundTimeout
	BackgroundCheckInterval  = &backgroundCheckInterval
	FirstPromptTimeout       = &firstPromptTimeout
	BeforeFirstPrompt        = &beforeFirstPrompt
	LeadFetchTimeout         = &leadFetchTimeout
	AfterContinue            = &afterContinue
	BeforeConflictQueue      = &beforeConflictQueue
	FailedRetry              = failedRetry
)

// CheckTasks runs checkTasks, sendStopNotices and restartLost for the repository name, as the poll does.
func (e *Engine) CheckTasks(ctx context.Context, name string) error {
	repository, err := e.repository(name)
	if err != nil {
		return err
	}
	if err := e.checkTasks(ctx, repository, map[int64]Work{}); err != nil {
		return err
	}
	if err := e.sendStopNotices(ctx, name, 0); err != nil {
		return err
	}
	return e.restartLost(ctx, repository, false)
}

// LockGit locks gitMu of e, for the tests.
func (e *Engine) LockGit() {
	if err := e.gitMu.LockContext(context.Background()); err != nil {
		panic(err)
	}
}

// UnlockGit unlocks gitMu of e, for the tests.
func (e *Engine) UnlockGit() { e.gitMu.Unlock() }

// ClosedIssueReply is the reply of the engine to a comment on a closed issue, for the tests.
var ClosedIssueReply = closedIssueReply

// MemoryRoleFiles are the names of the role memory files.
var MemoryRoleFiles = memoryRoleFiles

// AccessChecked tells if the access check of each Role binding has a result.
func (e *Engine) AccessChecked() bool {
	roles, err := e.mergedRoles(context.Background())
	if err != nil {
		return false
	}
	pauses, err := e.queries.ListHarnessPauses(context.Background())
	if err != nil {
		return false
	}
	paused := make(map[string]bool, len(pauses))
	for _, pause := range pauses {
		paused[pause.Harness] = true
	}
	for _, named := range roles.Bindings() {
		if paused[string(named.Binding.Harness)] {
			continue
		}
		hold, err := e.accessHold(context.Background(), *named.Binding)
		if err != nil || strings.HasPrefix(hold.reason, "waits for the access check of ") {
			return false
		}
	}
	return true
}

// KeptSession gives the update reader of the Harness session that the Bun server program keeps for the task, or nil.
func (e *Engine) KeptSession(task int64) *bunSession {
	kept, err := e.queries.HasKeptSession(context.Background(), task)
	if err != nil || !kept {
		return nil
	}
	e.keptMu.Lock()
	defer e.keptMu.Unlock()
	return e.keptReaders[task]
}

// StartImplementerForIssue starts the Implementer of the issue as the Lead tool does.
func (e *Engine) StartImplementerForIssue(ctx context.Context, repositoryName string, workstream, number int64, instructions string) error {
	repository, err := e.repository(repositoryName)
	if err != nil {
		return err
	}
	_, err = e.startImplementer(ctx, repository, repositoryName, workstream, number, instructions, sql.NullInt64{})
	return err
}

// SetRecordedSkillHarnesses makes the Harnesses with a skill use record harnesses. It gives the function that sets the
// old Harnesses again. A test that calls it is serial.
func SetRecordedSkillHarnesses(harnesses ...config.Harness) func() {
	old := recordedSkillHarnesses
	recordedSkillHarnesses = harnesses
	return func() { recordedSkillHarnesses = old }
}

// SendOutgoingChanges sends the pending outgoing changes of the repository name as the poll does.
func (e *Engine) SendOutgoingChanges(ctx context.Context, name string) error {
	repository, err := e.repository(name)
	if err != nil {
		return err
	}
	return e.sendOutgoingChanges(ctx, repository)
}

// PollEnded tells if a poll ended. A poll replaces the work at its end.
func (e *Engine) PollEnded() bool {
	state, err := e.slotState(context.Background())
	return err == nil && state.Replaced
}

// MergingPullRequests gives mergingPullRequests of the repository name.
func (e *Engine) MergingPullRequests(ctx context.Context, name string) ([]int64, error) {
	return e.mergingPullRequests(ctx, name)
}

// Listeners gives the number of channels that wait for changes.
func (e *Engine) Listeners() int {
	e.mu.Lock()
	defer e.mu.Unlock()
	return len(e.listeners)
}

// Seal seals the drain for the restart.
func (e *Engine) Seal() DrainEnd {
	return e.seal()
}

// HarnessRuns tells if the Harness process of the session takes a cancel.
func (a *Agent) HarnessRuns() bool {
	return a.session.Cancel(context.Background(), false) == nil
}

// ClosePaused closes the Harness of each session that waits for the end of a pause.
func (e *Engine) ClosePaused() {
	e.closePaused()
}

// AbortDrain ends a sealed drain.
func (e *Engine) AbortDrain() {
	e.abortDrain()
}

// WaitBackground runs the wait step of a Role with prompt.
func (a *Agent) WaitBackground(ctx context.Context, prompt string) error {
	return a.waitBackground(ctx, prompt)
}

// Stop asks the agent to end its turn, or its wait for a pause.
func (a *Agent) Stop(ctx context.Context) error {
	return a.stop(ctx)
}

// CannotDo gives the reason of the last cannot_do of the agent, or "".
func (a *Agent) CannotDo() string {
	reason, _ := a.cannotDoReason(context.Background())
	return reason
}

// ClaudeMemoryDir gives the directory of the Claude Code memory of the Lead with the directory leadDir.
func ClaudeMemoryDir(home, leadDir string) string {
	return claudeMemoryDir(home, leadDir)
}

// StopWorker ends the Worker goroutines of the task with no state change.
func (e *Engine) StopWorker(task int64) {
	e.stop(task)
}

// SetBeforeKeep sets the function that runs after the row of a done round ends and before the engine stores the kept
// session, and gives the function that sets the old one. A test that calls it is serial.
func SetBeforeKeep(hook func(int64, *bunSession)) func() {
	old := beforeKeep
	beforeKeep = hook
	return func() { beforeKeep = old }
}

// AcknowledgeComment adds the reaction of an agent that gets the comment id of the repository.
func (e *Engine) AcknowledgeComment(ctx context.Context, name string, review bool, id int64) error {
	repository, err := e.repository(name)
	if err != nil {
		return err
	}
	return acknowledgeComment(ctx, repository, review, id)
}

// Poll runs one poll. The test config must have a poll interval that is longer than the test.
func (e *Engine) Poll(ctx context.Context) {
	e.poll(ctx)
}

// Closing tells if the idle timeout started the close of the chat session.
func (e *Engine) Closing(key ChatKey) bool {
	e.chatsMu.Lock()
	defer e.chatsMu.Unlock()
	c, ok := e.chats[key]
	return ok && c.closing
}

// BackgroundTurnRuns tells if the wait turn for the background tasks of the chat key runs.
func (e *Engine) BackgroundTurnRuns(key ChatKey) bool {
	e.chatsMu.Lock()
	defer e.chatsMu.Unlock()
	c, ok := e.chats[key]
	return ok && c.backgroundTurn
}

// QueueOwnerMessageWithoutWake adds a message of the Owner to the queue of the running chat key and sets writing, as
// give does, but it does not wake the chat loop. Thus the chat loop does not take the message until another step wakes it.
func (e *Engine) QueueOwnerMessageWithoutWake(ctx context.Context, key ChatKey, text string) error {
	message, err := e.addChatMessage(ctx, key, ownerAuthor, text, "", "", nil, nil, false, 0)
	if err != nil {
		return err
	}
	e.chatsMu.Lock()
	defer e.chatsMu.Unlock()
	c := e.chats[key]
	c.queue = append(c.queue, item{message: &message})
	c.writing = true
	return nil
}

// PostApproval adds an Approval message to the chat of key.
func (e *Engine) PostApproval(ctx context.Context, key ChatKey, text string) error {
	return e.postApproval(ctx, key, text, Attachments{})
}

// StartImplementer starts an Implementer for the dispatched task, as start_implementer does for a task of the
// repository of the Lead.
func (e *Engine) StartImplementer(ctx context.Context, task store.Task, title, prompt string) error {
	defer e.holdWorker(task.ID)()
	queued, err := e.queries.QueueTask(ctx, store.QueueTaskParams{QueuedAt: sql.NullString{String: now(), Valid: true}, ID: task.ID, FromState: "dispatched"})
	if err != nil || queued == 0 {
		return err
	}
	if err := e.setWorker(ctx, task.ID, ImplementerRole, prompt); err != nil {
		return err
	}
	e.runImplementer(job{task: task, title: title, prompt: prompt})
	return nil
}

// QueueTask moves the task like the engine does when it queues a task.
func (e *Engine) QueueTask(ctx context.Context, params store.QueueTaskParams) (int64, error) {
	return e.queueTask(ctx, params)
}

// TurnRunsForMessage tells if the chat key has a turn that answers a message of the Owner.
func (e *Engine) TurnRunsForMessage(key ChatKey) bool {
	e.chatsMu.Lock()
	defer e.chatsMu.Unlock()
	c, ok := e.chats[key]
	return ok && c.stoppable
}

// ChatQueue describes the running chat key: its flags, its current item and its queued items, the first one first. It
// gives "no chat" when no chat runs.
func (e *Engine) ChatQueue(key ChatKey) string {
	e.chatsMu.Lock()
	defer e.chatsMu.Unlock()
	c, ok := e.chats[key]
	if !ok {
		return "no chat"
	}
	describe := func(i item) string {
		switch {
		case i.message != nil:
			return fmt.Sprintf("message %d of %s", i.message.ID, i.message.Author)
		case i.event != nil:
			return fmt.Sprintf("event %d of kind %s", i.event.ID, i.event.Kind)
		}
		return "none"
	}
	var queued []string
	for _, i := range c.queue {
		queued = append(queued, describe(i))
	}
	current := "none"
	if c.current != nil {
		current = describe(*c.current)
	}
	return fmt.Sprintf("stoppable %v, closing %v, waiting for the start %v, current: %s, first: %s, queue: [%s]", c.stoppable, c.closing, c.stopWait != nil, current, describe(c.first), strings.Join(queued, ", "))
}

// ChatAgent gives the agent of the chat key, or nil.
func (e *Engine) ChatAgent(key ChatKey) *Agent {
	e.chatsMu.Lock()
	defer e.chatsMu.Unlock()
	if c, ok := e.chats[key]; ok {
		return c.agent
	}
	return nil
}

// ChatQueued gives the number of items that wait in the queue of the chat key.
func (e *Engine) ChatQueued(key ChatKey) int {
	e.chatsMu.Lock()
	defer e.chatsMu.Unlock()
	if c, ok := e.chats[key]; ok {
		return len(c.queue)
	}
	return 0
}

// ReplyText gives the reply text of the last turn of a, for the tests.
func (a *Agent) ReplyText() string {
	return a.replyText()
}

// AddDetails gives text as new details to the session a, as for an open Implementer. It tells if the session is open.
func (e *Engine) AddDetails(a *Agent, text string) bool {
	e.detailsMu.Lock()
	e.implementers[a.id] = a
	e.detailsMu.Unlock()
	return e.addDetails(e.implementers, a.id, text)
}

// TakeDetails gives the new details that wait for the session a, and clears them.
func (e *Engine) TakeDetails(a *Agent) string {
	return e.takeDetails(e.implementers, a.id, a, false)
}

// RunStaleRecurringTasks reads the recurring tasks, calls change, and then runs the step for the rows that it read.
func (e *Engine) RunStaleRecurringTasks(ctx context.Context, change func()) error {
	tasks, err := e.queries.ListAllRecurringTasks(ctx)
	if err != nil {
		return err
	}
	change()
	for _, task := range tasks {
		if err := e.runRecurringTask(ctx, task); err != nil {
			return err
		}
	}
	return nil
}

// RunRecurringTasks runs the step of the recurring tasks one time and waits for its end.
func (e *Engine) RunRecurringTasks(ctx context.Context) { e.runRecurringTasks(ctx) }

// RecopyTrees runs recopyTrees for the repository and Workstreams, for the tests.
func (e *Engine) RecopyTrees(ctx context.Context, repositoryName string, workstreams ...int64) error {
	repository, err := e.repository(repositoryName)
	if err != nil {
		return err
	}
	return e.recopyTrees(ctx, repository, workstreams...)
}

// TranscriptLines gives the lines of the Transcript of the session, the oldest first. Only the first prompt is folded.
func (e *Engine) TranscriptLines(ctx context.Context, session int64) ([]Line, error) {
	rows, err := e.db.QueryContext(ctx, "SELECT id, session, time, kind, json FROM transcript WHERE session = ? ORDER BY id", session)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var lines []Line
	folded := false
	for rows.Next() {
		var row store.Transcript
		if err := rows.Scan(&row.ID, &row.Session, &row.Time, &row.Kind, &row.Json); err != nil {
			return nil, err
		}
		l, err := line(row, row.Kind == "prompt" && !folded)
		if err != nil {
			return nil, err
		}
		folded = folded || row.Kind == "prompt"
		lines = append(lines, l)
	}
	return lines, rows.Err()
}

// ParseSkill gives what parseSkill reads from the text of a SKILL.md.
func ParseSkill(text string) (description string, allRoles bool, roles, problems []string) {
	info := parseSkill(text)
	return info.description, info.allRoles, info.roles, info.problems
}

// BunSession is the client of the session routes of the Bun server program.
type BunSession = bunSession

// RoleSetting is a Role with its merged binding and the Implementer bindings after the first binding.
type RoleSetting struct {
	Role    string
	Binding config.RoleBinding
	More    []ImplementerBinding
}

type roleAnswer struct {
	Role string `json:"role"`
	BindingSpec
	MoreBindings []struct {
		ID int64 `json:"id"`
		BindingSpec
	} `json:"moreBindings"`
}

func (r roleAnswer) setting() RoleSetting {
	setting := RoleSetting{Role: r.Role, Binding: r.binding()}
	for _, b := range r.MoreBindings {
		setting.More = append(setting.More, ImplementerBinding{ID: b.ID, Binding: b.binding()})
	}
	return setting
}

func bindingBody(binding config.RoleBinding) BindingSpec {
	return BindingSpec{Harness: string(binding.Harness), Model: binding.Model, Effort: binding.Effort, Context: binding.Context, Max: binding.Max}
}

// roleCall calls a route of the Roles of the Bun server program. A failure of the call is a refusal of the change.
func (e *Engine) roleCall(ctx context.Context, method, path string, request, answer any) error {
	if err := e.bunCall(ctx, method, path, request, answer); err != nil {
		return refuse("%s", err)
	}
	return nil
}

// Roles gives each Role with its merged binding, from the route GET /api/roles of the Bun server program.
func (e *Engine) Roles(ctx context.Context) ([]RoleSetting, error) {
	var answer struct {
		Data []roleAnswer `json:"data"`
	}
	if err := e.bunCall(ctx, http.MethodGet, "/api/roles", nil, &answer); err != nil {
		return nil, err
	}
	settings := make([]RoleSetting, 0, len(answer.Data))
	for _, role := range answer.Data {
		settings = append(settings, role.setting())
	}
	return settings, nil
}

// SetRole sets the binding of the Role role with the route PUT /api/roles/{role} of the Bun server program.
func (e *Engine) SetRole(ctx context.Context, role string, binding config.RoleBinding) error {
	return e.roleCall(ctx, http.MethodPut, "/api/roles/"+role, bindingBody(binding), nil)
}

// ResetRole removes the UI values of the Role role with the route DELETE /api/roles/{role} of the Bun server program.
func (e *Engine) ResetRole(ctx context.Context, role string) error {
	return e.roleCall(ctx, http.MethodDelete, "/api/roles/"+role, nil, nil)
}

// AddImplementerBinding adds binding to the Implementer bindings and gives its id.
func (e *Engine) AddImplementerBinding(ctx context.Context, binding config.RoleBinding) (int64, error) {
	var answer struct {
		Data roleAnswer `json:"data"`
	}
	if err := e.roleCall(ctx, http.MethodPost, "/api/roles/implementer/bindings", bindingBody(binding), &answer); err != nil {
		return 0, err
	}
	more := answer.Data.setting().More
	return more[len(more)-1].ID, nil
}

// SetImplementerBinding changes the binding with the id id.
func (e *Engine) SetImplementerBinding(ctx context.Context, id int64, binding config.RoleBinding) error {
	return e.roleCall(ctx, http.MethodPut, fmt.Sprintf("/api/roles/implementer/bindings/%d", id), bindingBody(binding), nil)
}

// RemoveImplementerBinding removes the binding with the id id.
func (e *Engine) RemoveImplementerBinding(ctx context.Context, id int64) error {
	return e.roleCall(ctx, http.MethodDelete, fmt.Sprintf("/api/roles/implementer/bindings/%d", id), nil, nil)
}

// WriteTreeReadBefore writes a tree that holds the issue number of repositoryName with no labels, as a read of GitHub
// that started before between ran gave it, and stores the labels of the written issue in the copied row.
func (e *Engine) WriteTreeReadBefore(ctx context.Context, repositoryName string, number int64, between func()) error {
	before, err := e.labelChangesNow(ctx)
	if err != nil {
		return err
	}
	between()
	issue := &gh.Issue{Number: new(int(number)), State: new("open")}
	tree := copiedTree{issues: []copiedIssue{{issue: issue, repository: repositoryName}}}
	return e.writeRead(ctx, before, []copiedTree{tree}, func(q *store.Queries) error {
		return q.SetCopiedIssueLabels(ctx, store.SetCopiedIssueLabelsParams{Labels: labelsJSON(issue), Repository: repositoryName, Number: number})
	})
}

// UpdateCopiedIssueReadBefore updates the copied row of the issue number of repositoryName from an issue with no
// labels, as a read of GitHub that started before between ran gave it.
func (e *Engine) UpdateCopiedIssueReadBefore(ctx context.Context, repositoryName string, number int64, between func()) error {
	counts, err := e.labelChangeCount(ctx, repositoryName)
	if err != nil {
		return err
	}
	between()
	_, err = e.updateCopiedIssue(ctx, &gh.Issue{Number: new(int(number))}, repositoryName, counts)
	return err
}

func labelsJSON(issue *gh.Issue) string {
	names := []string{}
	for _, label := range issue.Labels {
		names = append(names, label.GetName())
	}
	text, _ := json.Marshal(names)
	return string(text)
}

// ChangeCopiedLabels calls changeCopiedLabels.
func (e *Engine) ChangeCopiedLabels(ctx context.Context, repositoryName string, number int64, add, remove []string) error {
	return e.changeCopiedLabels(ctx, repositoryName, number, add, remove)
}
