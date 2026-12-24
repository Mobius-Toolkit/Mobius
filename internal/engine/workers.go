package engine

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log"
	"net/http"
	"slices"
	"strconv"
	"time"

	gh "github.com/google/go-github/v93/github"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

// The Roles of the sessions table that take a slot.
const (
	LeadRole        = "lead_chat"
	CoordinatorRole = "coordinator"
	TriagerRole     = "triager"
	ImplementerRole = "implementer"
	ResearcherRole  = "researcher"
	ReviewerRole    = "reviewer"
	JudgeRole       = "judge"
	CuratorRole     = "curator"
	DiagnoserRole   = "diagnoser"
	OperatorRole    = "operator"
)

// group is a Role with its name in the queue reasons and its title on the agents page.
type group struct {
	role, name, title string
}

// groups are the Roles that take a slot, in the order of the agents page.
var groups = []group{
	{LeadRole, "lead", "Lead"},
	{CoordinatorRole, "coordinator", "Coordinator"},
	{TriagerRole, "triager", "Triager"},
	{ImplementerRole, "implementer", "Implementer"},
	{ResearcherRole, "researcher", "Researcher"},
	{ReviewerRole, "reviewer", "Reviewer"},
	{JudgeRole, "judge", "Judge"},
	{CuratorRole, "curator", "Curator"},
	{DiagnoserRole, "diagnoser", "Diagnoser"},
	{OperatorRole, "operator", "Operator"},
}

// roleTitle gives the title of role in groups, or role when it is not in groups.
func roleTitle(role string) string {
	index := slices.IndexFunc(groups, func(g group) bool { return g.role == role })
	if index < 0 {
		return role
	}
	return groups[index].title
}

// workerRoles are the Worker Roles. A pause of its Harness and a drain hold a Worker in the queue.
var workerRoles = map[string]bool{ImplementerRole: true, ResearcherRole: true, ReviewerRole: true, CuratorRole: true, DiagnoserRole: true, OperatorRole: true}

// ErrLeftQueue tells that the task of a session left the queue before the session got a slot, for example after a decline.
var ErrLeftQueue = errors.New("the task left the queue")

// roleBinding gives the Role binding of role in roles.
func roleBinding(roles *config.Roles, role string) (config.RoleBinding, bool) {
	switch role {
	case LeadRole:
		return roles.Lead, true
	case CoordinatorRole:
		return roles.Coordinator, true
	case TriagerRole:
		return roles.Triager, true
	case ImplementerRole:
		return roles.Implementer, true
	case ResearcherRole:
		return roles.Researcher, true
	case ReviewerRole:
		return roles.Reviewer, true
	case JudgeRole:
		return roles.Judge, true
	case CuratorRole:
		return roles.Curator, true
	case DiagnoserRole:
		return roles.Diagnoser, true
	case OperatorRole:
		return roles.Operator, true
	}
	return config.RoleBinding{}, false
}

// Work is a pull request with a fix round for a failed check run or a conflict round.
type Work struct {
	Repository  string
	PullRequest int64
	CreatedAt   time.Time
}

func pullRequestWork(repository github.Repository, pullRequest *gh.PullRequest) Work {
	return Work{Repository: repository.FullName, PullRequest: int64(pullRequest.GetNumber()), CreatedAt: pullRequest.GetCreatedAt().Time}
}

// slotTimeout limits a slot call that has no context of its own.
const slotTimeout = 10 * time.Second

// slotsCall calls a slot route of the Bun server program. It gives the error of ctx when ctx ended.
func (e *Engine) slotsCall(ctx context.Context, path string, request, answer any) error {
	err := e.bunCall(ctx, http.MethodPost, path, request, answer)
	if err != nil && ctx.Err() != nil {
		return ctx.Err()
	}
	return err
}

// slotsCallQuiet calls a slot route that no caller can retry, and logs its error.
func (e *Engine) slotsCallQuiet(path string, request any) {
	ctx, cancel := context.WithTimeout(context.Background(), slotTimeout)
	defer cancel()
	if err := e.bunCall(ctx, http.MethodPost, path, request, nil); err != nil {
		log.Printf("call %s: %v", path, err)
	}
}

type slotWorkJSON struct {
	Task        int64  `json:"task"`
	Repository  string `json:"repository"`
	PullRequest int64  `json:"pullRequest"`
	CreatedAt   string `json:"createdAt"`
}

func nanoseconds(t time.Time) string {
	return strconv.FormatInt(t.UnixNano(), 10)
}

func slotWorkOf(task int64, work Work) slotWorkJSON {
	return slotWorkJSON{task, work.Repository, work.PullRequest, nanoseconds(work.CreatedAt)}
}

// ReplaceWork replaces the pull requests with work for an agent, by the id of their task.
func (e *Engine) ReplaceWork(work map[int64]Work) {
	list := make([]slotWorkJSON, 0, len(work))
	for task, found := range work {
		list = append(list, slotWorkOf(task, found))
	}
	e.slotsCallQuiet("/internal/slots/work/replace", map[string]any{"work": list})
}

// addWork adds the pull request with work for an agent of the task, before the next ReplaceWork.
func (e *Engine) addWork(task int64, work Work) {
	e.slotsCallQuiet("/internal/slots/work/add", slotWorkOf(task, work))
}

// currentWork gives the pull requests with work for an agent, by the id of their task.
func (e *Engine) currentWork() map[int64]Work {
	ctx, cancel := context.WithTimeout(context.Background(), slotTimeout)
	defer cancel()
	var answer struct {
		Work []slotWorkJSON `json:"work"`
	}
	if err := e.bunCall(ctx, http.MethodGet, "/internal/slots/work", nil, &answer); err != nil {
		log.Printf("read the work of the queue: %v", err)
		return nil
	}
	work := make(map[int64]Work, len(answer.Work))
	for _, item := range answer.Work {
		created, err := strconv.ParseInt(item.CreatedAt, 10, 64)
		if err != nil {
			log.Printf("read the work of the queue: %v", err)
			continue
		}
		work[item.Task] = Work{Repository: item.Repository, PullRequest: item.PullRequest, CreatedAt: time.Unix(0, created)}
	}
	return work
}

// WakeQueue makes each queued session read the queue again. Call it after a change of the state of a queued task,
// for example after a decline.
func (e *Engine) WakeQueue() {
	e.slotsCallQuiet("/internal/slots/wake", nil)
}

// queuedTask is a task in the state queued with its time in the queue. ci tells that its issue is a CI fix issue (the
// view ci_fix_issues).
type queuedTask struct {
	ID       int64  `json:"id"`
	QueuedAt string `json:"queuedAt"`
	CI       bool   `json:"ci"`
}

func (e *Engine) queuedTasks(ctx context.Context) ([]queuedTask, error) {
	rows, err := e.queries.ListQueuedTasks(ctx)
	if err != nil {
		return nil, err
	}
	tasks := make([]queuedTask, 0, len(rows))
	for _, row := range rows {
		queuedAt, err := time.Parse(time.RFC3339Nano, row.QueuedAt.String)
		if err != nil {
			return nil, err
		}
		tasks = append(tasks, queuedTask{row.ID, nanoseconds(queuedAt), row.Ci})
	}
	return tasks, nil
}

// slotWaitOf gives w for a slot route, or nil for no wait.
func slotWaitOf(w queueWait) *slotWaitJSON {
	if w.none() {
		return nil
	}
	return &slotWaitJSON{string(w.kind), w.reason}
}

type slotWaitJSON struct {
	Kind   string `json:"kind"`
	Reason string `json:"reason"`
}

type slotChoiceJSON struct {
	ID   int64         `json:"id"`
	Key  string        `json:"key"`
	Max  int           `json:"max"`
	Hold *slotWaitJSON `json:"hold"`
}

type slotChoicesJSON struct {
	Choices []slotChoiceJSON `json:"choices"`
	Kept    *string          `json:"kept"`
}

func bindingKey(binding config.RoleBinding) string {
	return fmt.Sprintf("%v", binding)
}

func slotChoicesOf(slots *implementerSlots) *slotChoicesJSON {
	if slots == nil {
		return nil
	}
	choices := make([]slotChoiceJSON, 0, len(slots.choices))
	for _, c := range slots.choices {
		choices = append(choices, slotChoiceJSON{c.ID, bindingKey(c.Binding), c.Binding.Max, slotWaitOf(c.hold)})
	}
	answer := &slotChoicesJSON{Choices: choices}
	if slots.kept != nil {
		key := bindingKey(*slots.kept)
		answer.Kept = &key
	}
	return answer
}

type slotTaken struct {
	Epoch   string        `json:"epoch"`
	InQueue bool          `json:"inQueue"`
	Reason  *slotWaitJSON `json:"reason"`
	Ticket  int64         `json:"ticket"`
	Binding int64         `json:"binding"`
}

type slotVersion struct {
	Version int64  `json:"version"`
	Epoch   string `json:"epoch"`
}

// restoreSlots sends the held slots to the Bun server program when its epoch is new, because a restart of the program
// empties its slots. The first epoch that the engine sees needs no restore.
func (e *Engine) restoreSlots(ctx context.Context, epoch string) error {
	e.slotEpochMu.Lock()
	defer e.slotEpochMu.Unlock()
	if e.slotEpoch == "" || e.slotEpoch == epoch {
		e.slotEpoch = epoch
		return nil
	}
	type held struct {
		Ticket  int64  `json:"ticket"`
		Role    string `json:"role"`
		Binding int64  `json:"binding"`
	}
	list := []held{}
	e.liveAgentsMu.Lock()
	for _, a := range e.liveAgents {
		a.mu.Lock()
		if a.slot != "" {
			list = append(list, held{a.slotTicket, a.slot, a.slotBinding})
		}
		a.mu.Unlock()
	}
	e.liveAgentsMu.Unlock()
	if err := e.slotsCall(ctx, "/internal/slots/restore", map[string]any{"slots": list}, nil); err != nil {
		return err
	}
	e.slotEpoch = epoch
	return nil
}

// rejoinSlots restores the held slots after a restart of the Bun server program, and puts the queued session back.
func (e *Engine) rejoinSlots(ctx context.Context, epoch string, enter map[string]any) error {
	if err := e.restoreSlots(ctx, epoch); err != nil {
		return err
	}
	return e.slotsCall(ctx, "/internal/slots/enter", enter, nil)
}

// takeSlot holds until the network pause ends and the session of a gets a slot of its Role, and shows the reason of the wait on the session.
// A session with a task waits at the place of its task, and the task goes from queued to working. A session with
// no task waits behind each session that queued before it. The drain does not count a session that is not a Worker
// while the access check of its binding holds it. The Bun server program keeps the queue and the slots.
func (e *Engine) takeSlot(ctx context.Context, a *Agent) error {
	if err := e.waitForNetwork(ctx); err != nil {
		return err
	}
	role, task := a.spec.Role, a.spec.Task
	worker := workerRoles[role]
	ci := a.spec.CIFix
	if task == 0 && a.spec.Issue.Valid && !ci {
		var err error
		ci, err = e.queries.IsCIFixIssue(ctx, store.IsCIFixIssueParams{Repository: a.spec.Repository, Issue: a.spec.Issue.Int64})
		if err != nil {
			return err
		}
	}
	enter := map[string]any{"task": task, "session": a.id, "role": role, "since": nanoseconds(time.Now()), "ci": ci, "held": false}
	var epoch slotVersion
	if err := e.slotsCall(ctx, "/internal/slots/enter", enter, &epoch); err != nil {
		return err
	}
	if err := e.restoreSlots(ctx, epoch.Epoch); err != nil {
		return err
	}
	defer e.slotsCallQuiet("/internal/slots/leave", map[string]any{"task": task, "session": a.id})
	var shown queueWait
	var slots *implementerSlots
	seen := slotVersion{Version: -1}
	for {
		if err := e.slotsCall(ctx, "/internal/slots/wait", seen, &seen); err != nil {
			return err
		}
		if seen.Epoch != epoch.Epoch {
			epoch.Epoch = seen.Epoch
			if err := e.rejoinSlots(ctx, epoch.Epoch, enter); err != nil {
				return err
			}
		}
		if role == LeadRole {
			if leadCI, ok := e.leadCIFix(a.spec); ok {
				ci = leadCI
			}
		}
		queue, err := e.queuedTasks(ctx)
		if err != nil {
			return err
		}
		if err := e.followBinding(ctx, a); err != nil {
			return err
		}
		var paused queueWait
		if worker {
			if paused, err = e.pausedHarness(ctx, a.binding.Harness); err != nil {
				return err
			}
		}
		if role == ImplementerRole {
			if slots, err = e.implementerSlots(ctx, a.spec); err != nil {
				return err
			}
		}
		startOff := false
		if task != 0 {
			if startOff, err = e.startOff(ctx); err != nil {
				return err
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
		var taken slotTaken
		err = e.slotsCall(ctx, "/internal/slots/take", map[string]any{
			"task": task, "session": a.id, "role": role, "ci": ci, "followsRole": a.level == LevelRole, "worker": worker,
			"draining": slotWaitOf(draining), "startOff": slotWaitOf(stopped), "paused": slotWaitOf(paused), "noAccess": slotWaitOf(noAccess),
			"queue": queue, "maxes": maxes, "slots": slotChoicesOf(slots),
		}, &taken)
		if err != nil {
			return err
		}
		if !taken.InQueue {
			if taken.Epoch == epoch.Epoch {
				return ErrLeftQueue
			}
			epoch.Epoch, seen.Version = taken.Epoch, -1
			if err := e.rejoinSlots(ctx, epoch.Epoch, enter); err != nil {
				return err
			}
			continue
		}
		var reason queueWait
		if taken.Reason != nil {
			reason = queueWait{Wait(taken.Reason.Kind), taken.Reason.Reason}
		} else if worker && !e.trackWorker(role) {
			// The drain can start after the check above.
			if err := e.slotsCall(ctx, "/internal/slots/release", map[string]any{"ticket": taken.Ticket}, nil); err != nil {
				return err
			}
			held := map[string]any{"task": task, "session": a.id, "role": role, "since": enter["since"], "ci": ci, "held": true}
			if err := e.slotsCall(ctx, "/internal/slots/enter", held, nil); err != nil {
				return err
			}
			reason = queueWait{waitDrain, drainReason}
		}
		if reason.none() {
			a.mu.Lock()
			a.slot, a.slotTicket, a.slotBinding = role, taken.Ticket, taken.Binding
			a.mu.Unlock()
			a.tracked = a.tracked || worker
			break
		}
		if reason.kind == waitStartOff {
			if err := e.holdWork(ctx, "start", a.spec.Repository, a.spec.Issue.Int64); err != nil {
				return err
			}
		}
		if reason != shown {
			session, err := e.setQueueWait(ctx, a.id, reason)
			if err != nil {
				return err
			}
			e.publish(Change{Node: new(e.node(session))})
			if reason.kind == waitPaused || shown.kind == waitPaused {
				e.publish(Change{Pauses: true})
			}
			shown = reason
		}
	}
	if slots != nil && a.level == LevelRole {
		if err := e.useBinding(ctx, a, slots.binding(a.slotBinding)); err != nil {
			return err
		}
	}
	if task == 0 {
		return nil
	}
	moved, err := e.setTaskState(ctx, store.SetTaskStateParams{State: "working", ID: task, FromState: "queued"})
	if err != nil {
		return err
	}
	if moved == 0 {
		return ErrLeftQueue
	}
	return nil
}

// followBinding gives the session of a that waits for a slot the current binding of its task, Workstream or Role,
// because the Owner can change a setting while the session waits. A session that runs keeps its binding. For the
// Implementer, the binding of the Role is the first binding. A session of the level LevelRole gets the binding of its
// slot when it takes the slot.
func (e *Engine) followBinding(ctx context.Context, a *Agent) error {
	roles := e.mergedRoles()
	binding, level, err := e.sessionBinding(ctx, &roles, a.spec)
	if err != nil {
		return err
	}
	a.level = level
	return e.useBinding(ctx, a, binding)
}

// useBinding gives the session of a the binding, and writes it to the row of the session.
func (e *Engine) useBinding(ctx context.Context, a *Agent, binding config.RoleBinding) error {
	if binding == a.binding {
		return nil
	}
	session, err := e.queries.SetSessionBinding(ctx, store.SetSessionBindingParams{
		Harness: string(binding.Harness),
		Model:   binding.Model,
		Effort:  sql.NullString{String: binding.Effort, Valid: binding.Effort != ""},
		ID:      a.id,
	})
	if err != nil {
		return err
	}
	a.binding = binding
	e.publish(Change{Node: new(e.node(session))})
	e.publish(Change{Pauses: true})
	return nil
}

// slotChoice is a binding of the Implementer with the pause or the access check that holds a session on it, or the
// zero queueWait.
type slotChoice struct {
	ImplementerBinding
	hold queueWait
}

// implementerSlots are the bindings of the Implementer that a session can take a slot of.
type implementerSlots struct {
	choices []slotChoice
	// kept is the binding of the kept session of the task of the session when it follows the Role, or nil.
	kept *config.RoleBinding
}

// implementerSlots gives the bindings of the Implementer with their holds, for the session of spec. A session that
// cannot continue the kept session of its task has no kept binding.
func (e *Engine) implementerSlots(ctx context.Context, spec Spec) (*implementerSlots, error) {
	list := e.implementerList()
	slots := &implementerSlots{choices: make([]slotChoice, 0, len(list))}
	if spec.Continues {
		slots.kept = e.keptBinding(spec.Task)
	}
	for _, b := range list {
		hold, err := e.pausedHarness(ctx, b.Binding.Harness)
		if err != nil {
			return nil, err
		}
		if hold.none() {
			hold = e.accessHold(b.Binding)
		}
		slots.choices = append(slots.choices, slotChoice{b, hold})
	}
	return slots, nil
}

// binding gives the binding with the id id.
func (s *implementerSlots) binding(id int64) config.RoleBinding {
	return s.choices[slices.IndexFunc(s.choices, func(c slotChoice) bool { return c.ID == id })].Binding
}

// pausedHarness gives the wait for the pause of harness, or the zero queueWait when it has no pause.
func (e *Engine) pausedHarness(ctx context.Context, harness config.Harness) (queueWait, error) {
	pause, err := e.queries.GetHarnessPause(ctx, string(harness))
	switch {
	case err == nil:
		reason, err := pausedReason(pause)
		return queueWait{waitPaused, reason}, err
	case errors.Is(err, sql.ErrNoRows):
		return queueWait{}, nil
	}
	return queueWait{}, err
}

// countedTasks gives the number of the tasks that count for the cap of Autopilot: each task in dispatched, queued or
// working, except the queued task whose Implementer session waits for a binding with a pause or an access hold.
func (e *Engine) countedTasks(ctx context.Context) (int64, error) {
	active, err := e.queries.CountActiveTasks(ctx)
	if err != nil {
		return 0, err
	}
	queue, err := e.queries.ListQueuedTasks(ctx)
	if err != nil {
		return 0, err
	}
	state, err := e.slotState(ctx)
	if err != nil {
		return 0, err
	}
	for _, queued := range queue {
		if slices.Contains(state.Blocked, queued.ID) {
			active--
		}
	}
	return active, nil
}

type slotState struct {
	Running  map[string]int `json:"running"`
	Blocked  []int64        `json:"blocked"`
	Replaced bool           `json:"replaced"`
}

func (e *Engine) slotState(ctx context.Context) (slotState, error) {
	var state slotState
	err := e.bunCall(ctx, http.MethodGet, "/internal/slots/state", nil, &state)
	return state, err
}

// releaseSlot frees the slot with the ticket.
func (e *Engine) releaseSlot(ticket int64) {
	e.slotsCallQuiet("/internal/slots/release", map[string]any{"ticket": ticket})
}

// removeSlotBinding removes the counter of the Implementer binding id. With replaceWith, the counter of the binding
// replaceWith takes its place.
func (e *Engine) removeSlotBinding(id int64, replaceWith *int64) {
	e.slotsCallQuiet("/internal/slots/bindings/remove", map[string]any{"id": id, "replaceWith": replaceWith})
}
