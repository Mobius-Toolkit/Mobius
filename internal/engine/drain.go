package engine

import (
	"context"
	"crypto/rand"
	"log"
	"net/http"
	"strconv"
	"sync"
	"time"
)

// drainReason is the queue reason of a Worker that the drain holds.
const drainReason = "Mobius prepares an upgrade"

// The roles that tryTrack records for a session that has no Agent yet or that is no session.
const (
	chatRole    = "chat"
	upgradeRole = "npm upgrade"
)

const (
	untrackAttempts  = 10
	untrackFirstWait = 100 * time.Millisecond
	untrackLastWait  = 2 * time.Second
)

// DrainEnd tells how a drain ended.
type DrainEnd string

const (
	// Drained tells that no agent of Mobius runs.
	Drained DrainEnd = "drained"
	// Cancelled tells that the Owner cancelled the drain.
	Cancelled DrainEnd = "cancelled"
)

// DrainState is the state of the drain for an upgrade.
type DrainState struct {
	On bool
	// Waiting is the number of sessions and npm upgrades that the drain waits for.
	Waiting int
}

// drain is the drain for an upgrade. While on, no Worker takes a slot. The table drain_state holds the flags: draining,
// and sealed by seal, so that a sealed drain accepts no new session and ignores a cancel. Only Go writes the flags, with
// mu held. The table drain_sessions holds a row for each session and each npm upgrade that the drain waits for: a Worker
// from its slot, each other session from its start, and an npm upgrade of installNewest. The Bun server program writes
// the rows of track, tryTrack and untrack. A row with uncounted set belongs to a session that waits for the end of a
// pause. The rows are interchangeable, because a caller of untrack gives no id.
type drain struct {
	mu sync.Mutex
	// changed wakes Drain at each change.
	changed signal
}

// drainFlags reads the flags of the drain. A failed read gives false for both.
func (e *Engine) drainFlags() (on, sealed bool) {
	row, err := e.queries.GetDrainState(context.Background())
	if err != nil {
		log.Printf("read the state of the drain: %v", err)
		return false, false
	}
	return row.Draining != 0, row.Sealed != 0
}

func (e *Engine) draining() bool {
	on, _ := e.drainFlags()
	return on
}

// sealed tells if the drain is sealed for the restart.
func (e *Engine) sealed() bool {
	_, sealed := e.drainFlags()
	return sealed
}

// count gives the number of sessions and npm upgrades that the drain waits for. The caller holds d.mu.
func (e *Engine) count() (int, error) {
	n, err := e.queries.CountDrainSessions(context.Background())
	return int(n), err
}

// waiting gives count, and gives 1 when the read fails, so the drain never reports an end that it did not see. The
// caller holds d.mu.
func (e *Engine) waiting() int {
	n, err := e.count()
	if err != nil {
		log.Printf("count the sessions of the drain: %v", err)
		return 1
	}
	return n
}

// trackAnswer is the answer of the track routes of the Bun server program.
type trackAnswer struct {
	Counted bool `json:"counted"`
}

// addSession asks the Bun server program to add the row of a session of role at path.
func (e *Engine) addSession(path, role string) bool {
	var answer trackAnswer
	err := e.bunCall(context.Background(), http.MethodPost, path, map[string]string{"role": role}, &answer)
	if err != nil {
		log.Printf("count the %s session in the drain: %v", role, err)
	}
	return err == nil && answer.Counted
}

// tryTrack counts a session of role that is not a Worker. It gives false while the drain is on, so the drain holds the
// session.
func (e *Engine) tryTrack(role string) bool {
	return e.addSession("/internal/drain/try-track", role)
}

// untrack ends the count of a session. A lost call leaves its row in drain_sessions, so the drain never ends. Thus a
// failed call goes on in a goroutine with a growing wait, because some callers hold a lock.
func (e *Engine) untrack() {
	e.untrackWith(map[string]any{"id": rand.Text()})
}

// untrackWith ends the count of the session of request. A repeat of a request with the same id ends no second count.
func (e *Engine) untrackWith(request map[string]any) {
	err := e.bunCall(context.Background(), http.MethodPost, "/internal/drain/untrack", request, nil)
	if err != nil {
		log.Printf("end the count of a session in the drain, attempt 1: %v", err)
		go e.untrackAgain(request)
	}
	e.tellCount()
}

// untrackAgain repeats a failed untrack while the Bun server program restarts. The request keeps its id, so the Bun
// server program ends the count of the session one time.
func (e *Engine) untrackAgain(request map[string]any) {
	wait := untrackFirstWait
	for attempt := 2; attempt <= untrackAttempts; attempt++ {
		time.Sleep(wait)
		wait = min(2*wait, untrackLastWait)
		err := e.bunCall(context.Background(), http.MethodPost, "/internal/drain/untrack", request, nil)
		if err == nil {
			e.tellCount()
			return
		}
		log.Printf("end the count of a session in the drain, attempt %d: %v", attempt, err)
	}
}

// TellDrainCount tells the clients the count of the drain after the Bun server program changed it.
func (e *Engine) TellDrainCount() {
	e.tellCount()
}

// tellCount tells the count of the drain to the clients while the drain is on, and wakes Drain.
func (e *Engine) tellCount() {
	d := &e.drain
	d.mu.Lock()
	on, _ := e.drainFlags()
	state := DrainState{on, e.waiting()}
	d.mu.Unlock()
	if state.On {
		e.publish(Change{Drain: &state})
	}
	d.changed.notify()
}

// Draining gives the state of the drain.
func (e *Engine) Draining() DrainState {
	d := &e.drain
	d.mu.Lock()
	defer d.mu.Unlock()
	on, _ := e.drainFlags()
	return DrainState{on, e.waiting()}
}

// Drain holds each new Worker in the queue, asks each chat to close, and waits until no session and no npm upgrade
// runs. A session that waits for the end of a pause does not count. A cancel ends the wait. A completed drain stays on,
// so a cancel still releases the held Workers when the restart does not come.
func (e *Engine) Drain(ctx context.Context) (DrainEnd, error) {
	e.TurnOnDrain()
	return e.WaitForDrain(ctx)
}

// TurnOnDrain holds each new Worker in the queue and asks each chat to close. It gives a Record with no chat when the
// drain was already on.
func (e *Engine) TurnOnDrain() Record {
	d := &e.drain
	d.mu.Lock()
	wasOn, _ := e.drainFlags()
	if err := e.queries.SetDraining(context.Background(), 1); err != nil {
		log.Printf("turn on the drain: %v", err)
	}
	state := DrainState{true, e.waiting()}
	d.mu.Unlock()
	// The Workers that wait for a slot show the drain reason.
	e.WakeQueue()
	e.notifyPauses()
	e.closeChats()
	e.publish(Change{Drain: &state})
	if wasOn {
		return Record{}
	}
	return e.organizationRecord("You turned on the drain.")
}

// WaitForDrain waits until no session and no npm upgrade runs, or until a cancel.
func (e *Engine) WaitForDrain(ctx context.Context) (DrainEnd, error) {
	d := &e.drain
	for {
		changed := d.changed.wait()
		state := e.Draining()
		if !state.On {
			return Cancelled, nil
		}
		if state.Waiting == 0 {
			return Drained, nil
		}
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-changed:
		}
	}
}

// CancelDrain ends the drain: the held Workers take their slots, and the waiting events go to the Leads. It does
// nothing to a sealed drain. It gives a Record with no chat when it ended no drain.
func (e *Engine) CancelDrain() Record {
	if e.sealed() || !e.releaseDrain() {
		return Record{}
	}
	return e.organizationRecord("You turned off the drain.")
}

// seal closes a completed drain for the restart: no session and no npm upgrade starts and a cancel does nothing, until
// abortDrain. It gives Drained when it sealed the drain, Cancelled after a cancel, and "" while a session or an npm
// upgrade runs.
func (e *Engine) seal() DrainEnd {
	d := &e.drain
	d.mu.Lock()
	defer d.mu.Unlock()
	if on, _ := e.drainFlags(); !on {
		return Cancelled
	}
	sealed, err := e.queries.SealDrain(context.Background())
	if err != nil {
		log.Printf("seal the drain: %v", err)
	}
	if err != nil || sealed == 0 {
		return ""
	}
	return Drained
}

// closePaused closes the Harness of each session that waits for the end of a pause, because the Harness process goes
// on after the exec of the restart. The restart must be sure, because a closed session cannot send a prompt. The exec
// ends the turn of such a chat session with no answer, so closePaused clears the delivery time of its message of the
// Owner. Then the first session of the new program gets the message.
func (e *Engine) closePaused() {
	for _, a := range e.uncountedAgents() {
		if id := e.unansweredMessage(a); id != 0 {
			if err := e.undeliverMessage(context.Background(), id); err != nil {
				log.Printf("clear the delivery time of message %d before the restart: %v", id, err)
			}
		}
		a.closeHarness()
	}
}

// Count modes of the route /internal/sessions/{id}/count of the Bun server program.
const (
	countAgain = "count"
	countNever = "uncount"
)

// countSession changes the count of the session in the drain with mode. It gives false when the session must count
// again after seal, and when the change fails.
func (a *Agent) countSession(mode string) bool {
	var answer struct {
		Counted bool `json:"counted"`
	}
	err := a.engine.bunCall(context.Background(), http.MethodPost, "/internal/sessions/"+strconv.FormatInt(a.id, 10)+"/count", map[string]string{"mode": mode}, &answer)
	if err != nil {
		log.Printf("change the count of the session %d in the drain: %v", a.id, err)
		return mode == countNever
	}
	return answer.Counted
}

// uncountedAgents gives the live sessions that wait for the end of a pause. The Bun server program knows which they are.
func (e *Engine) uncountedAgents() []*Agent {
	var answer struct {
		Sessions []int64 `json:"sessions"`
	}
	if err := e.bunCall(context.Background(), http.MethodPost, "/internal/sessions/uncounted", struct{}{}, &answer); err != nil {
		log.Printf("read the sessions that wait for the end of a pause: %v", err)
		return nil
	}
	var agents []*Agent
	for _, id := range answer.Sessions {
		if a := e.liveAgent(id); a != nil {
			agents = append(agents, a)
		}
	}
	return agents
}

// unansweredMessage gives the id of the message of the Owner or of an approval that the turn of the chat session a
// runs, or 0.
func (e *Engine) unansweredMessage(a *Agent) int64 {
	e.chatsMu.Lock()
	defer e.chatsMu.Unlock()
	for _, c := range e.chats {
		if c.agent == a && c.current != nil && c.current.message != nil && (c.current.message.Author == ownerAuthor || c.current.message.Author == approvalAuthor) {
			return c.current.message.ID
		}
	}
	return 0
}

// abortDrain ends a sealed drain when the restart fails. It gives the Approval messages that storeChat held while
// Mobius was sealed.
func (e *Engine) abortDrain() {
	d := &e.drain
	e.chatOrder.Lock()
	d.mu.Lock()
	if err := e.queries.SetDrainSealed(context.Background(), 0); err != nil {
		log.Printf("unseal the drain: %v", err)
	}
	d.mu.Unlock()
	for key, items := range e.sealedApprovals {
		e.handedChats[key] = true
		e.give(key, false, items...)
	}
	clear(e.sealedApprovals)
	e.chatOrder.Unlock()
	e.releaseDrain()
}

func (e *Engine) releaseDrain() bool {
	d := &e.drain
	d.mu.Lock()
	if on, _ := e.drainFlags(); !on {
		d.mu.Unlock()
		return false
	}
	if err := e.queries.SetDraining(context.Background(), 0); err != nil {
		log.Printf("turn off the drain: %v", err)
	}
	d.mu.Unlock()
	d.changed.notify()
	e.publish(Change{Drain: &DrainState{}})
	e.WakeQueue()
	e.notifyPauses()
	if err := e.giveDrainRefusals(context.Background(), false); err != nil {
		log.Printf("tell the agents the calls that the drain refused: %v", err)
	}
	if err := e.wakeAllEvents(context.Background()); err != nil {
		log.Printf("give the waiting events to the Leads after the drain: %v", err)
	}
	return true
}
