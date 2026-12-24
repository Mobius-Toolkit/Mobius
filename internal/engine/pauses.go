package engine

import (
	"context"
	"database/sql"
	"errors"
	"log"
	"net/http"
	"time"

	"github.com/coder/acp-go-sdk"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/runner"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

// pausedPrefix starts the queue reason of a session that waits for the end of a pause of its Harness.
const pausedPrefix = "paused until "

// movingRoles are the Roles whose session leaves a wait for a pause when the Harness of its Role changes.
var movingRoles = []string{
	LeadRole, CoordinatorRole, ImplementerRole, ReviewerRole, JudgeRole,
	TriagerRole, CuratorRole, DiagnoserRole, ResearcherRole,
}

// errMoved tells that the Owner changed the Harness of the Role of a session while it waited for a pause, or that
// another binding of the Implementer has no hold. The session ends with the reason "moved", and its caller starts the
// work again on the new binding.
var errMoved = errors.New("the Harness of the Role changed")

// The Bun server program keeps the pauses: it writes the table harness_pauses, adds the chat message of a pause, ends
// each pause at its time and keeps the sessions that wait for the end of a pause.

type pauseErrorJSON struct {
	Code    int     `json:"code"`
	Message string  `json:"message"`
	Data    *string `json:"data"`
}

// pauseTrigger is the cause of a pause: a failed prompt, the text of a reply, or an account notification.
type pauseTrigger map[string]any

func errorTrigger(err *acp.RequestError, hint time.Time) pauseTrigger {
	failure := pauseErrorJSON{Code: err.Code, Message: err.Message}
	if len(err.Data) > 0 && string(err.Data) != "null" {
		data := string(err.Data)
		failure.Data = &data
	}
	var text *string
	if !hint.IsZero() {
		nanos := nanoseconds(hint)
		text = &nanos
	}
	return pauseTrigger{"kind": "error", "error": failure, "hint": text}
}

func replyTrigger(text string, subscription bool) pauseTrigger {
	return pauseTrigger{"kind": "reply", "text": text, "subscription": subscription}
}

var accountTrigger = pauseTrigger{"kind": "account"}

type pauseChatJSON struct {
	Organization string `json:"organization"`
	Repository   string `json:"repository"`
	Workstream   int64  `json:"workstream"`
}

type pauseSessionJSON struct {
	HasChat bool          `json:"hasChat"`
	Chat    pauseChatJSON `json:"chat"`
	Subject string        `json:"subject"`
	Account string        `json:"account"`
	Moves   bool          `json:"moves"`
}

type pauseAnswer struct {
	Paused bool    `json:"paused"`
	Until  *string `json:"until"`
}

type pauseRolesJSON struct {
	Role      string   `json:"role"`
	Harnesses []string `json:"harnesses"`
}

type pauseVersion struct {
	Version int64  `json:"version"`
	Epoch   string `json:"epoch"`
}

type pauseWait struct {
	pauseVersion
	Moved bool `json:"moved"`
	Pause *struct {
		Until  string `json:"until"`
		Reason string `json:"reason"`
	} `json:"pause"`
}

// pauseCall calls a pause route of the Bun server program. It gives the error of ctx when ctx ended.
func (e *Engine) pauseCall(ctx context.Context, path string, request, answer any) error {
	err := e.bunCall(ctx, http.MethodPost, path, request, answer)
	if err != nil && ctx.Err() != nil {
		return ctx.Err()
	}
	return err
}

// pauseCallQuiet calls a pause route that no caller can retry, and logs its error.
func (e *Engine) pauseCallQuiet(path string, request any) {
	ctx, cancel := context.WithTimeout(context.Background(), slotTimeout)
	defer cancel()
	if err := e.bunCall(ctx, http.MethodPost, path, request, nil); err != nil {
		log.Printf("call %s: %v", path, err)
	}
}

// endDuePauses ends each pause whose end is not after the time of the engine.
func (e *Engine) endDuePauses(ctx context.Context) {
	now := e.timeNow().UTC().Format(time.RFC3339Nano)
	if err := e.pauseCall(ctx, "/internal/pauses/end-due", map[string]any{"now": now}, nil); err != nil {
		log.Printf("end the due pauses: %v", err)
	}
}

// notifyPauses wakes the sessions that wait for the end of a pause and the sessions that wait for a check slot, after
// a change that they read: the drain, the access check of a binding or the Roles.
func (e *Engine) notifyPauses() {
	e.pausesChanged.notify()
	e.pauseCallQuiet("/internal/pauses/notify", map[string]any{})
}

// pauseRoles gives the Harnesses that each moving Role accepts in roles: for the Implementer, the Harness of each
// binding of implementers.
func pauseRoles(roles *config.Roles, implementers []ImplementerBinding) []pauseRolesJSON {
	list := make([]pauseRolesJSON, 0, len(movingRoles))
	for _, role := range movingRoles {
		harnesses := []string{}
		if role == ImplementerRole {
			for _, b := range implementers {
				harnesses = append(harnesses, string(b.Binding.Harness))
			}
		} else {
			binding, _ := roleBinding(roles, role)
			harnesses = append(harnesses, string(binding.Harness))
		}
		list = append(list, pauseRolesJSON{role, harnesses})
	}
	return list
}

// movePauseWaiters moves each session that waits for a pause and whose Harness is not the Harness of its Role in
// roles. A session that got its binding from a setting of its task or Workstream never moves.
func (e *Engine) movePauseWaiters(roles *config.Roles, implementers []ImplementerBinding) {
	e.pauseCallQuiet("/internal/pauses/move", map[string]any{"roles": pauseRoles(roles, implementers)})
}

// pauseQuiet pauses the Harness harness with no chat message when err of its access check is a usage limit. It tells if
// the pause started or was there.
func (e *Engine) pauseQuiet(ctx context.Context, harness config.Harness, err *acp.RequestError) (pauseAnswer, error) {
	var answer pauseAnswer
	callErr := e.pauseCall(ctx, "/internal/pauses/pause", map[string]any{"harness": string(harness), "trigger": errorTrigger(err, time.Time{}), "session": nil}, &answer)
	return answer, callErr
}

// pauseSubject names the session of spec in the message of a pause of a session with no chat of its own.
func pauseSubject(spec Spec) string {
	subject := roleTitle(spec.Role)
	if spec.Issue.Valid {
		subject += " of " + eventRef(spec.WorkstreamRepository, spec.Repository, spec.Issue.Int64)
	}
	return subject
}

// pause pauses the Harness of a for trigger. A session that saves its chat adds no chat message.
func (a *Agent) pause(ctx context.Context, trigger pauseTrigger) (pauseAnswer, error) {
	var session *pauseSessionJSON
	if !a.isSaving() {
		spec := a.spec
		hasChat := a.replyState().HasChat
		moves := false
		if !hasChat {
			var err error
			if moves, err = a.movesOnPause(ctx); err != nil {
				return pauseAnswer{}, err
			}
		}
		a.mu.Lock()
		account := a.account
		a.mu.Unlock()
		session = &pauseSessionJSON{
			HasChat: hasChat,
			Chat:    pauseChatJSON{spec.Organization, spec.WorkstreamRepository, spec.Workstream},
			Subject: pauseSubject(spec),
			Account: account,
			Moves:   moves,
		}
	}
	var answer pauseAnswer
	err := a.engine.pauseCall(ctx, "/internal/pauses/pause", map[string]any{"harness": string(a.binding.Harness), "trigger": trigger, "session": session}, &answer)
	return answer, err
}

// pauseForReplyLimit pauses the Harness of a until the reset time in text, or for the wait of a usage limit with no
// reset time. The subscription error of Claude Code has no reset time, so subscription pauses for that wait.
func (a *Agent) pauseForReplyLimit(ctx context.Context, text string, subscription bool) error {
	_, err := a.pause(ctx, replyTrigger(text, subscription))
	return err
}

// pauseForLimit gives true when err of a prompt is a usage limit of the Harness of a. Then it pauses the Harness.
func (a *Agent) pauseForLimit(ctx context.Context, err error) (bool, error) {
	var requestErr *acp.RequestError
	if !errors.As(err, &requestErr) {
		return false, nil
	}
	var hint time.Time
	if millis := a.limitState().ResetHint; millis != 0 {
		hint = time.UnixMilli(millis)
	}
	answer, pauseErr := a.pause(ctx, errorTrigger(requestErr, hint))
	if pauseErr != nil {
		return false, pauseErr
	}
	return answer.Paused, nil
}

// authStatus handles an account notification of Claude Code. An account that is not the Claude subscription pauses
// the Harness for a usage limit with no reset time, before the turn fails. It does not change the turn that runs: a
// turn that ends with no error keeps its reply and is not sent again. The Claude subscription ends that pause. The
// notification auth/status_update is a part of ACP, so the other Harnesses can send it too: they pause no Harness.
func (a *Agent) authStatus(status runner.AuthStatus) {
	if a.binding.Harness != config.ClaudeCode {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), slotTimeout)
	defer cancel()
	if status.Kind == "account" {
		a.mu.Lock()
		a.account = ""
		a.mu.Unlock()
		if err := a.engine.pauseCall(ctx, "/internal/pauses/end-auth", map[string]any{}, nil); err != nil {
			log.Printf("end the pause of %s after the notification of the Claude subscription: %v", a.binding.Harness, err)
		}
		return
	}
	account := status.Label
	if status.Detail != "" {
		account += " (" + status.Detail + ")"
	}
	a.mu.Lock()
	a.account = account
	a.mu.Unlock()
	if _, err := a.pause(ctx, accountTrigger); err != nil {
		log.Printf("pause %s for the account %s: %v", a.binding.Harness, account, err)
	}
}

// movesOnPause tells if the session of a goes on another Harness when its Harness has a pause, instead of it waits for
// the end of the pause. Only an Implementer session that follows the Role moves, and only when a binding with another
// Harness has no hold.
func (a *Agent) movesOnPause(ctx context.Context) (bool, error) {
	if a.spec.Role != ImplementerRole || a.level != LevelRole {
		return false, nil
	}
	return a.engine.hasFreeImplementerBinding(ctx, a.binding.Harness)
}

// hasFreeImplementerBinding tells if a binding of the Implementer with a Harness other than harness has no pause of its
// Harness and no access hold.
func (e *Engine) hasFreeImplementerBinding(ctx context.Context, harness config.Harness) (bool, error) {
	type binding struct {
		Harness string `json:"harness"`
		Held    bool   `json:"held"`
	}
	list := e.implementerList()
	bindings := make([]binding, 0, len(list))
	for _, b := range list {
		bindings = append(bindings, binding{string(b.Binding.Harness), !e.accessHold(b.Binding).none()})
	}
	var answer struct {
		Free bool `json:"free"`
	}
	err := e.pauseCall(ctx, "/internal/pauses/has-free-binding", map[string]any{"harness": string(harness), "bindings": bindings}, &answer)
	return answer.Free, err
}

// waitPause asks the Bun server program for the pause of a. It holds until the pauses change after seen, or until the
// session of a must move. A value on stop cancels the call, and stopped tells that it did.
func (e *Engine) waitPause(ctx context.Context, a *Agent, seen pauseVersion, stop <-chan struct{}) (answer pauseWait, stopped bool, err error) {
	waitCtx, cancel := context.WithCancel(ctx)
	fired := make(chan bool, 1)
	go func() {
		select {
		case <-stop:
			fired <- true
			cancel()
		case <-waitCtx.Done():
			fired <- false
		}
	}()
	roles := e.mergedRoles()
	err = e.pauseCall(waitCtx, "/internal/pauses/wait", map[string]any{
		"session": a.id, "harness": string(a.binding.Harness), "role": a.spec.Role, "followsRole": a.level == LevelRole,
		"roles": pauseRoles(&roles, e.implementerList()), "since": seen.Version, "epoch": seen.Epoch,
	}, &answer)
	cancel()
	return answer, <-fired, err
}

// waitForPause holds until the Harness of a has no pause. The session shows the pause in its queue reason while it
// waits. While the drain is on, the drain does not count the session. After the end of the pause, the session counts
// again before it goes on. After seal, it does not go on: it waits until abortDrain or the restart ends it. A session of
// a moving Role gives errMoved when the Harness of its Role changes. An Implementer session that follows the Role also
// gives errMoved when a binding with another Harness has no hold. A value on stop gives errStopped when a stop is
// pending. A nil stop never ends the wait.
func (a *Agent) waitForPause(ctx context.Context, stop <-chan struct{}) error {
	e := a.engine
	defer e.pauseCallQuiet("/internal/pauses/forget", map[string]any{"session": a.id})
	shown := false
	seen := pauseVersion{Version: -1}
	for {
		answer, stopped, err := e.waitPause(ctx, a, seen, stop)
		if stopped {
			a.mu.Lock()
			pending := a.stopRequested
			a.mu.Unlock()
			if pending {
				a.setUncounted(false)
				if shown {
					if err := a.clearPauseReason(ctx); err != nil {
						return err
					}
				}
				return errStopped
			}
		}
		if err != nil {
			if stopped && ctx.Err() == nil {
				continue
			}
			return err
		}
		seen = answer.pauseVersion
		if answer.Moved {
			return errMoved
		}
		if answer.Pause == nil {
			if !a.setUncounted(false) {
				continue
			}
			if !shown {
				return nil
			}
			return a.clearPauseReason(ctx)
		}
		moves, err := a.movesOnPause(ctx)
		if err != nil {
			return err
		}
		if moves {
			if !a.setUncounted(false) {
				continue
			}
			return errMoved
		}
		if !shown {
			reason, err := pausedReason(store.HarnessPause{Harness: string(a.binding.Harness), PausedUntil: answer.Pause.Until, Reason: answer.Pause.Reason})
			if err != nil {
				return err
			}
			queued, err := e.setQueueWait(ctx, a.id, queueWait{waitPaused, reason})
			if err != nil {
				return err
			}
			e.publish(Change{Node: new(e.node(queued))})
			e.publish(Change{Pauses: true})
			e.publishChat(a)
			shown = true
		}
		a.setUncounted(e.draining())
	}
}

// clearPauseReason removes the queue reason of a wait for a pause from the session of a.
func (a *Agent) clearPauseReason(ctx context.Context) error {
	e := a.engine
	cleared, err := e.queries.ClearQueueReason(ctx, a.id)
	if err != nil {
		return err
	}
	e.publish(Change{Node: new(e.node(cleared))})
	e.publish(Change{Pauses: true})
	e.publishChat(a)
	return nil
}

// harnessPause gives the pause of harness, or nil when harness has no pause.
func (e *Engine) harnessPause(ctx context.Context, harness config.Harness) (*store.HarnessPause, error) {
	pause, err := e.queries.GetHarnessPause(ctx, string(harness))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &pause, nil
}

func pausedReason(pause store.HarnessPause) (string, error) {
	until, err := time.Parse(time.RFC3339Nano, pause.PausedUntil)
	if err != nil {
		return "", err
	}
	return pausedPrefix + until.UTC().Format(timeFormat), nil
}

// PausedUntil gives the end of the pause that session waits for, or nil when the session does not wait for a pause.
func (e *Engine) PausedUntil(ctx context.Context, session store.Session) (*time.Time, error) {
	return e.pausedUntil(ctx, session.Harness, Wait(session.QueueWait.String))
}

// waitsForPause tells if the open session id has the queue reason of a wait for a pause.
func (e *Engine) waitsForPause(ctx context.Context, id int64) (bool, error) {
	session, err := e.queries.GetSession(ctx, id)
	if err != nil {
		return false, err
	}
	return Wait(session.QueueWait.String) == waitPaused, nil
}

func pauseEnd(pause store.HarnessPause) (*time.Time, error) {
	until, err := time.Parse(time.RFC3339Nano, pause.PausedUntil)
	if err != nil {
		return nil, err
	}
	return &until, nil
}

// PauseBinding is a binding of a Role with the Harness of its pause.
type PauseBinding struct {
	Harness string `json:"harness"`
	Model   string `json:"model"`
}

// PauseRoleBindings are the bindings of a Role: one binding, or each binding of the Implementer.
type PauseRoleBindings struct {
	Role     string         `json:"role"`
	Bindings []PauseBinding `json:"bindings"`
}

// PauseRoleBindings gives the Role bindings that the list of pauses shows as users of a paused Harness.
func (e *Engine) PauseRoleBindings() []PauseRoleBindings {
	roles := e.mergedRoles()
	implementer := bindingList(roles.Implementer, e.implementerBindings())
	var list []PauseRoleBindings
	for _, named := range roles.Bindings() {
		bindings := []PauseBinding{{string(named.Binding.Harness), named.Binding.Model}}
		if named.Role == ImplementerRole {
			bindings = bindings[:0]
			for _, b := range implementer {
				bindings = append(bindings, PauseBinding{string(b.Binding.Harness), b.Binding.Model})
			}
		}
		list = append(list, PauseRoleBindings{named.Role, bindings})
	}
	return list
}

// AddPauseMessage adds text to the chat key as a message of Mobius.
func (e *Engine) AddPauseMessage(ctx context.Context, key ChatKey, text string) error {
	_, err := e.addChatMessage(ctx, key, mobiusAuthor, text, "", "", nil, nil, false, 0)
	return err
}

// Organizations gives the organizations that Mobius has a repository of.
func (e *Engine) Organizations() []string {
	return e.github.Organizations()
}

// CallBun calls a route of the Bun server program on its Unix socket.
func (e *Engine) CallBun(ctx context.Context, method, path string, request, answer any) error {
	return e.bunCall(ctx, method, path, request, answer)
}
