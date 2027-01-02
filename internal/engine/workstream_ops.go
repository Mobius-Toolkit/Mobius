package engine

import (
	"context"
	"fmt"
	"log"
)

// WorkstreamOp is the request of a Go Workstream function that the Bun handlers of the incoming changes call.
type WorkstreamOp struct {
	Repository string `json:"repository"`
	Op         string `json:"op"`
	Number     int64  `json:"number"`
	Actor      string `json:"actor"`
	Level      string `json:"level"`
	Reason     string `json:"reason"`
}

// ApplyWorkstreamOp runs the function that the op names for the Workstream number of the repository.
func (e *Engine) ApplyWorkstreamOp(ctx context.Context, request WorkstreamOp) error {
	repository, err := e.repository(request.Repository)
	if err != nil {
		return err
	}
	switch request.Op {
	case "add", "reopen":
		issue, err := repository.Issue(ctx, request.Number)
		if err != nil {
			return err
		}
		if issue == nil || !hasLabel(issue, workstreamLabel) {
			if request.Op == "add" {
				return e.recopyAfterRemoval(ctx, repository, request.Number)
			}
			return nil
		}
		add := e.addWorkstreamFromEvent
		if request.Op == "reopen" {
			add = e.reopenWorkstream
		}
		copyFailed, err := add(ctx, repository, issue, request.Actor, e.isCopied(ctx, repository.FullName))
		if copyFailed {
			e.breakCopy(ctx, repository.FullName)
		}
		return err
	case "close":
		return e.handleWorkstreamClose(ctx, repository, request.Number, request.Reason)
	case "remove":
		return e.removeWorkstream(ctx, repository, request.Number)
	case "apply-level":
		// The level is stored, so a failed read of GitHub must not hold the change or the poll.
		if err := e.applyLevel(ctx, request.Repository, request.Number, request.Level); err != nil {
			log.Printf("act on the live tasks of %s#%d after the level %s: %v", request.Repository, request.Number, request.Level, err)
		}
		return nil
	default:
		return fmt.Errorf("unknown Workstream operation %q", request.Op)
	}
}
