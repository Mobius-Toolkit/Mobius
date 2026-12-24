package engine

import (
	"context"
	"database/sql"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coder/acp-go-sdk"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/runner"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

// toolsTimeout is the time that a Claude Code session has for its first tools/list.
var toolsTimeout = 30 * time.Second

// listenerBuffer is the number of changes that the channel of a listener holds.
const listenerBuffer = 256

// cancelResend is the time between two tries to give the same new details to a turn that runs.
const cancelResend = time.Second

// errNoTools is the error of a Claude Code session that gets no tools/list (Mobius-rust#254).
var errNoTools = errors.New("the session sent no tools/list, so it has no Mobius tools")

// Spec is the session of an agent.
type Spec struct {
	// Role is a Role of the sessions table, for example LeadRole. The session runs on the Role binding of its Role.
	Role string
	// Organization is the owner of Repository. The Coordinator chat has an organization and an empty Repository.
	Organization string
	Repository   string
	// WorkstreamRepository is the repository of the Workstream issue. An empty value means Repository.
	WorkstreamRepository string
	// Workstream is the number of the Workstream issue. The Triager has 0.
	Workstream int64
	// Issue is the one issue that the session works on.
	Issue sql.NullInt64
	// Parent is the session of the agent that started this session.
	Parent sql.NullInt64
	// Task is the id of the queued task of the session, or 0. The session waits for its slot at the place of the task in the queue.
	Task int64
	// PullRequest is the pull request that the Implementer of a fix round or a conflict round, or the Reviewer, works
	// on, or 0.
	PullRequest int64
	// Continues tells that the Implementer round can continue the kept session of its task.
	Continues bool
	// CIFix tells that the next turn of the Lead chat is for the event of a CI fix issue, so the Lead session waits for
	// its slot at the CI rank.
	CIFix bool
	// Tracked tells that the drain counts the session from a tryTrack of the caller.
	Tracked bool
	// Dir is the working directory of the agent. With an empty Dir, Start makes scratch/<session id> below the data
	// directory, the agent works there, and the end of the session removes that directory.
	Dir string
}

// Agent is a live agent session. It records its Transcript.
type Agent struct {
	engine *Engine
	id     int64
	spec   Spec
	// binding is the Role binding that newAgent read. The session keeps it after a change of the Role settings.
	binding config.RoleBinding
	// level is the level of binding: LevelTask, LevelWorkstream or LevelRole.
	level   string
	key     string
	session *runner.Session
	// queuedAt is the time when the session was added.
	queuedAt string
	// slot is the Role of the slot that the session holds, or "".
	slot string
	// slotBinding is the id of the Implementer binding of the slot, or 0 for the first binding.
	slotBinding int64
	// slotTicket is the id of the slot in the Bun server program.
	slotTicket int64
	// tracked tells that the drain counts the session.
	tracked bool
	// uncounted tells that the session waits for the end of a pause and the drain does not count it. It and tracked
	// are never both true.
	uncounted bool

	// maintenance is the maintenance Workstream of the organization of a Curator at the start of the session. Its
	// number is 0 when the organization has none, and when Mobius needs the issue repository in the config.
	maintenance issueAt
	// skills tells if the Workstream of a Lead has the label mobius:skills at the start of the session.
	skills bool
	// issues is the number of task issues that the Curator created. issuesMu holds the calls that create one.
	issues   int
	issuesMu sync.Mutex
	// issueTitles are the titles of the task issues that the Curator created. issuesMu holds them.
	issueTitles []string
	// leadIssues are the issues that the Lead tool create_issue created or creates in the session. issuesMu holds them.
	leadIssues map[leadIssueKey]*leadIssue

	// scratch is the directory of the session below scratch/, or "".
	scratch string

	mu       sync.Mutex
	prompted bool
	// acpPrompted tells that the ACP session got at least one prompt, across continued rounds too.
	acpPrompted bool
	// turn tells that a turn runs: Prompt sent its text and the agent did not end the turn.
	turn bool
	// activity is the time of the last activity of the agent, or of the last prompt.
	activity time.Time
	// subagent tells that the current prompt started a background subagent.
	subagent bool
	// background tells that the session started a background task and the agent did not tell with background_state
	// that it ended. subagentCalls are the ids of the tool calls of subagents.
	background    bool
	subagentCalls map[string]struct{}
	// autonomous tells that a turn runs that no prompt of Mobius started.
	autonomous bool
	// autonomousEnd is the time of the end of an autonomous turn while a prompt runs, until the next work update.
	// Otherwise it is zero.
	autonomousEnd time.Time
	// ended gets a value at each autonomousEnd.
	ended chan struct{}
	// stopRequested tells that a stop came while no turn ran. Prompt takes it before it sends its text.
	stopRequested bool
	// stopped gets a value at each stop that comes while no turn runs, so a wait for a pause ends.
	stopped chan struct{}
	// pauseWaiting tells that Prompt waits for the end of a pause and sends nothing. A stop then ends the wait, also
	// while turn is true for a retry.
	pauseWaiting bool
	// saving tells that the prompt is the save prompt of a chat that closes. Such a prompt waits for no pause.
	saving bool
	// retries is the number of retry prompts that Prompt sent since the last normal end of a turn.
	retries int
	// details are the new details from the Owner that the next prompt of the Implementer or the Researcher carries.
	details []string
	// wake tells the running Prompt, or the sleep of waitBackground, that new details wait. Only the goroutine of that
	// Prompt sends the cancel, so the cancel never reaches a later turn.
	wake chan struct{}
	// chunk is the JSON of the last Transcript row while that row is a message chunk or a thought chunk, and chunkID is its id.
	chunk   map[string]any
	chunkID int64
	// copiedSkills are the names of the skills that exportSkills copied into the session. skillCalls are the
	// toolCallId values that have a skill_uses row.
	copiedSkills []string
	skillCalls   map[string]bool
	// resetHint is the last _claude/rateLimit.resetsAt of a usage update of the session, or zero.
	resetHint time.Time
	// limited tells that a usage update of the turn of a prompt has the rate limit status "rejected" with no overage in
	// use. The agent message chunks that follow are the raw text of the usage limit. It ends with the turn.
	limited bool
	// limitText is the raw text of the usage limit of Antigravity, or of the subscription error of Claude Code, in the
	// reply text, or "".
	limitText string
	// subscription tells that the reply text of the last turn is the subscription error of Claude Code. It stays after
	// the turn, so the chat can read it when the session fails. The next prompt clears it.
	subscription bool
	// account is the label and the detail of the last account notification that is not the Claude subscription, or ""
	// after a notification of the Claude subscription.
	account string
	// delivery is the id of the chat message of the turn that has no delivery time yet, or 0.
	delivery int64
	// author is the author of the chat messages that the reply text adds to the chat of the session, or "" when the
	// reply text goes only to the Transcript.
	author string
	// message is the id of the chat message that the reply text grows until the next prompt or tool call, or 0.
	message int64
	// reply is the reply text of the turn after its last tool call.
	reply strings.Builder
	// cannotDo is the reason of the cannot_do of the Implementer in the last turn, or "".
	cannotDo string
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
func (e *Engine) Start(ctx context.Context, spec Spec) (*Agent, error) {
	a, err := e.addAgent(ctx, spec)
	if err != nil {
		return nil, err
	}
	// The end of a session must also work after the end of ctx.
	ended := context.WithoutCancel(ctx)
	if spec.Dir == "" {
		a.scratch = filepath.Join(e.config.DataDir, "scratch", strconv.FormatInt(a.id, 10))
		a.spec.Dir = a.scratch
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
func (e *Engine) addAgent(ctx context.Context, spec Spec) (*Agent, error) {
	a, err := e.newAgent(ctx, spec)
	if err != nil {
		return nil, err
	}
	if err := a.waitForSlot(ctx); err != nil {
		return nil, err
	}
	return a, nil
}

// newAgent adds the session of spec. The agent holds no slot yet.
func (e *Engine) newAgent(ctx context.Context, spec Spec) (*Agent, error) {
	if spec.WorkstreamRepository == "" {
		spec.WorkstreamRepository = spec.Repository
	}
	roles := e.mergedRoles()
	binding, level, err := e.sessionBinding(ctx, &roles, spec)
	if err != nil {
		return nil, err
	}
	worker := workerRoles[spec.Role]
	if !worker && !spec.Tracked && !e.track(spec.Role) {
		return nil, refuse("Mobius restarts for an upgrade.")
	}
	session, err := e.queries.AddSession(ctx, store.AddSessionParams{
		Role:                 spec.Role,
		Harness:              string(binding.Harness),
		Model:                binding.Model,
		Effort:               sql.NullString{String: binding.Effort, Valid: binding.Effort != ""},
		Organization:         spec.Organization,
		Repository:           spec.Repository,
		WorkstreamRepository: spec.WorkstreamRepository,
		Workstream:           spec.Workstream,
		Issue:                spec.Issue,
		Parent:               spec.Parent,
		StartedAt:            now(),
	})
	if err != nil {
		if !worker {
			e.untrack()
		}
		return nil, err
	}
	e.publish(Change{Node: new(e.node(session))})
	a := &Agent{engine: e, id: session.ID, spec: spec, binding: binding, level: level, tracked: !worker, queuedAt: session.StartedAt, wake: make(chan struct{}, 1), stopped: make(chan struct{}, 1), ended: make(chan struct{}, 1)}
	e.addLiveAgent(a)
	return a, nil
}

// waitForSlot waits for a slot of the Role of a, and starts the session. A failed wait ends the session, like Start.
func (a *Agent) waitForSlot(ctx context.Context) error {
	e := a.engine
	ended := context.WithoutCancel(ctx)
	if err := e.takeSlot(ctx, a); err != nil {
		a.endStep(ctx, "queue", a.queuedAt, sql.NullInt64{}, err)
		switch {
		case errors.Is(err, ErrLeftQueue):
			return errors.Join(err, a.End(ended, "declined"))
		case ctx.Err() != nil:
			return errors.Join(err, a.End(ended, "stopped"))
		}
		return a.Fail(ended, err)
	}
	startedAt := now()
	waited, err := e.waitsForPause(ctx, a.id)
	var started store.Session
	if err == nil {
		started, err = e.queries.StartSession(ctx, store.StartSessionParams{StartedAt: startedAt, ID: a.id})
	}
	if err != nil {
		a.endStep(ctx, "queue", a.queuedAt, sql.NullInt64{}, err)
		if ctx.Err() != nil {
			return errors.Join(err, a.End(ended, "stopped"))
		}
		return a.Fail(ended, err)
	}
	e.publish(Change{Node: new(e.node(started))})
	if waited {
		e.publish(Change{Pauses: true})
	}
	if err := a.addStep(ctx, "queue", a.queuedAt, startedAt, sql.NullInt64{}, ""); err != nil {
		log.Printf("add the queue wait of the session %d: %v", a.id, err)
	}
	return nil
}

// open copies the skills into the directory of the session, starts the Harness there and configures the session. A Claude Code session with no
// tools/list in toolsTimeout has no Mobius tools (Mobius-rust#254), so open starts its Harness again, at most
// max_worker_restarts times.
func (a *Agent) open(ctx context.Context) error {
	binding := a.binding
	if err := a.copySkills(ctx); err != nil {
		return err
	}
	for restart := 0; ; restart++ {
		if err := a.startHarness(ctx); err != nil {
			return err
		}
		if binding.Harness != config.ClaudeCode || a.listed(ctx) {
			return a.session.Configure(ctx, binding.Model, binding.Effort)
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if restart == a.engine.config.MaxWorkerRestarts {
			return errNoTools
		}
		a.closeHarness()
		if err := a.addError(ctx, "The session sent no tools/list, so it has no Mobius tools. Mobius starts the session again."); err != nil {
			return err
		}
	}
}

// listed tells if the session sent its first tools/list in toolsTimeout.
func (a *Agent) listed(ctx context.Context) bool {
	waitCtx, cancel := context.WithTimeout(ctx, toolsTimeout)
	defer cancel()
	return a.engine.waitMCPListed(waitCtx, a.key)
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

// startHarness opens a new session key with the tools of the Role, and starts the Harness with it.
func (a *Agent) startHarness(ctx context.Context) error {
	e := a.engine
	spec := a.spec
	if spec.Role == CuratorRole {
		var err error
		if a.maintenance, err = e.organizationMaintenance(ctx, spec.Organization); err != nil && !Refused(err) {
			return err
		}
	}
	if spec.Role == LeadRole {
		copied, err := e.queries.GetCopiedWorkstream(ctx, store.GetCopiedWorkstreamParams{Repository: spec.Repository, Number: spec.Workstream})
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		a.skills = copied.Skills
	}
	key, err := e.openMCPKey(ctx, a.id, spec.Role, true)
	if err != nil {
		return err
	}
	a.key = key
	tokenURL := ghTokenURL(e.agents.Addr, a.key)
	ghMark := ""
	if spec.Role == LeadRole {
		lead := caller{role: LeadRole, repository: spec.Repository, workstream: spec.Workstream}
		mark := runner.GHMark{Repository: spec.Repository}
		var err error
		if mark.Here, err = e.mark(ctx, lead, spec.Repository); err != nil {
			return err
		}
		if mark.Elsewhere, err = e.mark(ctx, lead, ""); err != nil {
			return err
		}
		if ghMark, err = mark.Encode(); err != nil {
			return err
		}
	}
	var servers []runner.MCPServer
	if spec.Role == OperatorRole {
		ids, err := e.workstreamMcpServerIDs(ctx, spec.Repository, spec.Workstream)
		if err != nil {
			return err
		}
		if len(ids) > 0 {
			if servers, err = e.operatorMcpServers(ctx, spec.Repository, spec.Workstream); err != nil {
				return err
			}
		}
	}
	starting, err := e.setQueueWait(ctx, a.id, queueWait{waitHarnessStart, "starts " + runner.Program(a.binding.Harness)})
	if err != nil {
		return err
	}
	e.publish(Change{Node: new(e.node(starting))})
	socket := e.bunSocket.Load()
	if socket == nil {
		return fmt.Errorf("the Bun server program has no socket")
	}
	session, err := runner.Start(ctx, *socket, a.binding.Harness, a.binding.Context, shortCacheRole(spec.Role), chromeRole(spec.Role, a.binding.Harness), spec.Dir, e.config.DataDir, mcpURL(e.agents.Addr, a.key), servers, tokenURL, ghMark, portURL(e.agents.Addr, a.key), a.update)
	started, clearErr := e.setQueueWait(ctx, a.id, queueWait{})
	if err != nil {
		return err
	}
	a.session = session
	session.SetAuth(a.authStatus)
	if clearErr != nil {
		return clearErr
	}
	e.publish(Change{Node: new(e.node(started))})
	return e.queries.SetACPSessionID(ctx, store.SetACPSessionIDParams{AcpSessionID: sql.NullString{String: session.ID(), Valid: true}, ID: a.id})
}

// closeHarness ends the Harness process and the session key.
func (a *Agent) closeHarness() {
	// The session is nil when the Harness did not start.
	if a.session != nil {
		a.session.Close()
	}
	if a.key != "" {
		a.engine.closeMCPKey(a.key)
		a.key = ""
	}
}

// continueSession takes the Harness process and the MCP key of a kept session, so that the tools and the
// session/update notifications act for the row of a.
func (a *Agent) continueSession(ctx context.Context, k *keptSession) error {
	a.mu.Lock()
	a.acpPrompted = k.acpPrompted
	a.mu.Unlock()
	a.session = k.session
	a.key = k.key
	a.binding = k.binding
	a.usageCall("/internal/usage/continue", map[string]any{"from": k.row, "to": a.id})
	a.report = k.report
	a.addSessionSkills(ctx, k.copiedSkills)
	a.session.SetUpdates(a.update)
	a.session.SetAuth(a.authStatus)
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

// Prompt adds text to the Transcript, sends it with images, and holds until the turn ends. The Transcript row has
// only the type and the size of each image. When the agent cannot read images, Prompt sends a note in place of them.
// While the Harness has a pause, Prompt waits for its end before it sends text, and a stop ends the wait. After a usage
// limit, Prompt sends text again after the end of the pause. The save prompt of a closing chat waits for no pause: it is
// not sent during a pause, and a usage limit of it ends Prompt with no second send.
func (a *Agent) Prompt(ctx context.Context, text string, images []Image) error {
	if len(images) > 0 && !a.session.ImagesSupported() {
		text += imagesNote(text, len(images))
		images = nil
	}
	retrying := false
	lead := ""
	for {
		if !retrying {
			err := a.waitQuiet(ctx)
			if errors.Is(err, errStopped) {
				a.takeStop()
				return nil
			}
			if errors.Is(err, errCannotDone) {
				return nil
			}
			if errors.Is(err, errHung) {
				var retry string
				retry, err = a.retryHang(ctx)
				text = retry + "\n\n" + lead + text
				lead = ""
			}
			if err != nil {
				return err
			}
		}
		row, err := compact(promptRow(lead+text, images))
		if err != nil {
			return err
		}
		paused, err := a.engine.harnessPause(ctx, a.binding.Harness)
		if err != nil {
			return err
		}
		if paused != nil {
			if a.isSaving() {
				a.clearTurn()
				return nil
			}
			a.setPauseWaiting(true)
			err := a.waitForPause(ctx, a.stopped)
			a.setPauseWaiting(false)
			if errors.Is(err, errStopped) {
				a.clearTurn()
				a.takeStop()
				return nil
			}
			if err != nil {
				return err
			}
		}
		a.mu.Lock()
		if a.stopRequested {
			a.stopRequested = false
			a.mu.Unlock()
			return nil
		}
		err = a.engine.addRow(ctx, a.id, "prompt", row, !a.prompted)
		a.prompted = true
		a.acpPrompted = true
		a.chunk = nil
		a.message = 0
		a.reply.Reset()
		a.cannotDo = ""
		a.limited = false
		a.limitText = ""
		a.subscription = false
		if err != nil {
			a.mu.Unlock()
			return err
		}
		a.turn = true
		a.usageCall("/internal/usage/turn-start", map[string]any{"session": a.id})
		a.subagent = false
		a.autonomousEnd = time.Time{}
		a.activity = time.Now()
		a.mu.Unlock()
		resendCtx, stopResend := context.WithCancel(ctx)
		resent := make(chan struct{})
		go func() {
			defer close(resent)
			a.resendCancel(resendCtx)
		}()
		err = a.sendPrompt(ctx, lead+text, images)
		stopResend()
		<-resent
		// While a retry runs, turn stays true, so a late update of the hung turn is no autonomous turn.
		retrying = errors.Is(err, errHung) && a.retries < maxRetries
		a.mu.Lock()
		var incomplete *errIncomplete
		if errors.As(err, &incomplete) && a.limited {
			err = nil
		}
		// The adapter of Claude Code ends a turn that the subscription cannot serve with the error "Authentication
		// required", also when it sent no reply text.
		var requestErr *acp.RequestError
		authRequired := acp.NewAuthRequired(nil)
		if a.binding.Harness == config.ClaudeCode && errors.As(err, &requestErr) && requestErr.Code == authRequired.Code && requestErr.Message == authRequired.Message {
			a.subscription = true
			err = nil
		}
		if err == nil {
			a.retries = 0
		}
		wasLimited := a.limited && a.binding.Harness == config.Antigravity || a.subscription
		limitText := a.limitText
		subscription := a.subscription
		if !retrying {
			a.turn = false
			a.limited = false
			a.limitText = ""
		}
		a.mu.Unlock()
		if err == nil {
			if wasLimited {
				if err := a.pauseForReplyLimit(ctx, limitText, subscription); err != nil {
					return err
				}
				if a.isSaving() {
					return nil
				}
				continue
			}
			return nil
		}
		if errors.Is(err, errHung) {
			if text, err = a.retryHang(ctx); err != nil {
				return err
			}
			images = nil
			lead = ""
			continue
		}
		if incomplete != nil {
			if a.retries >= maxRetries {
				return errors.Join(fmt.Errorf("the turn ended with the stop reason %s after %d retries", incomplete.reason, maxRetries), a.addNote(ctx, fmt.Sprintf("The turn ended with the stop reason %s after %d retries. Mobius sends no more retries.", incomplete.reason, maxRetries)))
			}
			a.retries++
			if err := a.addNote(ctx, fmt.Sprintf("The turn ended with the stop reason %s before the work was complete. Mobius sends retry %d of %d.", incomplete.reason, a.retries, maxRetries)); err != nil {
				return err
			}
			lead = fmt.Sprintf(incompletePrompt, incomplete.reason) + "\n\n"
			continue
		}
		limited, limitErr := a.pauseForLimit(ctx, err)
		if limitErr != nil {
			return errors.Join(err, limitErr)
		}
		if !limited {
			return err
		}
		if a.isSaving() {
			return nil
		}
	}
}

// stop asks the agent to end the turn that runs. While no turn runs, or while Prompt waits for a pause, stop only sets
// stopRequested, so Prompt sends no prompt and no cancel reaches an autonomous turn.
func (a *Agent) stop(ctx context.Context) error {
	a.mu.Lock()
	if !a.turn || a.pauseWaiting {
		a.stopRequested = true
		a.mu.Unlock()
		select {
		case a.stopped <- struct{}{}:
		default:
		}
		return nil
	}
	a.mu.Unlock()
	return a.cancel(ctx)
}

// setDelivery sets the message that gets its delivery time at the first work update of the next turn.
func (a *Agent) setDelivery(id int64) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.delivery = id
}

// deliver gives the message of setDelivery its delivery time, unless it has the time already.
func (a *Agent) deliver(ctx context.Context) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.deliverLocked(ctx)
}

// deliverLocked is deliver for a caller that holds a.mu.
func (a *Agent) deliverLocked(ctx context.Context) error {
	if a.delivery == 0 {
		return nil
	}
	if err := a.engine.deliverMessage(ctx, a.delivery); err != nil {
		return err
	}
	a.delivery = 0
	return nil
}

func (a *Agent) setPauseWaiting(waiting bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.pauseWaiting = waiting
}

// clearTurn ends the turn that a retry kept open, when Prompt gives up the retry with no send.
func (a *Agent) clearTurn() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.turn = false
	a.limited = false
	a.limitText = ""
	a.subscription = false
}

// endedWithSubscriptionError tells if the last turn of a ended with the subscription error of Claude Code.
func (a *Agent) endedWithSubscriptionError() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.subscription
}

// setSaving tells that the next prompts are the save prompt of a chat that closes, or that they are not.
func (a *Agent) setSaving(saving bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.saving = saving
}

func (a *Agent) isSaving() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.saving
}

// takeStop clears stopRequested.
func (a *Agent) takeStop() {
	a.mu.Lock()
	a.stopRequested = false
	a.mu.Unlock()
}

// cancel asks the agent to end the turn that runs.
func (a *Agent) cancel(ctx context.Context) error {
	return a.session.Cancel(ctx)
}

// resendCancel gives the new details that wait to the agent until ctx ends, at each wake and each cancelResend. When
// the Harness has steering, it first puts the details into the running turn, and the turn continues. When a steering
// request fails, or gives no injection, resendCancel sends no more steering request, and it sends the cancel. A cancel
// that the agent gets before it reads the prompt request does not end the turn.
func (a *Agent) resendCancel(ctx context.Context) {
	ticker := time.NewTicker(cancelResend)
	defer ticker.Stop()
	steer := a.session.Steering()
	for {
		select {
		case <-ctx.Done():
			return
		case <-a.wake:
		case <-ticker.C:
		}
		a.mu.Lock()
		waiting := slices.Clone(a.details)
		a.mu.Unlock()
		if len(waiting) == 0 {
			continue
		}
		if steer {
			if a.steerDetails(ctx, waiting) {
				continue
			}
			steer = false
		}
		_ = a.cancel(ctx)
	}
}

// steerDetails puts the details into the running turn, and gives true when the agent took them. Then it removes them
// from a.details and adds a prompt row with their text. Details that arrived during the request stay.
func (a *Agent) steerDetails(ctx context.Context, details []string) bool {
	subject := "task"
	switch a.spec.Role {
	case ResearcherRole:
		subject = "question"
	case OperatorRole:
		subject = "work"
	}
	text := detailsPrompt(subject, strings.Join(details, "\n\n"))
	injected, err := a.session.Steer(ctx, text)
	if err != nil && ctx.Err() == nil {
		log.Printf("steer the session %d: %v", a.id, err)
	}
	if !injected {
		return false
	}
	row, err := compact(promptRow(text, nil))
	if err != nil {
		log.Printf("add the details row of the session %d: %v", a.id, err)
		return true
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if len(a.details) >= len(details) && slices.Equal(a.details[:len(details)], details) {
		a.details = a.details[len(details):]
	}
	a.chunk = nil
	if err := a.engine.addRow(context.WithoutCancel(ctx), a.id, "prompt", row, false); err != nil {
		log.Printf("add the details row of the session %d: %v", a.id, err)
	}
	return true
}

// replyText gives the reply text of the last turn after its last tool call.
func (a *Agent) replyText() string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.reply.String()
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
	a.mu.Lock()
	defer a.mu.Unlock()
	a.author = author
}

// End ends the agent and the session with reason, for example "done". Then the session frees its slot.
func (a *Agent) End(ctx context.Context, reason string) error {
	return a.end(ctx, reason, nil)
}

// end ends the agent and the session with reason. keep runs after the row ends, and before release frees the drain
// count, so the kept Harness process is stored before a drain can complete. Nil closes the Harness. When keep != nil
// and end returns an error before keep ran, the caller closes the Harness.
func (a *Agent) end(ctx context.Context, reason string, keep func()) error {
	if keep == nil {
		a.closeHarness()
	}
	defer a.release()
	a.usageCall("/internal/usage/end", map[string]any{"session": a.id, "subject": a.usageSubject(), "keep": keep != nil})
	if a.scratch != "" {
		if err := os.RemoveAll(a.scratch); err != nil {
			return err
		}
	}
	waited, err := a.engine.waitsForPause(ctx, a.id)
	if err != nil {
		return err
	}
	session, err := a.engine.queries.EndSession(ctx, endParams(a.id, reason))
	if err != nil {
		return err
	}
	a.engine.publish(Change{Node: new(a.engine.node(session))})
	if waited {
		a.engine.publish(Change{Pauses: true})
	}
	if keep != nil {
		keep()
	}
	if spec := a.spec; spec.Role != CuratorRole && spec.Repository != "" {
		if err := a.engine.startCuratorAfterEnds(ctx, spec.Repository); err != nil {
			log.Printf("start a Curator of %s: %v", spec.Repository, err)
		}
	}
	return nil
}

// release frees the slot of the session and its count in the drain.
func (a *Agent) release() {
	a.engine.removeLiveAgent(a.id)
	if a.slot != "" {
		a.engine.releaseSlot(a.slotTicket)
		a.slot, a.slotTicket = "", 0
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.tracked {
		a.engine.untrack()
		a.tracked = false
	}
	if a.uncounted {
		_ = a.engine.changeCount(a.engine.queries.DeleteUncountedDrainSession)
		a.engine.holdUncounted(a, false)
		a.uncounted = false
	}
}

// Fail adds err to the Transcript, and ends the agent and the session with the reason "failed". It gives err.
func (a *Agent) Fail(ctx context.Context, err error) error {
	return errors.Join(err, a.addError(ctx, err.Error()), a.End(ctx, "failed"))
}

func (a *Agent) addError(ctx context.Context, message string) error {
	row, err := compact(map[string]string{"message": message})
	if err != nil {
		return err
	}
	return a.engine.addRow(ctx, a.id, "error", row, false)
}

func (a *Agent) update(params json.RawMessage, late bool) {
	if err := a.record(params, late); err != nil {
		log.Printf("record an update of the session %d: %v", a.id, err)
	}
}

// record adds the update to the Transcript. A message chunk or a thought chunk that follows a chunk of the same kind
// joins the row of that chunk.
func (a *Agent) record(params json.RawMessage, late bool) error {
	notification, err := decodeObject(params)
	if err != nil {
		return err
	}
	kind := stringField(notification, "update", "sessionUpdate")
	content, ok := field(notification, "update", "content", "text").(string)
	isChunk := ok && (kind == "agent_message_chunk" || kind == "agent_thought_chunk")
	ctx := context.Background()
	a.mu.Lock()
	defer a.mu.Unlock()
	a.track(notification, kind, late)
	if kind == "usage_update" {
		a.usageCall("/internal/usage/update", map[string]any{"session": a.id, "harness": a.binding.Harness, "turn": a.turn, "update": notification["update"]})
	}
	a.recordSkillUse(ctx, notification, kind)
	// The unit of resetsAt is Unix seconds.
	if resetsAt, ok := field(notification, "update", "_meta", "_claude/rateLimit", "resetsAt").(json.Number); ok {
		if seconds, err := resetsAt.Int64(); err == nil {
			a.resetHint = time.Unix(seconds, 0)
		}
	}
	// With overage in use, the status "rejected" does not end the turn. An autonomous turn has no prompt error that
	// starts a pause, so its raw text stays in the reply.
	if a.turn && stringField(notification, "update", "_meta", "_claude/rateLimit", "status") == "rejected" &&
		field(notification, "update", "_meta", "_claude/rateLimit", "isUsingOverage") != true {
		a.limited = true
	}
	if kind == "agent_message_chunk" && a.turn && a.binding.Harness == config.ClaudeCode && isLimitText(a.chunkText(kind)+content) {
		a.limited = true
	}
	if kind == "agent_message_chunk" && a.turn && a.binding.Harness == config.Antigravity && strings.HasPrefix(a.chunkText(kind)+content, "Usage Limit Reached") {
		a.limited = true
		a.limitText = a.chunkText(kind) + content
	}
	if kind == "agent_message_chunk" && a.turn && a.binding.Harness == config.ClaudeCode && strings.HasPrefix(a.chunkText(kind)+content, subscriptionErrorStart) {
		a.limited = true
		a.subscription = true
		a.limitText = a.chunkText(kind) + content
	}
	if isChunk && a.chunk != nil && stringField(a.chunk, "update", "sessionUpdate") == kind {
		update := a.chunk["update"].(map[string]any)
		update["content"].(map[string]any)["text"] = stringField(a.chunk, "update", "content", "text") + content
		merged, err := compact(a.chunk)
		if err != nil {
			return err
		}
		row, err := a.engine.queries.SetTranscriptJSON(ctx, store.SetTranscriptJSONParams{Json: merged, ID: a.chunkID})
		if err != nil {
			return err
		}
		if err := a.engine.publishRow(row, false); err != nil {
			return err
		}
		return a.addReply(ctx, kind, stringField(notification, "update", "status"), content)
	}
	stored, err := storedUpdate(params, notification, kind)
	if err != nil {
		return err
	}
	row, err := a.engine.queries.AddTranscriptRow(ctx, store.AddTranscriptRowParams{Session: a.id, Time: now(), Kind: "update", Json: stored})
	if err != nil {
		return err
	}
	a.chunk = nil
	if isChunk {
		a.chunk, a.chunkID = notification, row.ID
	}
	if err := a.engine.publishRow(row, false); err != nil {
		return err
	}
	return a.addReply(ctx, kind, stringField(notification, "update", "status"), content)
}

// chunkText gives the text of the last Transcript row while that row is a chunk of kind, or "".
func (a *Agent) chunkText(kind string) string {
	if a.chunk == nil || stringField(a.chunk, "update", "sessionUpdate") != kind {
		return ""
	}
	return stringField(a.chunk, "update", "content", "text")
}

// subscriptionErrorStart starts the reply text of Claude Code when it cannot use the Claude subscription.
const subscriptionErrorStart = "Claude Code can't use your Claude subscription"

// isLimitText tells if text is the raw text of a usage limit of Claude Code.
func isLimitText(text string) bool {
	return strings.HasPrefix(text, "You've hit your ") && strings.Contains(text, " limit")
}

// storedUpdate gives the JSON of the update for the Transcript. A tool_call_update keeps its output only in "content",
// and an available_commands_update has no list of commands. It changes notification.
func storedUpdate(params json.RawMessage, notification map[string]any, kind string) (string, error) {
	update, _ := notification["update"].(map[string]any)
	switch kind {
	case "tool_call_update":
		delete(update, "rawOutput")
		if claudeCode, ok := field(update, "_meta", "claudeCode").(map[string]any); ok {
			delete(claudeCode, "toolResponse")
		}
	case "available_commands_update":
		delete(update, "availableCommands")
	default:
		return string(params), nil
	}
	return compact(notification)
}

// addReply adds content of an agent message chunk to the reply text, and to the chat when the session has an author.
// After a usage update with the rate limit status "rejected", it adds nothing: the Transcript keeps the raw text.
// A tool call starts a new reply text and a new chat message. The first thought or tool call of a turn delivers the
// message of the Owner, and an agent message chunk does not. A tool_call_update with the status "failed" or "cancelled"
// can come late, after the final text, so it keeps the reply text. The caller holds a.mu.
func (a *Agent) addReply(ctx context.Context, kind, status, content string) error {
	if !a.acpPrompted {
		return nil
	}
	switch kind {
	case "tool_call":
		a.message = 0
		a.reply.Reset()
	case "tool_call_update":
		if status != "failed" && status != "cancelled" {
			a.reply.Reset()
		}
	}
	if kind != "agent_message_chunk" || a.limited {
		if a.turn && !a.limited && (kind == "agent_thought_chunk" || kind == "tool_call") {
			return a.deliverLocked(ctx)
		}
		return nil
	}
	a.reply.WriteString(content)
	if a.author == "" {
		return nil
	}
	if a.message != 0 {
		message, err := a.engine.queries.AppendChatMessage(ctx, store.AppendChatMessageParams{Text: content, ID: a.message})
		if err != nil {
			return err
		}
		a.engine.publish(Change{Message: &message})
		return nil
	}
	spec := a.spec
	message, err := a.engine.addChatMessage(ctx, ChatKey{spec.Organization, spec.WorkstreamRepository, spec.Workstream}, a.author, content, "", "", nil, nil, false, 0)
	a.message = message.ID
	return err
}

// addRow adds a Transcript row of the session and sends its line to the listeners. folded tells that the row is the
// first prompt of the session.
func (e *Engine) addRow(ctx context.Context, session int64, kind, data string, folded bool) error {
	row, err := e.queries.AddTranscriptRow(ctx, store.AddTranscriptRowParams{Session: session, Time: now(), Kind: kind, Json: data})
	if err != nil {
		return err
	}
	return e.publishRow(row, folded)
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

// ActiveAgent is an open session with what the store holds about its Workstream, its issue and its task.
type ActiveAgent struct {
	Node            Node
	WorkstreamTitle sql.NullString
	IssueTitle      sql.NullString
	// PullRequest is the pull request of the newest task of the issue of the session.
	PullRequest sql.NullInt64
}

// AgentGroup is the open sessions of one Role, with the number of sessions that hold a slot and the max of the Role.
type AgentGroup struct {
	Title  string
	Count  int
	Max    int
	Agents []ActiveAgent
}

// ActiveAgents is the open sessions of all organizations in one group for each Role, in the order Lead, Coordinator, Triager,
// Implementer, Researcher, Reviewer, Judge, Curator.
type ActiveAgents struct {
	Groups []AgentGroup
}

// ActiveAgents gives the open sessions with the limits of the config. A queued session is in its group, but it holds
// no slot. A session that holds a slot can show a queue reason too, for example a pause or the phase of its check.
func (e *Engine) ActiveAgents(ctx context.Context) (ActiveAgents, error) {
	rows, err := e.queries.ListOpenSessions(ctx)
	if err != nil {
		return ActiveAgents{}, err
	}
	state, err := e.slotState(ctx)
	if err != nil {
		return ActiveAgents{}, err
	}
	running := state.Running
	agents := map[string][]ActiveAgent{}
	roles := e.mergedRoles()
	for _, row := range rows {
		role := row.Session.Role
		if _, ok := roleBinding(&roles, role); !ok {
			continue
		}
		agents[role] = append(agents[role], ActiveAgent{e.node(row.Session), row.WorkstreamTitle, row.IssueTitle, row.PullRequest})
	}
	var active ActiveAgents
	for _, g := range groups {
		binding, _ := roleBinding(&roles, g.role)
		if g.role == ImplementerRole {
			if binding.Max, err = e.implementerMax(ctx); err != nil {
				return ActiveAgents{}, err
			}
		}
		active.Groups = append(active.Groups, AgentGroup{Title: g.title, Count: running[g.role], Max: binding.Max, Agents: agents[g.role]})
	}
	return active, nil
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

// stopTaskRow stops the task like StopTask and adds the outgoing change of the state labels. It gives the number of
// the rows that it changed and the id of the change, which the caller sends after it stopped the Worker of the task.
func (e *Engine) stopTaskRow(ctx context.Context, id int64) (int64, int64, error) {
	moved, _, change, err := e.changeTask(ctx, id, func(q *store.Queries) (int64, error) { return q.StopTask(ctx, id) })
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

// incompletePrompt is the start of the prompt that follows a turn with an incomplete stop reason. It has the stop
// reason as its argument.
const incompletePrompt = "Your previous turn ended with the stop reason `%s` before your work was complete. Read the state of your work and continue. The prompt of that turn follows."

// hangTimeout is the time with no activity after which a running turn is hung.
var hangTimeout = 15 * time.Minute

// errHung is the error of a prompt that hung after the last retry.
var errHung = errors.New("the agent had no activity after the last retry")

// errIncomplete is the error of a prompt that the Harness ended with the stop reason max_tokens, max_turn_requests or
// refusal. The agent did not complete its work.
type errIncomplete struct {
	reason acp.StopReason
}

func (e *errIncomplete) Error() string {
	return fmt.Sprintf("the turn ended with the stop reason %s before the work was complete", e.reason)
}

func retryText(role string) string {
	if role == ImplementerRole {
		return fmt.Sprintf(retryPrompt, implementerRetryAdvice)
	}
	return fmt.Sprintf(retryPrompt, retryAdvice)
}

// retryHang counts a hang and gives the retry prompt. After the last retry, it adds a note and gives errHung.
func (a *Agent) retryHang(ctx context.Context) (string, error) {
	if a.retries >= maxRetries {
		return "", errors.Join(errHung, a.addNote(ctx, fmt.Sprintf("The agent had no activity for %s after %d retries. Mobius stops the session.", hangTimeout, maxRetries)))
	}
	a.retries++
	if err := a.addNote(ctx, fmt.Sprintf("The agent had no activity for %s. Mobius stopped the turn and sends retry %d of %d.", hangTimeout, a.retries, maxRetries)); err != nil {
		return "", err
	}
	return retryText(a.spec.Role), nil
}

// sendPrompt sends text and images and holds until the response of the agent. The Bun server program watches the
// turn. When the turn has no activity for hangTimeout, it sends the cancel and stops the wait for the response, and
// sendPrompt gives errHung. When the Harness absorbed the prompt into an autonomous turn, the cancel ends the prompt,
// and sendPrompt adds a note and gives nil: the autonomous turn did the work.
func (a *Agent) sendPrompt(ctx context.Context, text string, images []Image) error {
	promptCtx, stop := context.WithCancel(ctx)
	defer stop()
	absorbed := make(chan bool, 1)
	go func() { absorbed <- a.watchAbsorbed(promptCtx) }()
	a.mu.Lock()
	retries := a.retries
	a.mu.Unlock()
	result, err := a.session.PromptWatched(promptCtx, text, images, runner.Watch{
		Session:           a.id,
		Retries:           retries,
		HangTimeout:       hangTimeout,
		BackgroundTimeout: backgroundTimeout,
		CheckText:         retryText(a.spec.Role),
		CheckNote:         fmt.Sprintf("The agent had no activity for %s. Mobius asks the agent for its state and does not stop the turn.", hangTimeout),
		OpenCallNote:      fmt.Sprintf("The agent had no activity for %s and a tool call is open. Mobius sends no cancel until %s after the last activity.", hangTimeout, backgroundTimeout),
	})
	if result.Hung {
		err = errHung
	}
	a.endUsageTurn(result, err)
	stop()
	if result.Hung {
		<-absorbed
		return errHung
	}
	if <-absorbed {
		return a.addNote(ctx, fmt.Sprintf("The agent ended an autonomous turn and had no more work for %s, so the prompt had no response. Mobius cancelled the prompt and counts the turn as complete.", absorbTimeout))
	}
	if err == nil && slices.Contains([]acp.StopReason{acp.StopReasonMaxTokens, acp.StopReasonMaxTurnRequests, acp.StopReasonRefusal}, result.StopReason) {
		return &errIncomplete{reason: result.StopReason}
	}
	return err
}

// addCheckRows adds the note of a check and the prompt row with its text to the Transcript. The prompt row has the
// field check, so the list of retry prompts of the Curator does not show it.
func (a *Agent) addCheckRows(ctx context.Context, note, text string) error {
	if err := a.addNote(ctx, note); err != nil {
		return err
	}
	row, err := compact(map[string]any{"text": text, "check": true})
	if err != nil {
		return err
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	a.chunk = nil
	return a.engine.addRow(ctx, a.id, "prompt", row, false)
}

// touch records activity of the agent now.
func (a *Agent) touch() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.activity = time.Now()
}

// addNote adds a row of Mobius with text to the Transcript.
func (a *Agent) addNote(ctx context.Context, text string) error {
	row, err := compact(map[string]string{"text": text})
	if err != nil {
		return err
	}
	return a.engine.addRow(ctx, a.id, "check", row, false)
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
