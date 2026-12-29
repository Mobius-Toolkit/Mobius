package engine

import (
	"context"
	"crypto/rand"
	"database/sql"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

// toolsTimeout is the time that a Claude Code session has for its first tools/list.
var toolsTimeout = 30 * time.Second

// listenerBuffer is the number of changes that the channel of a listener holds.
const listenerBuffer = 256

// cancelResend is the time between two tries to give the same new details to a turn that runs.
const cancelResend = time.Second

// OpenRequest is the session of an agent. Its JSON form is the spec of the Bun session routes.
type OpenRequest struct {
	// Role is a Role of the sessions table, for example LeadRole. The session runs on the Role binding of its Role.
	Role string `json:"role"`
	// Organization is the owner of Repository. The Coordinator chat has an organization and an empty Repository.
	Organization string `json:"organization"`
	Repository   string `json:"repository"`
	// WorkstreamRepository is the repository of the Workstream issue. An empty value means Repository.
	WorkstreamRepository string `json:"workstreamRepository"`
	// Workstream is the number of the Workstream issue. The Triager has 0.
	Workstream int64 `json:"workstream"`
	// Issue is the one issue that the session works on.
	Issue sql.NullInt64 `json:"-"`
	// Parent is the session of the agent that started this session.
	Parent sql.NullInt64 `json:"-"`
	// Task is the id of the queued task of the session, or 0. The session waits for its slot at the place of the task in the queue.
	Task int64 `json:"task"`
	// PullRequest is the pull request that the Implementer of a fix round or a conflict round, or the Reviewer, works
	// on, or 0.
	PullRequest int64 `json:"-"`
	// Continues tells that the Implementer round can continue the kept session of its task.
	Continues bool `json:"-"`
	// CIFix tells that the next turn of the Lead chat is for the event of a CI fix issue, so the Lead session waits for
	// its slot at the CI rank.
	CIFix bool `json:"-"`
	// Tracked tells that the drain counts the session from a tryTrack of the caller.
	Tracked bool `json:"-"`
	// Dir is the working directory of the agent. With an empty Dir, Start makes scratch/<session id> below the data
	// directory, the agent works there, and the end of the session removes that directory.
	Dir string `json:"dir"`
}

// MarshalJSON writes Issue and Parent as a number or null.
func (r OpenRequest) MarshalJSON() ([]byte, error) {
	type plain OpenRequest
	return json.Marshal(struct {
		plain
		Issue  *int64 `json:"issue"`
		Parent *int64 `json:"parent"`
	}{plain(r), nullable(r.Issue), nullable(r.Parent)})
}

// Agent is a live agent session. It records its Transcript.
type Agent struct {
	engine *Engine
	id     int64
	spec   OpenRequest
	// binding is the Role binding that newAgent read. The session keeps it after a change of the Role settings.
	binding config.RoleBinding
	// level is the level of binding: LevelTask, LevelWorkstream or LevelRole.
	level   string
	key     string
	session *bunSession

	roleState

	// dir is the working directory of the agent. The open request carries it.
	dir string
	// scratch is the directory of the session below scratch/, or "".
	scratch string
	// keep runs in SessionEnded of the end that has it. mu holds it.
	keep func()

	mu sync.Mutex
	// copiedSkills are the names of the skills that exportSkills copied into the session. skillCalls are the
	// toolCallId values that have a skill_uses row.
	copiedSkills []string
	skillCalls   map[string]bool
	// account is the label and the detail of the last account notification that is not the Claude subscription, or ""
	// after a notification of the Claude subscription.
	account string
}

// roleState is the state that the Go roles keep in a session. The session code of the Bun server never reads it.
type roleState struct {
	// inputs are the tool inputs of the session. inputsMu holds them.
	inputs   *toolInputs
	inputsMu sync.Mutex
	// issues is the number of task issues that the Curator created. issuesMu holds the calls that create one.
	issues   int
	issuesMu sync.Mutex
	// issueTitles are the titles of the task issues that the Curator created. issuesMu holds them.
	issueTitles []string
	// leadIssues are the issues that the Lead tool create_issue created or creates in the session. issuesMu holds them.
	leadIssues map[leadIssueKey]*leadIssue
	// report is the report text that the Implementer session knows, from its prompt or from its own submit_report
	// call, or "" when it knows no report.
	report string
	// job is the job of the Implementer session, or nil.
	job *job
	// replies are the replies of the reply_thread calls of the Implementer that wait for the push.
	replies []heldReply
	// head is the head commit that the Reviewer reviews.
	head string
	// reported tells that the Reviewer made a valid report_deployment_needs call.
	reported bool
	// ownerAction is the action of the Owner of the last valid report_owner_action call of the Reviewer, or "".
	ownerAction string
	// reviewed tells that the Reviewer made a valid submit_review call.
	reviewed bool
	// failures are the report_failure calls that the Diagnoser saved.
	failures []reportFailureInput
	// memoryEdits are the edit_memory calls that the Curator saved.
	memoryEdits []editMemoryInput
	// reportedGaps are the texts of the report_gap calls that the Curator reported.
	reportedGaps []string
	// skillProposals are the propose_skill calls that the session sent.
	skillProposals []proposeSkillInput
	// questions are the questions of the Researchers that the Triager started.
	questions []string
	// jobURLs are the links of the failed jobs of the Diagnoser, one for each line.
	jobURLs string
	// items are the items of the batch of the Judge.
	items []judgeItem
	// verdicts are the verdicts of the last valid submit_verdicts call of the Judge, or nil.
	verdicts []itemVerdicts
}

// Node is a session in the agent tree of a Workstream.
type Node struct {
	Session store.Session
	// Name is the name of the Role, for example Lead.
	Name string
	// Title tells what the session works on, for example "chat session". It can be empty.
	Title string
	// Working is true while an open session works: a chat session has a turn that runs, and another session does not
	// wait for a slot or a pause.
	Working bool
	// KeptUntil is the time when Mobius closes the kept Harness process of this ended session. It is the zero time
	// when Mobius keeps no process of this session.
	KeptUntil time.Time
}

// Change is a change for the live event stream: a new, changed or ended session, a new or changed Transcript line,
// a change of the drain, a change of the state of the upgrade, a change of the Workstream list, a change of the
// repositories of the Apps, a new or longer chat message, a new unread count of a chat, a new state of a chat, a new or
// dismissed Inbox item, or a Workstream that the Coordinator chat created. It has one field that is not empty.
type Change struct {
	Node         *Node
	Line         *Line
	Drain        *DrainState
	Upgrade      *UpgradeState
	Workstreams  bool
	Repositories bool
	Message      *store.ChatMessage
	Unread       *Unread
	Chat         *ChatState
	Inbox        *store.InboxItem
	Action       *store.PendingAction
	Pauses       bool
	CIStops      bool
	Switches     bool
	Network      bool
	Created      *Created
	// RecurringTasks names the Workstream whose recurring tasks or their history changed.
	RecurringTasks *RecurringChange
}

// RecurringChange is the Workstream of a change of recurring tasks.
type RecurringChange struct {
	Repository string
	Number     int64
}

// Created is a Workstream that the Coordinator chat created.
type Created struct {
	Repository string
	Number     int64
}

var (
	checkRunsWait = queueWait{waitLocalCheck, "runs .mobius/check"}
	initRunsWait  = queueWait{waitInit, "runs .mobius/init"}
)

func now() string {
	return time.Now().UTC().Format(time.RFC3339Nano)
}

func endParams(id int64, reason string) store.EndSessionParams {
	return store.EndSessionParams{
		EndedAt:   sql.NullString{String: now(), Valid: true},
		EndReason: sql.NullString{String: reason, Valid: true},
		ID:        id,
	}
}

// Start adds the session of spec, waits for a slot of its Role, starts its agent on the Harness of the Role binding,
// and configures the agent. The Lead gets a gh with the installation token of the App. Each other Role gets a gh with a
// read-only installation token.
//
// When the task of the session leaves the queue, the session ends with the reason "declined" and Start gives
// ErrLeftQueue. When ctx ends before the agent starts, the session ends with the reason "stopped". When the start
// fails, the session ends with the reason "failed" and the error in its Transcript.
func (e *Engine) Start(ctx context.Context, spec OpenRequest) (*Agent, error) {
	a, err := e.addAgent(ctx, spec)
	if err != nil {
		return nil, err
	}
	// The end of a session must also work after the end of ctx.
	ended := context.WithoutCancel(ctx)
	if spec.Dir == "" {
		a.scratch = filepath.Join(e.config.DataDir, "scratch", strconv.FormatInt(a.id, 10))
		a.dir = a.scratch
		if err := os.MkdirAll(a.scratch, 0o750); err != nil {
			return nil, a.Fail(ended, err)
		}
	}
	if err := a.open(ctx); err != nil {
		if ctx.Err() != nil {
			return nil, errors.Join(err, a.End(ended, "stopped"))
		}
		return nil, a.Fail(ended, err)
	}
	return a, nil
}

// addAgent adds the session of spec and waits for a slot of its Role, with the ends of Start. A Worker then
// prepares its directory and opens the agent itself.
func (e *Engine) addAgent(ctx context.Context, spec OpenRequest) (*Agent, error) {
	a, err := e.newAgent(ctx, spec)
	if err != nil {
		return nil, err
	}
	if err := a.waitForSlot(ctx); err != nil {
		return nil, err
	}
	return a, nil
}

// shortCacheRole tells if role gets the 5-minute prompt cache of Claude Code. The other Roles keep the default of the
// CLI. A Role whose sessions have almost one turn pays the higher write price of the 1-hour cache and gets no hit.
func shortCacheRole(role string) bool {
	switch role {
	case ReviewerRole, CuratorRole, ResearcherRole:
		return true
	}
	return false
}

// chromeRole tells if a session of role on harness gets the tools of Claude in Chrome.
func chromeRole(role string, harness config.Harness) bool {
	return (role == LeadRole || role == CoordinatorRole) && harness == config.ClaudeCode
}

// continueSession takes the Harness process and the MCP key of a kept session, so that the tools and the
// session/update notifications act for the row of a.
func (a *Agent) continueSession(ctx context.Context, k *keptSession) error {
	a.session = k.session
	a.key = k.key
	a.binding = k.binding
	a.usageCall("/internal/usage/continue", map[string]any{"from": k.row, "to": a.id})
	a.report = k.report
	a.addSessionSkills(ctx, k.copiedSkills)
	if err := a.session.Move(ctx, a.id); err != nil {
		return err
	}
	a.session.SetUpdates(a.update)
	if err := a.engine.setMCPCaller(ctx, a.key, a.id, a.spec.Role, true); err != nil {
		return err
	}
	if err := a.engine.queries.SetACPSessionID(ctx, store.SetACPSessionIDParams{AcpSessionID: sql.NullString{String: k.session.ID(), Valid: true}, ID: a.id}); err != nil {
		return err
	}
	return a.engine.queries.SetSessionContinued(ctx, a.id)
}

// ID gives the id of the session.
func (a *Agent) ID() int64 {
	return a.id
}

// Prompt adds text to the Transcript, sends it with images, and holds until the turn ends. The Bun server program runs
// the loop of the prompt: the retries after a hang or an incomplete turn, the wait for a pause of the Harness, the send
// again after a usage limit and the wait for an autonomous turn. The Transcript row has only the type and the size of
// each image. When the agent cannot read images, Prompt sends a note in place of them. A stop ends the wait for a pause.
// The save prompt of a closing chat waits for no pause: it is not sent during a pause, and a usage limit of it ends
// Prompt with no second send.
func (a *Agent) Prompt(ctx context.Context, text string, images []Image) error {
	return a.prompt(ctx, text, images, nil)
}

// prompt is Prompt. With wait, the Bun server program sends the prompt again while a background task runs.
func (a *Agent) prompt(ctx context.Context, text string, images []Image, wait *backgroundWait) error {
	if len(images) > 0 && !a.session.ImagesSupported() {
		text += imagesNote(text, len(images))
		images = nil
	}
	resendCtx, stopResend := context.WithCancel(ctx)
	resent := make(chan struct{})
	go func() {
		defer close(resent)
		a.resendDetails(resendCtx)
	}()
	result, err := a.session.Prompt(ctx, sessionTurn{
		Text:              text,
		Images:            images,
		FollowsRole:       a.level == LevelRole,
		Dir:               a.dir,
		Subject:           a.usageSubject(),
		HangTimeout:       hangTimeout,
		BackgroundTimeout: backgroundTimeout,
		AbsorbTimeout:     absorbTimeout,
		MaxRetries:        maxRetries,
		RetryText:         retryText(a.spec.Role),
		Wait:              wait,
	})
	stopResend()
	<-resent
	if err != nil {
		return err
	}
	switch result.Outcome {
	case outcomeMoved:
		return errMoved
	case outcomeHung:
		return errHung
	}
	return nil
}

// stop asks the agent to end the turn that runs. While no turn runs, or while Prompt waits for a pause, stop only marks
// the stop, so Prompt sends no prompt and no cancel reaches an autonomous turn.
func (a *Agent) stop(ctx context.Context) error {
	return a.session.Stop(ctx)
}

// setDelivery sets the message that gets its delivery time at the first work update of the next turn.
func (a *Agent) setDelivery(id int64) {
	if err := a.session.SetDelivery(context.Background(), id); err != nil {
		log.Printf("set the delivery of the session %d: %v", a.id, err)
	}
}

// deliver gives the message of setDelivery its delivery time, unless it has the time already.
func (a *Agent) deliver(ctx context.Context) error {
	return a.session.Deliver(ctx)
}

// endedWithSubscriptionError tells if the last turn of a ended with the subscription error of Claude Code.
func (a *Agent) endedWithSubscriptionError() bool {
	return a.limitState().Subscription
}

// setSaving tells that the next prompts are the save prompt of a chat that closes, or that they are not.
func (a *Agent) setSaving(saving bool) {
	if _, err := a.savingCall(context.Background(), "set", saving); err != nil {
		log.Printf("set the saving mark of the session %d: %v", a.id, err)
	}
}

func (a *Agent) isSaving(ctx context.Context) (bool, error) {
	return a.savingCall(ctx, "read", false)
}

// takeStop clears the mark of a stop.
func (a *Agent) takeStop() {
	if err := a.session.TakeStop(context.Background()); err != nil {
		log.Printf("clear the stop of the session %d: %v", a.id, err)
	}
}

// cancel asks the agent to end the turn that runs.
func (a *Agent) cancel(ctx context.Context) error {
	return a.session.Cancel(ctx, false)
}

// turnCall calls a route of the Bun server program for the turn fields of the session row of a. The state of the row
// exists from the add of the session, before the Harness starts.
func (a *Agent) turnCall(ctx context.Context, route string, request, answer any) error {
	return a.engine.bunCall(ctx, http.MethodPost, "/internal/sessions/"+strconv.FormatInt(a.id, 10)+"/"+route, request, answer)
}

// detailsCall changes or reads the new details of the Owner that wait for the next prompt, and gives the details after
// the change. The actions are read, push (text), take, set (details), restore (text) and steered (details). A take gives
// the details that it took.
func (a *Agent) detailsCall(ctx context.Context, action, text string, details []string) ([]string, error) {
	var answer struct {
		Details []string `json:"details"`
	}
	if details == nil {
		details = []string{}
	}
	err := a.turnCall(ctx, "details", map[string]any{"action": action, "text": text, "details": details}, &answer)
	return answer.Details, err
}

// waitWake holds until a push of new details, or until timeout passes.
func (a *Agent) waitWake(ctx context.Context, timeout time.Duration) error {
	return a.turnCall(ctx, "wait-wake", map[string]any{"timeout": timeout.Milliseconds()}, nil)
}

// savingCall sets the mark that the next prompts are the save prompt of a chat that closes (action set), or reads it. Such
// a prompt waits for no pause.
func (a *Agent) savingCall(ctx context.Context, action string, saving bool) (bool, error) {
	var answer struct {
		Saving bool `json:"saving"`
	}
	err := a.turnCall(ctx, "saving", map[string]any{"action": action, "saving": saving}, &answer)
	return answer.Saving, err
}

// backgroundCall gives the background state of the session. waiting tells that a background task runs and no new details
// wait.
func (a *Agent) backgroundCall(ctx context.Context) (background, waiting bool, err error) {
	var answer struct {
		Background bool `json:"background"`
		Waiting    bool `json:"waiting"`
	}
	err = a.turnCall(ctx, "background", map[string]any{}, &answer)
	return answer.Background, answer.Waiting, err
}

// resendDetails gives the new details that wait to the agent until ctx ends, at each wake and each cancelResend. It acts
// only while a turn sends a prompt. When the Harness has steering, it first puts the details into the running turn, and
// the turn continues. When a steering request fails, or gives no injection, resendDetails sends no more steering
// request, and it sends the cancel. A cancel that the agent gets before it reads the prompt request does not end the
// turn. Only the goroutine of the Prompt sends the cancel, so the cancel never reaches a later turn.
func (a *Agent) resendDetails(ctx context.Context) {
	steer := a.session.Steering()
	for {
		if err := a.waitWake(ctx, cancelResend); err != nil {
			if ctx.Err() != nil {
				return
			}
			log.Printf("wait for the new details of the session %d: %v", a.id, err)
			select {
			case <-ctx.Done():
				return
			case <-time.After(cancelResend):
			}
		}
		waiting, err := a.detailsCall(ctx, "read", "", nil)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			log.Printf("read the new details of the session %d: %v", a.id, err)
			continue
		}
		if len(waiting) == 0 {
			continue
		}
		if steer {
			running, injected := a.steerDetails(ctx, waiting)
			if !running || injected {
				continue
			}
			steer = false
		}
		_ = a.session.Cancel(ctx, true)
	}
}

// steerDetails puts the details into the running turn. It gives running false while no turn sends a prompt, and
// injected true when the agent took the details. Then it removes them from the new details of the session and adds a
// prompt row with their text. Details that arrived during the request stay.
func (a *Agent) steerDetails(ctx context.Context, details []string) (running, injected bool) {
	subject := "task"
	switch a.spec.Role {
	case ResearcherRole:
		subject = "question"
	case OperatorRole:
		subject = "work"
	}
	text := detailsPrompt(subject, strings.Join(details, "\n\n"))
	running, injected, err := a.session.Steer(ctx, text)
	if err != nil {
		if ctx.Err() == nil {
			log.Printf("steer the session %d: %v", a.id, err)
		}
		return true, false
	}
	if !running || !injected {
		return running, false
	}
	row, err := compact(map[string]string{"text": text})
	if err != nil {
		log.Printf("add the details row of the session %d: %v", a.id, err)
		return true, true
	}
	if _, err := a.detailsCall(context.WithoutCancel(ctx), "steered", "", details); err != nil {
		log.Printf("remove the steered details of the session %d: %v", a.id, err)
	}
	if err := a.engine.addRow(context.WithoutCancel(ctx), a.id, "prompt", row); err != nil {
		log.Printf("add the details row of the session %d: %v", a.id, err)
	}
	return true, true
}

// takeJobState moves the held replies and the new details of j into the session.
func (a *Agent) takeJobState(j *job) {
	a.mu.Lock()
	a.replies = j.replies
	a.mu.Unlock()
	if _, err := a.detailsCall(context.Background(), "set", "", j.details); err != nil {
		log.Printf("set the new details of the session %d: %v", a.id, err)
	}
	j.replies, j.details = nil, nil
}

// handOver gives the held replies and the new details of the session back to a job.
func (a *Agent) handOver() ([]heldReply, []string) {
	details, err := a.detailsCall(context.Background(), "read", "", nil)
	if err != nil {
		log.Printf("read the new details of the session %d: %v", a.id, err)
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.replies, details
}

// takeAllDetails gives the new details that wait, joined, and clears them.
func (a *Agent) takeAllDetails() string {
	details, err := a.detailsCall(context.Background(), "take", "", nil)
	if err != nil {
		log.Printf("take the new details of the session %d: %v", a.id, err)
	}
	return strings.Join(details, "\n\n")
}

// pushDetails adds text to the new details, and wakes a turn or a background wait that runs. A wake while no turn sends a
// prompt changes nothing. It tells if the Bun server program took the text.
func (a *Agent) pushDetails(text string) bool {
	if _, err := a.detailsCall(context.Background(), "push", text, nil); err != nil {
		log.Printf("add the new details of the session %d: %v", a.id, err)
		return false
	}
	return true
}

// receiveDetails takes the new details that wait for the session old.
func (a *Agent) receiveDetails(old *Agent) {
	ctx := context.Background()
	details, err := old.detailsCall(ctx, "take", "", nil)
	if err != nil {
		log.Printf("take the new details of the session %d: %v", old.id, err)
		return
	}
	if _, err := a.detailsCall(ctx, "set", "", details); err != nil {
		log.Printf("set the new details of the session %d: %v", a.id, err)
	}
}

// restoreDetails puts taken before the new details that wait.
func (a *Agent) restoreDetails(taken string) {
	if _, err := a.detailsCall(context.Background(), "restore", taken, nil); err != nil {
		log.Printf("restore the new details of the session %d: %v", a.id, err)
	}
}

// setCannotDo gives the reason of the cannot_do call to the Bun server program, which also ends the background state.
func (a *Agent) setCannotDo(ctx context.Context, reason string) error {
	return a.session.CannotDo(ctx, reason)
}

// cannotDoReason gives the reason of the cannot_do call of the last turn, or "".
func (a *Agent) cannotDoReason(ctx context.Context) (string, error) {
	return a.session.CannotDoReason(ctx)
}

// replyText gives the reply text of the last turn after its last tool call.
func (a *Agent) replyText() string {
	return a.replyState().Text
}

// setReplied marks that the job posted a reply to target.
func (a *Agent) setReplied(target replyTarget) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.job.markReplied(target)
}

// hasReplied tells if the job posted a reply in a review thread or a conversation comment.
func (a *Agent) hasReplied() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.job.replied
}

// setAuthor sets the author of the chat messages of the reply text, or "" for no chat message.
func (a *Agent) setAuthor(author string) {
	spec := a.spec
	a.replyCall("/internal/replies/author", map[string]any{"session": a.id, "author": author, "organization": spec.Organization, "repository": spec.WorkstreamRepository, "workstream": spec.Workstream}, nil)
}

// End ends the agent and the session with reason, for example "done". Then the session frees its slot.
func (a *Agent) End(ctx context.Context, reason string) error {
	return a.end(ctx, reason, nil)
}

// endRequest is the request of the routes /end and /fail of the Bun server program for the session of a.
type endRequest struct {
	Reason    string         `json:"reason"`
	Keep      bool           `json:"keep"`
	Subject   map[string]any `json:"subject"`
	Scratch   string         `json:"scratch"`
	UntrackID string         `json:"untrackId"`
	Error     string         `json:"error,omitempty"`
}

// end ends the agent and the session with reason. keep runs after the row ends, and before the count of the session in
// the drain ends, so the kept Harness process is stored before a drain can complete. Nil closes the Harness. When
// keep != nil and end returns an error before keep ran, the caller closes the Harness.
func (a *Agent) end(ctx context.Context, reason string, keep func()) error {
	return a.finish(ctx, "end", endRequest{Reason: reason, Keep: keep != nil}, keep)
}

// finish calls the route action of the Bun server program for the session of a, and then forgets the memory of Go that
// belongs to the session.
func (a *Agent) finish(ctx context.Context, action string, request endRequest, keep func()) error {
	if keep == nil {
		a.closeHarness()
	}
	a.mu.Lock()
	a.keep = keep
	request.Subject = a.usageSubject()
	request.Scratch = a.scratch
	request.UntrackID = rand.Text()
	a.mu.Unlock()
	err := a.engine.bunCall(context.WithoutCancel(ctx), http.MethodPost, "/internal/sessions/"+strconv.FormatInt(a.id, 10)+"/"+action, request, nil)
	a.forget()
	return err
}

// forget removes the session from the memory of Go. The Bun server program released the slot and the count in the
// drain.
func (a *Agent) forget() {
	e := a.engine
	e.removeLiveAgent(a.id)
	e.tellCount()
}

// SessionEnded is the hook of the Bun server program after the row of the session ended: it tells the clients, stores
// the kept session, and starts a Curator.
func (e *Engine) SessionEnded(ctx context.Context, session string, waited bool) error {
	id, err := strconv.ParseInt(session, 10, 64)
	if err != nil {
		return refuse("Invalid session %q.", session)
	}
	row, err := e.queries.GetSession(ctx, id)
	if err != nil {
		return err
	}
	e.publish(Change{Node: new(e.node(row))})
	if waited {
		e.publish(Change{Pauses: true})
	}
	a := e.liveAgent(id)
	if a == nil {
		return nil
	}
	a.mu.Lock()
	keep := a.keep
	a.keep = nil
	a.mu.Unlock()
	if keep != nil {
		keep()
	}
	if spec := a.spec; spec.Role != CuratorRole && spec.Repository != "" {
		if err := e.startCuratorAfterEnds(ctx, spec.Repository); err != nil {
			log.Printf("start a Curator of %s: %v", spec.Repository, err)
		}
	}
	return nil
}

// Fail adds err to the Transcript, and ends the agent and the session with the reason "failed". It gives err.
func (a *Agent) Fail(ctx context.Context, err error) error {
	return errors.Join(err, a.finish(ctx, "fail", endRequest{Error: err.Error()}, nil))
}
func (a *Agent) update(params json.RawMessage, _ bool) {
	if err := a.record(params); err != nil {
		log.Printf("record an update of the session %d: %v", a.id, err)
	}
}

// record handles the update after the Bun server program handled it: it added the Transcript row, followed the turn and
// read the usage.
func (a *Agent) record(params json.RawMessage) error {
	notification, err := decodeObject(params)
	if err != nil {
		return err
	}
	kind := stringField(notification, "update", "sessionUpdate")
	ctx := context.Background()
	a.mu.Lock()
	defer a.mu.Unlock()
	a.recordSkillUse(ctx, notification, kind)
	return nil
}

// addRow asks the Bun server program to add a Transcript row of the session. The Bun server program sends the line to
// the listeners through go.sock.
func (e *Engine) addRow(ctx context.Context, session int64, kind, data string) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/transcript-rows", map[string]any{"session": session, "kind": kind, "json": data, "folded": false}, nil)
}

func (e *Engine) publishRow(row store.Transcript, folded bool) error {
	line, err := line(row, folded)
	if err != nil {
		return err
	}
	e.publish(Change{Line: &line})
	return nil
}

func (e *Engine) node(session store.Session) Node {
	var n Node
	switch session.Role {
	case LeadRole:
		n = Node{Session: session, Name: "Lead", Title: "chat session"}
	case CoordinatorRole:
		n = Node{Session: session, Name: "Coordinator", Title: "chat session"}
	case TriagerRole:
		n = Node{Session: session, Name: "Triager", Title: session.Repository}
	default:
		n = Node{Session: session, Name: session.Role}
	}
	n.Working = e.working(n)
	n.KeptUntil = e.keptUntil(session.ID)
	return n
}

func (e *Engine) working(n Node) bool {
	session := n.Session
	switch {
	case session.EndedAt.Valid:
		return false
	case n.Title == "chat session":
		e.chatsMu.Lock()
		defer e.chatsMu.Unlock()
		c, ok := e.chats[ChatKey{session.Organization, session.WorkstreamRepository, session.Workstream}]
		return ok && c.writing && (!session.QueueWait.Valid || Wait(session.QueueWait.String) == waitHarnessStart)
	}
	return !session.QueueWait.Valid || slices.Contains([]Wait{waitLocalCheck, waitInit, waitHarnessStart}, Wait(session.QueueWait.String))
}

// Tree gives the sessions of the Workstream of repository, the oldest first.
func (e *Engine) Tree(ctx context.Context, repository string, workstream int64) ([]Node, error) {
	organization, _, _ := strings.Cut(repository, "/")
	sessions, err := e.queries.ListSessions(ctx, store.ListSessionsParams{Organization: organization, WorkstreamRepository: repository, Workstream: workstream})
	if err != nil {
		return nil, err
	}
	nodes := make([]Node, 0, len(sessions))
	for _, session := range sessions {
		nodes = append(nodes, e.node(session))
	}
	return nodes, nil
}

// SessionIssueTitle gives the title of the issue of session, or nil when the session has no issue or the store has no
// copy of the issue.
func (e *Engine) SessionIssueTitle(ctx context.Context, session store.Session) (*string, error) {
	if !session.Issue.Valid {
		return nil, nil
	}
	title, err := e.queries.GetSessionIssueTitle(ctx, store.GetSessionIssueTitleParams{
		WorkstreamRepository: session.WorkstreamRepository,
		Workstream:           session.Workstream,
		Issue:                session.Issue.Int64,
		Repository:           session.Repository,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &title, nil
}

// AgentsMemory is the state of the active agent list that only the memory of Go holds. Maxes has the max of each Role.
// Writing has the chat of each chat session that has a turn that writes. Kept has the time when Mobius closes the
// kept Harness process of each ended session that it keeps.
type AgentsMemory struct {
	Maxes   map[string]int `json:"maxes"`
	Writing []WritingChat  `json:"writing"`
	Kept    []KeptSession  `json:"kept"`
}

// WritingChat is the chat of a chat session that has a turn that writes.
type WritingChat struct {
	Organization string `json:"organization"`
	Repository   string `json:"repository"`
	Workstream   int64  `json:"workstream"`
}

// KeptSession is the kept Harness process of an ended session.
type KeptSession struct {
	Session int64     `json:"session"`
	Until   time.Time `json:"until"`
}

// AgentsMemory gives the state of the active agent list that the memory of Go holds.
func (e *Engine) AgentsMemory(ctx context.Context) (AgentsMemory, error) {
	memory := AgentsMemory{Maxes: map[string]int{}, Writing: []WritingChat{}, Kept: []KeptSession{}}
	roles := e.mergedRoles()
	for _, g := range groups {
		binding, _ := roleBinding(&roles, g.role)
		memory.Maxes[g.role] = binding.Max
	}
	implementers, err := e.implementerMax(ctx)
	if err != nil {
		return AgentsMemory{}, err
	}
	memory.Maxes[ImplementerRole] = implementers
	e.chatsMu.Lock()
	for key, c := range e.chats {
		if c.writing {
			memory.Writing = append(memory.Writing, WritingChat(key))
		}
	}
	e.chatsMu.Unlock()
	e.keptMu.Lock()
	for _, k := range e.kept {
		memory.Kept = append(memory.Kept, KeptSession{Session: k.row, Until: k.keptAt.Add(keepTime)})
	}
	e.keptMu.Unlock()
	return memory, nil
}

// Listen gives a new channel that gets each change, and the function that removes the channel.
// When the channel is full, the engine removes the channel and closes it.
func (e *Engine) Listen() (<-chan Change, func()) {
	listener := make(chan Change, listenerBuffer)
	e.mu.Lock()
	defer e.mu.Unlock()
	e.listeners[listener] = true
	return listener, func() {
		e.mu.Lock()
		defer e.mu.Unlock()
		if e.listeners[listener] {
			delete(e.listeners, listener)
			close(listener)
		}
	}
}

func (e *Engine) publish(change Change) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.publishLocked(change)
	if change.Inbox != nil && change.Inbox.Kind == todoKind {
		e.publishLocked(Change{Workstreams: true})
	}
}

func (e *Engine) publishLocked(change Change) {
	for listener := range e.listeners {
		select {
		case listener <- change:
		default:
			delete(e.listeners, listener)
			close(listener)
		}
	}
}

// setTaskState moves the task like SetTaskState. It publishes a Workstream change when the task moved, because the
// Workstream list and the Tasks board show the state of the task.
func (e *Engine) setTaskState(ctx context.Context, params store.SetTaskStateParams) (int64, error) {
	return e.setTaskStateWithStart(ctx, params, "", 0, false)
}

// setTaskStateClearStart moves the task like setTaskState and clears any waiting Start of the issue in the same
// transaction.
func (e *Engine) setTaskStateClearStart(ctx context.Context, params store.SetTaskStateParams, repository string, number int64) (int64, error) {
	return e.setTaskStateWithStart(ctx, params, repository, number, true)
}

func (e *Engine) setTaskStateWithStart(ctx context.Context, params store.SetTaskStateParams, repository string, number int64, clearStart bool) (int64, error) {
	var moved, clearedQueue, change int64
	var task store.Task
	if clearStart {
		e.copyWrite.Lock()
	}
	err := e.inTx(ctx, func(q *store.Queries) error {
		var err error
		moved, err = q.SetTaskState(ctx, params)
		if err != nil || moved == 0 {
			return err
		}
		if task, change, err = addTaskLabelsChange(ctx, q, params.ID); err != nil {
			return err
		}
		if clearStart {
			if _, err := q.ClearIssueStart(ctx, store.ClearIssueStartParams{Repository: repository, Number: number}); err != nil {
				return err
			}
		}
		if !afterReview(params.State) {
			if clearedQueue, err = q.ClearTaskMergeQueuedAt(ctx, params.ID); err != nil {
				return err
			}
		}
		return nil
	})
	if clearStart {
		e.copyWrite.Unlock()
	}
	if err != nil {
		return 0, err
	}
	if moved > 0 {
		if clearedQueue > 0 {
			if pubErr := e.publishMergeQueue(ctx, task.Repository, task); pubErr != nil {
				return moved, pubErr
			}
		}
		e.publish(Change{Workstreams: true})
		return moved, e.sendLabelsNow(ctx, task.Repository, change)
	}
	return moved, nil
}

// changeTask runs write, which changes a value of the row of the task id that the state labels read, and adds the
// outgoing change of the state labels in the same transaction. It gives the number of the rows that write changed, the
// task, and the id of the change. A write that changed no row adds no change.
func (e *Engine) changeTask(ctx context.Context, id int64, write func(q *store.Queries) (int64, error)) (int64, store.Task, int64, error) {
	var task store.Task
	var moved, change int64
	err := e.inTx(ctx, func(q *store.Queries) error {
		var err error
		if moved, err = write(q); err != nil || moved == 0 {
			return err
		}
		task, change, err = addTaskLabelsChange(ctx, q, id)
		return err
	})
	return moved, task, change, err
}

// writeTask is changeTask, and it sends the change at once. It gives the number of the rows that write changed.
func (e *Engine) writeTask(ctx context.Context, id int64, write func(q *store.Queries) (int64, error)) (int64, error) {
	moved, task, change, err := e.changeTask(ctx, id, write)
	if err != nil || moved == 0 {
		return 0, err
	}
	return moved, e.sendLabelsNow(ctx, task.Repository, change)
}

// queueTask moves the task like QueueTask. It publishes a Workstream change when the task moved.
func (e *Engine) queueTask(ctx context.Context, params store.QueueTaskParams) (int64, error) {
	moved, err := e.writeTask(ctx, params.ID, func(q *store.Queries) (int64, error) { return q.QueueTask(ctx, params) })
	if err == nil && moved > 0 {
		e.publish(Change{Workstreams: true})
	}
	return moved, err
}

// requeueTask moves the task like RequeueTask. It publishes a Workstream change when the task moved.
func (e *Engine) requeueTask(ctx context.Context, id int64) (int64, error) {
	moved, err := e.writeTask(ctx, id, func(q *store.Queries) (int64, error) { return q.RequeueTask(ctx, id) })
	if err == nil && moved > 0 {
		e.publish(Change{Workstreams: true})
	}
	return moved, err
}

// startTaskWorker moves the task like StartTaskWorker. It publishes a Workstream change when the task moved.
func (e *Engine) startTaskWorker(ctx context.Context, params store.StartTaskWorkerParams) (int64, error) {
	task, err := e.queries.GetTask(ctx, params.ID)
	if err != nil {
		return 0, err
	}
	moved, err := e.writeTask(ctx, params.ID, func(q *store.Queries) (int64, error) { return q.StartTaskWorker(ctx, params) })
	if err == nil && moved > 0 {
		if task.MergeQueuedAt.Valid {
			if pubErr := e.publishMergeQueue(ctx, task.Repository, task); pubErr != nil {
				return moved, pubErr
			}
		}
		e.publish(Change{Workstreams: true})
	}
	return moved, err
}

// setTaskWorker stores the Worker of the task and its input like SetTaskWorker. The Worker can change the state labels.
func (e *Engine) setTaskWorker(ctx context.Context, params store.SetTaskWorkerParams) error {
	_, err := e.writeTask(ctx, params.ID, func(q *store.Queries) (int64, error) { return 1, q.SetTaskWorker(ctx, params) })
	return err
}

// endTaskRow ends the task like EndTask and adds the outgoing change of the state labels. It gives the id of the change,
// which the caller sends after it stopped the Worker of the task.
func (e *Engine) endTaskRow(ctx context.Context, id int64) (int64, error) {
	_, _, change, err := e.changeTask(ctx, id, func(q *store.Queries) (int64, error) { return 1, q.EndTask(ctx, id) })
	return change, err
}

// stopEvent is the quiet Lead event that a stop of the task writes in its transaction.
type stopEvent struct {
	kind, text string
	links      []ChatLink
}

// errNotStopped ends the transaction of a stop that changed no row.
var errNotStopped = errors.New("the task is not live")

// stopTaskRow stops the task like StopTask and adds the outgoing change of the state labels. It gives the number of
// the rows that it changed and the id of the change, which the caller sends after it stopped the Worker of the task.
func (e *Engine) stopTaskRow(ctx context.Context, task store.Task, event *stopEvent) (int64, int64, error) {
	if event == nil {
		moved, _, change, err := e.changeTask(ctx, task.ID, func(q *store.Queries) (int64, error) { return q.StopTask(ctx, task.ID) })
		return moved, change, err
	}
	var moved, change int64
	err := e.addLeadEventWith(ctx, task.WorkstreamRepository, task.Workstream, task.Repository, sql.NullInt64{Int64: task.Issue, Valid: true}, event.kind, event.text, event.links, func(q *store.Queries) error {
		var err error
		if moved, err = q.StopTask(ctx, task.ID); err != nil || moved == 0 {
			return errors.Join(err, errNotStopped)
		}
		_, change, err = addTaskLabelsChange(ctx, q, task.ID)
		return err
	})
	if errors.Is(err, errNotStopped) {
		return 0, 0, nil
	}
	return moved, change, err
}

// dismissReadyForReview dismisses the ready for review Inbox items of the issue of the task, when from is
// ready_for_review. A caller calls it after the task left ready_for_review for good, so that a task that goes back
// keeps its item.
func (e *Engine) dismissReadyForReview(ctx context.Context, task store.Task, from string) error {
	if from != "ready_for_review" {
		return nil
	}
	return e.dismissIssueItems(ctx, task.Repository, task.Issue, readyForReviewKind)
}

//go:embed prompts/retry.md
var retryPrompt string

const (
	// maxRetries is the number of retry prompts that a session gets. The next hang stops the session.
	maxRetries = 3
	// retryAdvice is the line of the retry prompt for a Role that has no Mobius tool to tell that it cannot do the work.
	retryAdvice = "If you cannot do the work, say so in your reply and give the reason."
	// implementerRetryAdvice is the line of the retry prompt of the Implementer.
	implementerRetryAdvice = "If you cannot do the work, call `cannot_do` with the reason."
)

// hangTimeout is the time with no activity after which a running turn is hung.
var hangTimeout = 15 * time.Minute

// errHung is the error of a prompt that hung after the last retry.
var errHung = errors.New("the agent had no activity after the last retry")

func retryText(role string) string {
	if role == ImplementerRole {
		return fmt.Sprintf(retryPrompt, implementerRetryAdvice)
	}
	return fmt.Sprintf(retryPrompt, retryAdvice)
}

// addNote adds a row of Mobius with text to the Transcript.
func (a *Agent) addNote(ctx context.Context, text string) error {
	row, err := compact(map[string]string{"text": text})
	if err != nil {
		return err
	}
	return a.engine.addRow(ctx, a.id, "check", row)
}

// hungText tells the Owner that Mobius stopped the session after its hangs.
func (a *Agent) hungText() string {
	spec := a.spec
	text := fmt.Sprintf("Mobius stopped the %s session %d. It had no activity after %d retries.", spec.Role, a.id, maxRetries)
	if spec.Issue.Valid {
		text += fmt.Sprintf(" The session worked on #%d.", spec.Issue.Int64)
	}
	return text
}

// endHung ends the session after the hang that follows the last retry.
func (a *Agent) endHung(ctx context.Context) error {
	return a.End(ctx, "hung")
}

// endHungTask ends the session of the task after the hang that follows the last retry. It hands the task to a human
// with a stop event for the Lead, a comment and an Inbox item.
func (e *Engine) endHungTask(ctx context.Context, a *Agent, task store.Task, title string) error {
	spec := a.spec
	reason := fmt.Sprintf("the %s session %d had no activity after %d retries. Mobius stopped the session and added mobius:needs-human.", spec.Role, a.id, maxRetries)
	return errors.Join(a.End(ctx, "hung"), e.handOverFailed(ctx, task, title, reason, "Session hung", "The agent session had no activity after the last retry. Mobius stopped the session.", stopNotice{
		reason: fmt.Sprintf("The %s session hung", spec.Role),
		text:   a.hungText(),
		next:   "Resume to start a new session.",
	}))
}
