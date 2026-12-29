package engine

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"slices"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
)

// keptCallTimeout is the time limit of a request to the kept session routes of the Bun server program. A request can
// close the Harness processes of many kept sessions.
const keptCallTimeout = time.Minute

// beforeKeep runs after the row of the done round ends and before the engine stores the kept session. A test uses it
// to stop the task in the window between the end of the round and the keep.
var beforeKeep = func(int64, *bunSession) {}

var afterContinue func(*Agent)

// keptSession is the open Harness process of an Implementer round that a later round of the same task continues. The
// row of the earlier round is ended, so a kept session holds no Worker slot. The Bun server program keeps the session
// and its time. Go keeps the update reader of the session while it is kept.
type keptSession struct {
	session *bunSession
	key     string
	// row is the id of the sessions row of the round whose process this is.
	row int64
	// binding is the Role binding of the Harness process. A round with another binding starts a new process.
	binding config.RoleBinding
	// level is the level of binding: LevelTask, LevelWorkstream or LevelRole.
	level string
	keptState
}

// keptState is the text that the Bun server program stores with a kept session and gives back at take.
type keptState struct {
	// CopiedSkills are the names of the skills that Mobius copied into the Harness process.
	CopiedSkills []string `json:"copiedSkills"`
	// Brief, Project, Issue, Comments and Report are the texts that the session got, so a later short prompt sends only a
	// change. Project is the section "# Project", or "". Report is the report text that the session knows, from its
	// prompt or from its own submit_report call.
	Brief    string `json:"brief"`
	Project  string `json:"project"`
	Issue    string `json:"issue"`
	Comments string `json:"comments"`
	Report   string `json:"report"`
}

// keptCall calls a kept session route of the Bun server program and logs its error.
func (e *Engine) keptCall(path string, request, answer any) error {
	ctx, cancel := context.WithTimeout(context.Background(), keptCallTimeout)
	defer cancel()
	err := e.bunCall(ctx, http.MethodPost, path, request, answer)
	if err != nil {
		log.Printf("call %s: %v", path, err)
	}
	return err
}

// keepSession keeps k for the next round of the task. The Bun server program closes the earlier kept session of the
// task. After the call, the Bun server program owns k, also when the call fails, so the engine never closes it then.
func (e *Engine) keepSession(task int64, k *keptSession) {
	state, err := json.Marshal(k.keptState)
	if err != nil {
		log.Printf("write the state of the kept session %d: %v", k.row, err)
		e.closeUnkept(k)
		return
	}
	e.keptMu.Lock()
	e.keptReaders[task] = k.session
	e.keptMu.Unlock()
	err = e.keptCall("/internal/kept", map[string]any{
		"task": task, "row": k.row, "session": k.session.ID(), "key": k.key, "binding": bindingKey(k.binding),
		"level": k.level, "state": string(state), "now": e.timeNow().Format(time.RFC3339Nano),
	}, nil)
	if err != nil {
		e.closeKeptReader(task)
	}
}

// closeUnkept closes a session that the Bun server program does not keep, and its MCP key.
func (e *Engine) closeUnkept(k *keptSession) {
	k.session.Close()
	e.closeMCPKey(k.key)
	e.usageCallQuiet("/internal/usage/forget", map[string]any{"session": k.row})
}

func (e *Engine) closeKeptReader(task int64) {
	e.keptMu.Lock()
	delete(e.keptReaders, task)
	e.keptMu.Unlock()
}

// keptUntil gives the time when Mobius closes the kept session of the row, or the zero time when it keeps none.
func (e *Engine) keptUntil(row int64) time.Time {
	until, err := e.queries.GetKeptUntil(context.Background(), row)
	if errors.Is(err, sql.ErrNoRows) {
		return time.Time{}
	}
	if err != nil {
		log.Printf("read the end of the keep time of the session %d: %v", row, err)
		return time.Time{}
	}
	parsed, err := time.Parse(time.RFC3339Nano, until)
	if err != nil {
		log.Printf("read the end of the keep time of the session %d: %v", row, err)
	}
	return parsed
}

// closeKept closes and removes the kept session of the task, when it has one.
func (e *Engine) closeKept(task int64) {
	e.closeKeptReader(task)
	_ = e.keptCall("/internal/kept/close", map[string]any{"task": task}, nil)
}

// takeKeptSession gives the kept session of the task for a round with binding, and removes it. The Bun server program
// closes the kept session when the round cannot use it.
func (e *Engine) takeKeptSession(task int64, binding config.RoleBinding) *keptSession {
	e.keptMu.Lock()
	reader := e.keptReaders[task]
	delete(e.keptReaders, task)
	e.keptMu.Unlock()
	if reader == nil {
		// The Bun server program can still keep a session that Go has no reader for.
		_ = e.keptCall("/internal/kept/close", map[string]any{"task": task}, nil)
		return nil
	}
	var answer struct {
		Kept *struct {
			Row   int64  `json:"row"`
			Key   string `json:"key"`
			State string `json:"state"`
		} `json:"kept"`
	}
	err := e.keptCall("/internal/kept/take", map[string]any{
		"task": task, "binding": bindingKey(binding), "now": e.timeNow().Format(time.RFC3339Nano),
	}, &answer)
	if err != nil || answer.Kept == nil {
		return nil
	}
	k := &keptSession{session: reader, key: answer.Kept.Key, row: answer.Kept.Row, binding: binding}
	if err := json.Unmarshal([]byte(answer.Kept.State), &k.keptState); err != nil {
		log.Printf("read the state of the kept session %d: %v", k.row, err)
		e.closeUnkept(k)
		return nil
	}
	return k
}

// keptBinding gives the key of the binding of the kept session of the task when it follows the Role, or nil.
func (e *Engine) keptBinding(task int64) *string {
	var answer struct {
		Binding *string `json:"binding"`
	}
	if err := e.keptCall("/internal/kept/binding", map[string]any{"task": task}, &answer); err != nil {
		return nil
	}
	return answer.Binding
}

// hasBinding tells if a binding of list is equal to binding.
func hasBinding(list []ImplementerBinding, binding config.RoleBinding) bool {
	return slices.ContainsFunc(list, func(b ImplementerBinding) bool { return b.Binding == binding })
}

// closeStaleKept closes each kept session that follows the Role and whose binding is no binding of the Implementer
// bindings in list.
func (e *Engine) closeStaleKept(list []ImplementerBinding) {
	keys := make([]string, 0, len(list))
	for _, b := range list {
		keys = append(keys, bindingKey(b.Binding))
	}
	_ = e.keptCall("/internal/kept/close-stale", map[string]any{"bindings": keys}, nil)
}

// closeKeptSessions closes each kept session. The Engine calls it at its stop, and the drain before the restart.
func (e *Engine) closeKeptSessions() {
	e.keptMu.Lock()
	e.keptReaders = map[int64]*bunSession{}
	e.keptMu.Unlock()
	_ = e.keptCall("/internal/kept/close-all", nil, nil)
}

// expireKeptSessions closes each kept session whose keep time ended or whose Harness process ended. The poll calls it.
func (e *Engine) expireKeptSessions() {
	_ = e.keptCall("/internal/kept/expire", map[string]any{"now": e.timeNow().Format(time.RFC3339Nano)}, nil)
}
