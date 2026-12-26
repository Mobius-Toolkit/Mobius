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
func slotWaitOf(w queueWait) *SlotWait {
	if w.none() {
		return nil
	}
	return &SlotWait{string(w.kind), w.reason}
}

// SlotWait is the kind and the reason of the wait of a session in the JSON of the slot routes.
type SlotWait struct {
	Kind   string `json:"kind"`
	Reason string `json:"reason"`
}

type slotChoiceJSON struct {
	ID   int64         `json:"id"`
	Key  string        `json:"key"`
	Max  int           `json:"max"`
	Hold *SlotWait `json:"hold"`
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

// removeSlotBinding removes the counter of the Implementer binding id. With replaceWith, the counter of the binding
// replaceWith takes its place.
func (e *Engine) removeSlotBinding(id int64, replaceWith *int64) {
	e.slotsCallQuiet("/internal/slots/bindings/remove", map[string]any{"id": id, "replaceWith": replaceWith})
}
