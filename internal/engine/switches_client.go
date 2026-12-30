package engine

import (
	"context"
	"net/http"
)

// startOffReason is the queue reason of a session of a task that the Start switch holds.
const startOffReason = "Autopilot paused: no task starts"

// startOffRefusal is the text of a Lead tool that the Start switch refuses.
const startOffRefusal = "Mobius started no task: the Owner turned Start off on the Settings page. Try again after the Owner turns Start on."

// repairsOffRefusal is the text of a Lead tool that the Repairs switch refuses.
const repairsOffRefusal = "Mobius started no task: the Owner turned Repairs off on the Settings page. Try again after the Owner turns Repairs on."

// switchesOff is the state of the global switches that the Bun server program holds. true means off.
type switchesOff struct {
	Start   bool `json:"start"`
	Merge   bool `json:"merge"`
	Repairs bool `json:"repairs"`
}

func (e *Engine) switchesOff(ctx context.Context) (switchesOff, error) {
	var off switchesOff
	err := e.bunCall(ctx, http.MethodPost, "/internal/switches/off", map[string]any{}, &off)
	return off, err
}

// startOff tells if the Start switch is off.
func (e *Engine) startOff(ctx context.Context) (bool, error) {
	off, err := e.switchesOff(ctx)
	return off.Start, err
}

// repairsOff tells if the Repairs switch is off.
func (e *Engine) repairsOff(ctx context.Context) (bool, error) {
	off, err := e.switchesOff(ctx)
	return off.Repairs, err
}

// mergeOff tells if the Merge switch is off.
func (e *Engine) mergeOff(ctx context.Context) (bool, error) {
	off, err := e.switchesOff(ctx)
	return off.Merge, err
}

// repairIssue tells if the issue is the issue of a CI break, a check timeout, an init failure or a CI failure of repository.
func (e *Engine) repairIssue(ctx context.Context, repository string, issue int64) (bool, error) {
	var answer struct {
		Repair bool `json:"repair"`
	}
	err := e.bunCall(ctx, http.MethodPost, "/internal/switches/repair-issue", map[string]any{"repository": repository, "issue": issue}, &answer)
	return answer.Repair, err
}

// holdWork records that the switch kind holds the work of the issue of repository.
func (e *Engine) holdWork(ctx context.Context, kind, repository string, issue int64) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/switches/hold", map[string]any{"kind": kind, "repository": repository, "issue": issue}, nil)
}

// holdStart tells if the Start switch is off, and then records the issue as held work. It is the check of each
// start of a task.
func (e *Engine) holdStart(ctx context.Context, repository string, issue int64) (bool, error) {
	off, err := e.startOff(ctx)
	if err != nil || !off {
		return false, err
	}
	return true, e.holdWork(ctx, "start", repository, issue)
}

// startOffRefused gives the refusal of a Lead tool while the Start switch is off, or nil.
func (e *Engine) startOffRefused(ctx context.Context) error {
	off, err := e.startOff(ctx)
	if err != nil || !off {
		return err
	}
	return refuse(startOffRefusal)
}

// holdRepairs tells if the Repairs switch is off and the issue is a repair issue, and then records the issue as held
// work. It comes after holdStart at each start of a task.
func (e *Engine) holdRepairs(ctx context.Context, repository string, issue int64) (bool, error) {
	off, err := e.repairsOff(ctx)
	if err != nil || !off {
		return false, err
	}
	repair, err := e.repairIssue(ctx, repository, issue)
	if err != nil || !repair {
		return false, err
	}
	return true, e.holdWork(ctx, "repairs", repository, issue)
}

// repairsOffRefused gives the refusal of a Lead tool for a repair issue while the Repairs switch is off, or nil.
func (e *Engine) repairsOffRefused(ctx context.Context, repository string, issue int64) error {
	off, err := e.repairsOff(ctx)
	if err != nil || !off {
		return err
	}
	repair, err := e.repairIssue(ctx, repository, issue)
	if err != nil || !repair {
		return err
	}
	return refuse(repairsOffRefusal)
}
