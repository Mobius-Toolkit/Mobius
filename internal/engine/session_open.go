package engine

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/runner"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

type openSpecJSON struct {
	Role                 string `json:"role"`
	Organization         string `json:"organization"`
	Repository           string `json:"repository"`
	WorkstreamRepository string `json:"workstreamRepository"`
	Workstream           int64  `json:"workstream"`
	Issue                *int64 `json:"issue"`
	Parent               *int64 `json:"parent"`
	Task                 int64  `json:"task"`
	Dir                  string `json:"dir"`
}

type openBindingJSON struct {
	Harness config.Harness `json:"harness"`
	Model   string         `json:"model"`
	Effort  string         `json:"effort"`
	Context int            `json:"context"`
}

func openSpecOf(spec Spec) openSpecJSON {
	return openSpecJSON{
		Role: spec.Role, Organization: spec.Organization, Repository: spec.Repository, WorkstreamRepository: spec.WorkstreamRepository,
		Workstream: spec.Workstream, Issue: nullable(spec.Issue), Parent: nullable(spec.Parent), Task: spec.Task, Dir: spec.Dir,
	}
}

func openBindingOf(binding config.RoleBinding) openBindingJSON {
	return openBindingJSON{Harness: binding.Harness, Model: binding.Model, Effort: binding.Effort, Context: binding.Context}
}

// bunRetryDelay is the time between two calls of a slot wait that the restart of the Bun server program ended.
const bunRetryDelay = 200 * time.Millisecond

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
	var added struct {
		Refused  bool   `json:"refused"`
		Session  int64  `json:"session"`
		QueuedAt string `json:"queuedAt"`
	}
	counted := !worker && !spec.Tracked
	err = e.bunCall(ctx, http.MethodPost, "/internal/sessions/add", map[string]any{
		"spec": openSpecOf(spec), "binding": openBindingOf(binding), "worker": worker, "tracked": spec.Tracked,
	}, &added)
	if counted && !added.Refused {
		e.tellCount()
	}
	if err != nil {
		return nil, err
	}
	if added.Refused {
		return nil, refuse("Mobius restarts for an upgrade.")
	}
	a := &Agent{engine: e, id: added.Session, spec: spec, binding: binding, level: level, tracked: !worker, queuedAt: added.QueuedAt, wake: make(chan struct{}, 1)}
	e.addLiveAgent(a)
	return a, nil
}

// waitForSlot waits for a slot of the Role of a, and starts the session. A failed wait ends the session, like Start.
func (a *Agent) waitForSlot(ctx context.Context) error {
	e := a.engine
	ended := context.WithoutCancel(ctx)
	var waited struct {
		Left bool `json:"left"`
	}
	since := nanoseconds(time.Now())
	var err error
	for {
		err = e.slotsCall(ctx, "/internal/sessions/"+strconv.FormatInt(a.id, 10)+"/wait-slot", map[string]any{
			"spec": openSpecOf(a.spec), "binding": openBindingOf(a.binding), "worker": workerRoles[a.spec.Role], "queuedAt": a.queuedAt, "since": since,
		}, &waited)
		var lost *url.Error
		if !errors.As(err, &lost) {
			break
		}
		select {
		case <-ctx.Done():
			err = ctx.Err()
		case <-time.After(bunRetryDelay):
			continue
		}
		break
	}
	if err == nil && waited.Left {
		err = ErrLeftQueue
	}
	if err == nil {
		return nil
	}
	a.endStep(ctx, "queue", a.queuedAt, sql.NullInt64{}, err)
	switch {
	case errors.Is(err, ErrLeftQueue):
		return errors.Join(err, a.End(ended, "declined"))
	case ctx.Err() != nil:
		return errors.Join(err, a.End(ended, "stopped"))
	}
	return a.Fail(ended, err)
}

// open copies the skills into the directory of the session, starts the Harness there and configures the session.
func (a *Agent) open(ctx context.Context) error {
	e := a.engine
	socket := e.bunSocket.Load()
	if socket == nil {
		return fmt.Errorf("the Bun server program has no socket")
	}
	var opened struct {
		ID       string `json:"id"`
		Key      string `json:"key"`
		Images   bool   `json:"images"`
		Steering bool   `json:"steering"`
		Updates  int    `json:"updates"`
	}
	binding := a.binding
	err := e.bunCall(ctx, http.MethodPost, "/internal/sessions/"+strconv.FormatInt(a.id, 10)+"/open", map[string]any{
		"spec": openSpecOf(a.spec), "binding": openBindingOf(binding),
		"shortCache": shortCacheRole(a.spec.Role), "chrome": chromeRole(a.spec.Role, binding.Harness),
		"startReason": "starts " + runner.Program(binding.Harness), "agentsAddr": e.agents.Addr, "dataDir": e.config.DataDir,
		"toolsTimeout": toolsTimeout.Milliseconds(), "startTimeout": runner.StartTimeout.Milliseconds(), "maxRestarts": e.config.MaxWorkerRestarts,
	}, &opened)
	if err != nil {
		return err
	}
	a.key = opened.Key
	session, err := runner.Attach(*socket, opened.ID, opened.Images, opened.Steering, a.update)
	if err != nil {
		return err
	}
	a.session = session
	return session.WaitForUpdates(ctx, opened.Updates)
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

// SlotStart holds until the network has no pause, and tells if the session of a CI fix waits at the CI rank.
func (e *Engine) SlotStart(ctx context.Context, session string) (bool, error) {
	a, err := e.livePauseAgent(session)
	if err != nil {
		return false, err
	}
	if err := e.waitForNetwork(ctx); err != nil {
		return false, err
	}
	ci := a.spec.CIFix
	if a.spec.Task == 0 && a.spec.Issue.Valid && !ci {
		ci, err = e.queries.IsCIFixIssue(ctx, store.IsCIFixIssueParams{Repository: a.spec.Repository, Issue: a.spec.Issue.Int64})
		if err != nil {
			return false, err
		}
	}
	return ci, nil
}

// SlotEpoch sends the held slots to the Bun server program when its epoch is new.
func (e *Engine) SlotEpoch(ctx context.Context, epoch string) error {
	return e.restoreSlots(ctx, epoch)
}

// SlotInputs is what one try of a session to take a slot reads from the state of the Go roles.
type SlotInputs struct {
	CI          bool             `json:"ci"`
	FollowsRole bool             `json:"followsRole"`
	Drain       *SlotWait        `json:"drain"`
	Draining    *SlotWait        `json:"draining"`
	StartOff    *SlotWait        `json:"startOff"`
	Paused      *SlotWait        `json:"paused"`
	NoAccess    *SlotWait        `json:"noAccess"`
	Queue       []queuedTask     `json:"queue"`
	Maxes       map[string]int   `json:"maxes"`
	Slots       *slotChoicesJSON `json:"slots"`
}

// SlotInputs gives the inputs of one try of the session to take a slot. The session follows the current binding of its
// task, Workstream or Role, because the Owner can change a setting while it waits.
func (e *Engine) SlotInputs(ctx context.Context, session string, ci bool) (SlotInputs, error) {
	a, err := e.livePauseAgent(session)
	if err != nil {
		return SlotInputs{}, err
	}
	role, task := a.spec.Role, a.spec.Task
	worker := workerRoles[role]
	if role == LeadRole {
		if leadCI, ok := e.leadCIFix(a.spec); ok {
			ci = leadCI
		}
	}
	queue, err := e.queuedTasks(ctx)
	if err != nil {
		return SlotInputs{}, err
	}
	if err := e.followBinding(ctx, a); err != nil {
		return SlotInputs{}, err
	}
	var paused queueWait
	if worker {
		if paused, err = e.pausedHarness(ctx, a.binding.Harness); err != nil {
			return SlotInputs{}, err
		}
	}
	var slots *implementerSlots
	if role == ImplementerRole {
		if slots, err = e.implementerSlots(ctx, a.spec); err != nil {
			return SlotInputs{}, err
		}
	}
	startOff := false
	if task != 0 {
		if startOff, err = e.startOff(ctx); err != nil {
			return SlotInputs{}, err
		}
	}
	noAccess := e.accessHold(a.binding)
	if !worker {
		if !noAccess.none() {
			a.setUncounted(true)
		} else if !a.setUncounted(false) {
			noAccess = queueWait{waitDrain, drainReason}
		}
	}
	var draining, stopped queueWait
	if worker && e.draining() {
		draining = queueWait{waitDrain, drainReason}
	}
	if startOff {
		stopped = queueWait{waitStartOff, startOffReason}
	}
	merged := e.mergedRoles()
	maxes := map[string]int{}
	for _, g := range groups {
		binding, _ := roleBinding(&merged, g.role)
		maxes[g.role] = binding.Max
	}
	return SlotInputs{
		CI: ci, FollowsRole: a.level == LevelRole, Drain: slotWaitOf(queueWait{waitDrain, drainReason}),
		Draining: slotWaitOf(draining), StartOff: slotWaitOf(stopped), Paused: slotWaitOf(paused), NoAccess: slotWaitOf(noAccess),
		Queue: queue, Maxes: maxes, Slots: slotChoicesOf(slots),
	}, nil
}

// SlotWait shows the reason of the wait of the session in its queue reason, or clears it with a nil wait. A wait of the
// Start switch also records the issue of the session as held work.
func (e *Engine) SlotWait(ctx context.Context, session string, wait *SlotWait, pauses bool) error {
	a, err := e.livePauseAgent(session)
	if err != nil {
		return err
	}
	reason := queueWait{}
	if wait != nil {
		reason = queueWait{Wait(wait.Kind), wait.Reason}
	}
	if reason.kind == waitStartOff {
		if err := e.holdWork(ctx, "start", a.spec.Repository, a.spec.Issue.Int64); err != nil {
			return err
		}
	}
	row, err := e.setQueueWait(ctx, a.id, reason)
	if err != nil {
		return err
	}
	e.publish(Change{Node: new(e.node(row))})
	if pauses {
		e.publish(Change{Pauses: true})
	}
	return nil
}

// SlotTaken gives the session of a the slot that the Bun server program took, and moves its task from queued to working.
// It gives false when the task left the queue. It gives the binding of the session.
func (e *Engine) SlotTaken(ctx context.Context, session string, ticket, binding int64) (inQueue bool, taken config.RoleBinding, err error) {
	a, err := e.livePauseAgent(session)
	if err != nil {
		return false, config.RoleBinding{}, err
	}
	role := a.spec.Role
	a.mu.Lock()
	a.slot, a.slotTicket, a.slotBinding = role, ticket, binding
	a.mu.Unlock()
	a.tracked = a.tracked || workerRoles[role]
	if role == ImplementerRole && a.level == LevelRole {
		slots, err := e.implementerSlots(ctx, a.spec)
		if err != nil {
			return false, config.RoleBinding{}, err
		}
		if err := e.useBinding(ctx, a, slots.binding(binding)); err != nil {
			return false, config.RoleBinding{}, err
		}
	}
	if a.spec.Task == 0 {
		return true, a.binding, nil
	}
	moved, err := e.setTaskState(ctx, store.SetTaskStateParams{State: "working", ID: a.spec.Task, FromState: "queued"})
	if err != nil {
		return false, config.RoleBinding{}, err
	}
	return moved != 0, a.binding, nil
}

// PublishSessionNode tells the clients that the row of the session changed.
func (e *Engine) PublishSessionNode(ctx context.Context, session string) error {
	id, err := strconv.ParseInt(session, 10, 64)
	if err != nil {
		return refuse("Invalid session %q.", session)
	}
	row, err := e.queries.GetSession(ctx, id)
	if err != nil {
		return err
	}
	e.publish(Change{Node: new(e.node(row))})
	return nil
}

// CopySkills copies the skills into the directory of the session.
func (e *Engine) CopySkills(ctx context.Context, session string) error {
	a, err := e.livePauseAgent(session)
	if err != nil {
		return err
	}
	return a.copySkills(ctx)
}

// OpenInputs is what the start of the Harness of a session reads from the state of the Go roles.
type OpenInputs struct {
	GHMark  string                 `json:"ghMark"`
	Servers []runner.SessionServer `json:"servers"`
}

// OpenInputs gives the gh mark and the MCP servers of the session, and reads the fields of its Role: the maintenance
// Workstream of a Curator and the label mobius:skills of a Lead.
func (e *Engine) OpenInputs(ctx context.Context, session string) (OpenInputs, error) {
	a, err := e.livePauseAgent(session)
	if err != nil {
		return OpenInputs{}, err
	}
	spec := a.spec
	if spec.Role == CuratorRole {
		if a.maintenance, err = e.organizationMaintenance(ctx, spec.Organization); err != nil && !Refused(err) {
			return OpenInputs{}, err
		}
	}
	if spec.Role == LeadRole {
		copied, err := e.queries.GetCopiedWorkstream(ctx, store.GetCopiedWorkstreamParams{Repository: spec.Repository, Number: spec.Workstream})
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return OpenInputs{}, err
		}
		a.skills = copied.Skills
	}
	var inputs OpenInputs
	if spec.Role == LeadRole {
		lead := caller{role: LeadRole, repository: spec.Repository, workstream: spec.Workstream}
		mark := runner.GHMark{Repository: spec.Repository}
		if mark.Here, err = e.mark(ctx, lead, spec.Repository); err != nil {
			return OpenInputs{}, err
		}
		if mark.Elsewhere, err = e.mark(ctx, lead, ""); err != nil {
			return OpenInputs{}, err
		}
		if inputs.GHMark, err = mark.Encode(); err != nil {
			return OpenInputs{}, err
		}
	}
	var servers []runner.MCPServer
	if spec.Role == OperatorRole {
		ids, err := e.workstreamMcpServerIDs(ctx, spec.Repository, spec.Workstream)
		if err != nil {
			return OpenInputs{}, err
		}
		if len(ids) > 0 {
			if servers, err = e.operatorMcpServers(ctx, spec.Repository, spec.Workstream); err != nil {
				return OpenInputs{}, err
			}
		}
	}
	inputs.Servers = runner.SessionServers(servers)
	return inputs, nil
}
