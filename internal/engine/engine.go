// Package engine holds the work of Mobius on the managed repositories: the poll, the Mobius labels, the checkup,
// the trust rules, the Workstreams with their local copy, the Autopilot switch and the close, the dispatch, the Lead
// chat with the Lead events, the Coordinator, the Triager, the Inbox, the Tasks tab, the Implementer with the local check and the pull
// request, the Reviewer with the review rounds, the Judge, the fix rounds and the conflict rounds, the end of a task,
// the Researcher, the agent sessions with their Mobius tools and Transcripts, the Worker slots, the usage-limit pauses,
// the Housekeeper, the recovery after a restart, the drain and the upgrade.
package engine

import (
	"context"
	"database/sql"
	"log"
	"sync"
	"sync/atomic"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/bun"
	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

// refusedRun is what Mobius did to a workflow run that stays queued with no job.
type refusedRun struct {
	// cancelled is true when GitHub accepted the cancel of the run.
	cancelled bool
	step      refusedRunStep
}

type refusedRunStep int

const (
	// refusedRunRerunPending: the rerun is still to do.
	refusedRunRerunPending refusedRunStep = iota + 1
	refusedRunRerunDone
	// refusedRunBranchPending: GitHub refused the cancel or the rerun, and the branch step is still to do.
	refusedRunBranchPending
	refusedRunBranchDone
)

// Engine polls the repositories of the Mobius Apps and runs the agent sessions.
type Engine struct {
	db      *sql.DB
	queries *store.Queries
	github  *github.GitHub
	config  *config.Config
	agents  Agents
	// rolesMu guards roles.
	rolesMu sync.RWMutex
	// roles are the Roles of config.toml with the rows of role_settings over them.
	roles config.Roles
	// moreBindings are the rows of implementer_bindings in the order of their id. rolesMu guards it, and a writer replaces the slice and never changes it.
	moreBindings []ImplementerBinding
	// roleWriteMu makes SetRole, ResetRole and the writes of the Implementer bindings take turns. They check the access of a new binding before they take rolesMu.
	roleWriteMu sync.Mutex
	// accessMu guards access.
	accessMu sync.Mutex
	// access holds the result of the access check of each key. A key with no result is in the check.
	access map[accessKey]accessState
	// labelsFixed holds the full names of the repositories whose labels the poll fixed. Only the poll uses it.
	labelsFixed map[string]bool
	// recovered holds the full names of the repositories whose lost tasks the poll handed to a human. Only the poll uses it.
	recovered map[string]bool
	// oldSkillUsesMoved tells whether the poll moved the rows of old_skill_uses in this run of the server. Only the poll uses it.
	oldSkillUsesMoved bool
	// earlierMessage is the highest chat message id of the earlier run of the server. The poll and postChat read it.
	earlierMessage int64
	// handedChats holds the chats whose undelivered messages of the earlier run the poll or postChat gave to the
	// agent. The holder of chatOrder uses it.
	handedChats map[ChatKey]bool
	// sealedApprovals holds the Approval messages that storeChat stored while Mobius was sealed. abortDrain gives
	// them to the agents, because no restart follows. The holder of chatOrder uses it.
	sealedApprovals map[ChatKey][]item
	// copied holds the full names of the repositories whose copy is complete. Only the poll uses it.
	copied map[string]bool
	// copyWrite makes syncCopy, which reads all Workstreams and then replaces the copy, and the writes of single issues
	// of the copy take turns.
	copyWrite sync.Mutex
	// labelChanges and blockerChanges count the local changes of each repository. The *ChangedAt maps
	// hold, for each changed issue, the count of its repository after its newest change. labelChangeMu makes a change
	// with its count, and the check of the count with the write of a tree that GitHub reads gave, take turns.
	// Else a tree or issue read that GitHub gave before the local change can replace the change.
	labelChangeMu    sync.Mutex
	labelChanges     map[string]int
	labelChangedAt   map[issueRef]int
	blockerChanges   map[string]int
	blockerChangedAt map[issueRef]int
	// ownerAnswerMu makes AnswerInboxItem, which posts a comment and then stores its id, and the poll read of the new
	// comments take turns. Else the poll can read the comment before its id is stored and ignore it.
	ownerAnswerMu sync.Mutex
	// approvedResultMu makes ApproveAction, which marks an action done and then posts its result, and endCreate and
	// endRefusedCreate take turns. Else a poll can post the second Approval message of a created Workstream before the
	// result that the number comes later.
	approvedResultMu sync.Mutex
	// missingWorkstreamsMu makes syncMissingWorkstreams and the dismissal of a missing Workstream item by the Owner take
	// turns, so a check cannot add an item after the Owner dismissed it. It also guards checkedWorkstreams, which holds
	// the open Workstreams of each organization at its last check.
	missingWorkstreamsMu sync.Mutex
	checkedWorkstreams   map[string]string
	// outgoingItems holds one mutex for each item with outgoing changes, by "repository#number". It makes the sends of the
	// item take turns, so a send of the poll and an immediate send cannot both post the same comment. The poll skips an
	// item that another send holds, so one slow send does not stop the poll of the other items.
	outgoingItems sync.Map
	// quiet holds the newest item of the Judge of each task in its quiet period, by the id of the task. Only the poll
	// uses it.
	quiet map[int64]quietItem
	// pulls holds what the poll read of each pull request, for the Judge. Only the poll uses it.
	pulls map[pullKey]*pullState
	// pushedMu guards pushed.
	pushedMu sync.Mutex
	// pushed holds the pull requests that a Worker pushed to after the poll read them. The poll reads them from GitHub
	// at the next read.
	pushed map[pullKey]bool
	// mergeMu makes MergeInboxItem, and the write of a merge refusal on an Inbox item, take turns. Else a refusal that
	// the poll writes between the approval and the mark of the item can leave the item in the merging state.
	mergeMu sync.Mutex
	// approvalMu makes the approval of a task head (finishApproval), and the call of mergeApproved in a poll, take turns. Else
	// a poll between the steps of the approval can remove the task from the merge queue. A poll does not wait for it. It
	// is taken before mergeMu.
	approvalMu sync.Mutex
	// stopMu makes StopIssue, stopTaskTool, resumeNeedsHuman and dispatchReady take turns. Else a poll that read its
	// issue page before a Stop can read the stopped task after the Stop, end it and dispatch the issue again from the
	// old page.
	stopMu sync.Mutex
	// pollWake makes the poll start before the end of poll_interval. It holds at most one value.
	pollWake chan struct{}
	// dispatchWake makes the dispatch loop run before the end of poll_interval. It holds at most one value.
	dispatchWake chan struct{}
	// copyStepsMu makes the steps of pollRepository from applyIncomingChanges to the end of the tree copy, and
	// dispatchAll, take turns. Else the loop can dispatch an issue after its Start and before the copy of its blocker.
	// It is taken before stopMu.
	copyStepsMu sync.Mutex
	// dispatchMu makes dispatchSteps of the poll and dispatchAll take turns. Else both can dispatch one issue, because
	// startAutopilot reads the tasks before it reads the issue from GitHub. It is taken after copyStepsMu and before
	// stopMu.
	dispatchMu sync.Mutex
	// closingMu guards closing.
	closingMu sync.Mutex
	// closing holds the Workstreams whose close runs now. The Workstream list leaves them out.
	closing map[pullKey]bool
	// ciWait holds the head of each task in checks that has no CI, with the time of its first poll, by the id of the task.
	// Only the poll uses it.
	ciWait map[int64]ciWait
	// refusedRuns holds what Mobius did to the workflow runs that stay queued with no job, by the id of the run. Only the
	// poll uses it.
	refusedRuns map[int64]refusedRun
	// clock gives the time of the long waits. A nil clock is time.Now.
	clock atomic.Pointer[func() time.Time]
	// newestMu guards newest.
	newestMu sync.Mutex
	// newest holds the newest version of each npm package of the critical tools, by the name of the package.
	newest map[string]newestVersion
	// upgradesMu guards upgrades.
	upgradesMu sync.Mutex
	// upgrades holds each npm package whose upgrade runs now.
	upgrades map[string]bool
	// autoUpgradeAt is the time of the last run of the auto-upgrade check. Only the loop of that check uses it.
	autoUpgradeAt time.Time
	// harnessReadsMu guards harnessReads.
	harnessReadsMu sync.Mutex
	// harnessReads holds the newest read of the models of each Harness.
	harnessReads map[config.Harness]*harnessRead

	workers workers
	drain   drain
	// pausing makes one pause of two sessions that reach the same usage limit, and one Inbox item of two checks on a
	// full disk.
	pausing sync.Mutex
	// authPause is the pause that the last account notification of Claude Code started, or the zero value (guarded by
	// pausing).
	authPause store.HarnessPause
	// pausesChanged wakes the sessions that wait for the end of a pause, and the sessions that wait for a check slot.
	pausesChanged signal
	// networkChanged wakes the sessions and the Workers that wait for the end of the network pause.
	networkChanged signal
	// pauseWaitersMu guards pauseWaiters.
	pauseWaitersMu sync.Mutex
	// pauseWaiters holds the agents that wait in waitForPause. Each has a channel that closes to move it.
	pauseWaiters map[*Agent]chan struct{}

	// chatOrder makes a chat message and its item take the same place in the chat and in the queue of the agent.
	chatOrder sync.Mutex
	// chatsMu guards chats and the fields of each chat.
	chatsMu sync.Mutex
	chats   map[ChatKey]*chat
	// triages holds the Triager of each issue.
	triagesMu sync.Mutex
	triages   map[triageKey]triage
	// triagerStarts holds, for each issue, the lock that makes the stop and the start of its Triager one step, so no two
	// runs of an issue start together. triagesMu guards the map.
	triagerStarts map[triageKey]*sync.Mutex
	// memoryMu makes the read and the write of the memory files, and the checks before a write, run one after the other.
	memoryMu sync.Mutex
	// gitMu makes the git commands of the bare clones run one after the other. Two git commands that write the refs of
	// a clone at the same time can fail on a ref lock.
	gitMu ctxMutex
	// stopNoticeMu makes the delivery of the stop notices run one after the other.
	stopNoticeMu sync.Mutex
	// checks holds one value for each local check that runs, at most max_checks.
	checks chan struct{}
	// checkStartMu guards checkStart.
	checkStartMu sync.Mutex
	// checkStart is the start time of the last local check.
	checkStart time.Time
	// loadWaitsMu guards loadWaits.
	loadWaitsMu sync.Mutex
	// loadWaits holds each check that waits for a low load, by the id of its session. StartCheckNow sends to the
	// channel of the wait.
	loadWaits map[int64]loadWait
	// diskFreed wakes the checks that wait for free disk space.
	diskFreed signal

	// stopsMu guards stops, live and closed.
	stopsMu sync.Mutex
	// stops holds the context of the Workers of each task, by the id of the task, of each Researcher, by its
	// researcherKey, of each Operator, by its operatorKey, and of each Curator, by its curatorKey. A stop of the task,
	// the Researcher, the Operator or the Curator ends the context.
	stops map[any]stopper
	// live counts the goroutines of the Workers of each key that run now, and the holds of the key. A goroutine counts
	// from its start to its return, also after a stop of its key.
	live map[any]int
	// closed tells that Run ended, so no new Worker starts.
	closed bool
	// running counts the Workers that run.
	running sync.WaitGroup

	// detailsMu guards implementers, researchers, operators, and the pending details of their sessions.
	detailsMu sync.Mutex
	// implementers holds the open Implementer session of each task, by the id of the task.
	implementers map[int64]*Agent
	// keptMu guards kept.
	keptMu sync.Mutex
	// kept holds the open Harness session of the Implementer of each task, by the id of the task.
	kept map[int64]*keptSession
	// researchers holds the session of each Researcher that runs, by the id of its session.
	researchers map[int64]*Agent
	// operators holds the session of each Operator that runs, by the id of its session.
	operators map[int64]*Agent

	// curatorsMu guards curators.
	curatorsMu sync.Mutex
	// curators holds each repository with a Curator that runs. The value tells that one more Curator waits.
	curators map[string]bool
	// diagnosersMu guards diagnosers.
	diagnosersMu sync.Mutex
	// diagnosers holds each repository with a Diagnoser worker that runs.
	diagnosers map[string]bool

	mu        sync.Mutex
	listeners map[chan Change]bool
	// upgradeMu guards upgradeState, upgradeCancel and upgradeDone.
	upgradeMu    sync.Mutex
	upgradeState UpgradeState
	// upgradeCancel ends the context of the running upgrade, and upgradeDone closes when that upgrade has ended.
	upgradeCancel context.CancelFunc
	upgradeDone   chan struct{}
	// bun is the running Bun server program, or nil. The upgrade stops it before the restart.
	bun *bun.Server
	// bunSocket is the Unix socket where the Bun server program serves its internal API, or nil.
	bunSocket atomic.Pointer[string]
	// liveAgentsMu guards liveAgents.
	liveAgentsMu sync.Mutex
	// liveAgents holds each live Agent by its session id, for go.sock calls of the Bun MCP host.
	liveAgents map[int64]*Agent
}

// Agents is the setup of the agent sessions.
type Agents struct {
	// Addr is the host and port where the sessions reach the Mobius MCP server, the gh token and the free ports.
	Addr string
	// Path is the PATH of the Harness commands.
	Path string
}

func (e *Engine) timeNow() time.Time {
	if clock := e.clock.Load(); clock != nil {
		return (*clock)()
	}
	return time.Now()
}

// SetClock makes the long waits read the time from clock.
func (e *Engine) SetClock(clock func() time.Time) {
	e.clock.Store(&clock)
}

// SetBun tells the engine the Bun server program that the upgrade stops before the restart.
func (e *Engine) SetBun(server *bun.Server) {
	e.bun = server
}

// SetBunSocket sets the Unix socket where the Bun server program serves its internal API.
func (e *Engine) SetBunSocket(path string) {
	e.bunSocket.Store(&path)
}

// PublishWorkstreams tells the clients that the Workstreams changed.
func (e *Engine) PublishWorkstreams() {
	e.publish(Change{Workstreams: true})
}

// BunRelease gives the release tag reported by the Bun server program, and tells whether it has been read.
func (e *Engine) BunRelease() (string, bool) {
	if e.bun == nil {
		return "", false
	}
	return e.bun.Release()
}

// New gives the Engine of the database db and of the GitHub Apps of gh with the settings of cfg.
func New(db *sql.DB, gh *github.GitHub, cfg *config.Config, agents Agents) *Engine {
	queries := store.New(db)
	if err := queries.DeleteDrainSessions(context.Background()); err != nil {
		log.Printf("delete the sessions of the drain that an earlier process left: %v", err)
	}
	return &Engine{
		db:                 db,
		upgradeState:       UpgradeState{Step: UpgradeIdle},
		queries:            queries,
		github:             gh,
		config:             cfg,
		roles:              cfg.Roles,
		agents:             agents,
		labelsFixed:        map[string]bool{},
		recovered:          map[string]bool{},
		handedChats:        map[ChatKey]bool{},
		sealedApprovals:    map[ChatKey][]item{},
		copied:             map[string]bool{},
		checkedWorkstreams: map[string]string{},
		labelChanges:       map[string]int{},
		labelChangedAt:     map[issueRef]int{},
		blockerChanges:     map[string]int{},
		blockerChangedAt:   map[issueRef]int{},
		quiet:              map[int64]quietItem{},
		pulls:              map[pullKey]*pullState{},
		pushed:             map[pullKey]bool{},
		pollWake:           make(chan struct{}, 1),
		dispatchWake:       make(chan struct{}, 1),
		closing:            map[pullKey]bool{},
		ciWait:             map[int64]ciWait{},
		refusedRuns:        map[int64]refusedRun{},
		newest:             map[string]newestVersion{},
		upgrades:           map[string]bool{},
		harnessReads:       map[config.Harness]*harnessRead{},
		access:             map[accessKey]accessState{},
		workers:            newWorkers(),
		chats:              map[ChatKey]*chat{},
		pauseWaiters:       map[*Agent]chan struct{}{},
		triages:            map[triageKey]triage{},
		triagerStarts:      map[triageKey]*sync.Mutex{},
		checks:             make(chan struct{}, cfg.MaxChecks),
		stops:              map[any]stopper{},
		live:               map[any]int{},
		implementers:       map[int64]*Agent{},
		kept:               map[int64]*keptSession{},
		loadWaits:          map[int64]loadWait{},
		researchers:        map[int64]*Agent{},
		operators:          map[int64]*Agent{},
		curators:           map[string]bool{},
		diagnosers:         map[string]bool{},
		listeners:          map[chan Change]bool{},
		liveAgents:         map[int64]*Agent{},
	}
}

// stopper is a context of Workers with the function that ends it. starts is the number of Workers that started with
// the context.
type stopper struct {
	ctx    context.Context
	stop   context.CancelFunc
	starts int
}

// startWorker runs work in the background with the context of key, a task id, a researcherKey or a curatorKey. The context
// ends at the next stop of key and at the end of Run. After the end of Run, startWorker does nothing and gives false.
func (e *Engine) startWorker(key any, work func(context.Context)) bool {
	return e.startNumberedWorker(key, func(ctx context.Context, _ int) { work(ctx) })
}

// startNumberedWorker runs work like startWorker. work gets the number of its start, which startedAfter compares.
func (e *Engine) startNumberedWorker(key any, work func(context.Context, int)) bool {
	return e.start(key, false, work)
}

// startIdleWorker runs work like startNumberedWorker, and gives false with no start when a Worker of key runs. The
// check and the start are one step, so a key never gets a second Worker from it.
func (e *Engine) startIdleWorker(key any, work func(context.Context, int)) bool {
	return e.start(key, true, work)
}

func (e *Engine) start(key any, idle bool, work func(context.Context, int)) bool {
	e.stopsMu.Lock()
	defer e.stopsMu.Unlock()
	if e.closed || idle && e.live[key] > 0 {
		return false
	}
	found, ok := e.stops[key]
	if !ok {
		found.ctx, found.stop = context.WithCancel(context.Background())
	}
	found.starts++
	e.stops[key] = found
	e.live[key]++
	e.running.Go(func() {
		defer e.uncount(key)
		work(found.ctx, found.starts)
	})
	return true
}

// uncount removes one goroutine of a Worker of key, or one hold of key, from the count.
func (e *Engine) uncount(key any) {
	e.stopsMu.Lock()
	defer e.stopsMu.Unlock()
	if e.live[key]--; e.live[key] == 0 {
		delete(e.live, key)
	}
}

// holdWorker makes key count as a key with a Worker until the returned function runs. A step that changes the state of
// a task to queued or working before it starts the goroutine of the Worker holds the key, so that the poll does not
// start a second Worker in between.
func (e *Engine) holdWorker(key any) func() {
	e.stopsMu.Lock()
	defer e.stopsMu.Unlock()
	e.live[key]++
	return func() { e.uncount(key) }
}

// hasWorker tells if a goroutine of a Worker of key runs, or a step holds key. A Worker that waits for a free slot runs.
func (e *Engine) hasWorker(key any) bool {
	e.stopsMu.Lock()
	defer e.stopsMu.Unlock()
	return e.live[key] > 0
}

// startedAfter tells if a Worker of key started after the Worker with the start number start.
func (e *Engine) startedAfter(key any, start int) bool {
	e.stopsMu.Lock()
	defer e.stopsMu.Unlock()
	return e.stops[key].starts > start
}

// ended tells that Run ended.
func (e *Engine) ended() bool {
	e.stopsMu.Lock()
	defer e.stopsMu.Unlock()
	return e.closed
}

// stop ends the context of the Workers of key.
func (e *Engine) stop(key any) {
	e.stopsMu.Lock()
	defer e.stopsMu.Unlock()
	if found, ok := e.stops[key]; ok {
		found.stop()
		delete(e.stops, key)
	}
}

// stopWorkers ends each Worker and waits for its end.
func (e *Engine) stopWorkers() {
	e.stopsMu.Lock()
	e.closed = true
	for key, found := range e.stops {
		found.stop()
		delete(e.stops, key)
	}
	e.stopsMu.Unlock()
	e.running.Wait()
	e.closeKeptSessions()
}

// Recover ends the sessions of the earlier run of the server, notes its last chat message, and frees the pending actions
// that the earlier run started.
// The sessions of the earlier run have no Harness process. Call Recover before Run and before the first session.
func (e *Engine) Recover(ctx context.Context) error {
	if err := e.loadRoles(ctx); err != nil {
		return err
	}
	ids, err := e.queries.ListOpenSessionIDs(ctx)
	if err != nil {
		return err
	}
	for _, id := range ids {
		if _, err := e.queries.EndSession(ctx, endParams(id, "restart")); err != nil {
			return err
		}
	}
	if e.earlierMessage, err = e.queries.MaxChatMessageID(ctx); err != nil {
		return err
	}
	return e.queries.FailRunningPendingActions(ctx, interruptedActionError)
}

// Run tells each Lead and the Coordinator the calls that the drain before the start refused. Then it polls and
// dispatches the ready issues each poll_interval, and runs the Housekeeper each housekeeper_interval, until ctx ends. Then it ends each Worker, each chat
// and each Triager, and waits for their ends.
func (e *Engine) Run(ctx context.Context) {
	if err := e.giveDrainRefusals(ctx, true); err != nil {
		log.Printf("tell the agents the calls that the drain refused: %v", err)
	}
	var wg sync.WaitGroup
	wg.Go(func() { every(ctx, e.config.HousekeeperInterval, nil, e.keepHouse) })
	wg.Go(func() { every(ctx, e.config.PollInterval, nil, e.checkAccess) })
	wg.Go(func() { every(ctx, e.config.PollInterval, nil, e.autoUpgradeTools) })
	wg.Go(func() { every(ctx, e.config.PollInterval, nil, e.endDuePauses) })
	wg.Go(func() { every(ctx, e.config.PollInterval, nil, e.checkNetwork) })
	wg.Go(func() { every(ctx, e.config.PollInterval, nil, e.runRecurringTasks) })
	wg.Go(func() { every(ctx, e.config.PollInterval, e.dispatchWake, e.dispatchAll) })
	every(ctx, e.config.PollInterval, e.pollWake, e.poll)
	wg.Wait()
	e.stopWorkers()
	e.stopAgents()
}

// inTx runs work in one transaction.
func (e *Engine) inTx(ctx context.Context, work func(*store.Queries) error) error {
	tx, err := e.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if err := work(e.queries.WithTx(tx)); err != nil {
		return err
	}
	return tx.Commit()
}

// readTx runs work in one read transaction.
func (e *Engine) readTx(ctx context.Context, work func(*store.Queries) error) error {
	tx, err := e.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	return work(e.queries.WithTx(tx))
}

// every runs work now and then after each interval or after a value on wake, until ctx ends. A nil wake never fires.
func every(ctx context.Context, interval time.Duration, wake <-chan struct{}, work func(context.Context)) {
	for {
		work(ctx)
		select {
		case <-ctx.Done():
			return
		case <-time.After(interval):
		case <-wake:
		}
	}
}

// signal wakes all its waiters at each notify.
type signal struct {
	mu sync.Mutex
	ch chan struct{}
}

// wait gives a channel that closes at the next notify. A waiter takes the channel before it reads the state that
// it waits for, so it loses no notify between the read and the wait.
func (s *signal) wait() <-chan struct{} {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ch == nil {
		s.ch = make(chan struct{})
	}
	return s.ch
}

func (s *signal) notify() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ch != nil {
		close(s.ch)
		s.ch = nil
	}
}

// ctxMutex is a mutual exclusion lock whose wait stops when a context ends.
type ctxMutex struct {
	once sync.Once
	ch   chan struct{}
}

func (m *ctxMutex) slot() chan struct{} {
	m.once.Do(func() { m.ch = make(chan struct{}, 1) })
	return m.ch
}

func (m *ctxMutex) Lock() {
	m.slot() <- struct{}{}
}

func (m *ctxMutex) LockContext(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	select {
	case m.slot() <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (m *ctxMutex) Unlock() {
	select {
	case <-m.slot():
	default:
		panic("sync: unlock of unlocked mutex")
	}
}
