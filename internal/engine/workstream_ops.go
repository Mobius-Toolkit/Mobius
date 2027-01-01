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
	Title      string `json:"title"`
	Body       string `json:"body"`
	Level      string `json:"level"`
	Reason     string `json:"reason"`
	On         bool   `json:"on"`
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
	case "title":
		return e.setTitle(ctx, repository, request.Number, request.Title)
	case "brief":
		return e.changeBrief(ctx, repository, request.Number, request.Actor, request.Body)
	case "level":
		if err := e.changeLevel(ctx, repository, request.Number, request.Title, request.Level, "@"+request.Actor); err != nil {
			return err
		}
		// The level is stored, so a failed read of GitHub must not hold the change or the poll.
		if err := e.applyLevel(ctx, request.Repository, request.Number, request.Level); err != nil {
			log.Printf("act on the live tasks of %s#%d after the level %s: %v", request.Repository, request.Number, request.Level, err)
		}
		return nil
	case "evergreen":
		err = e.setEvergreen(ctx, repository, request.Number, request.On)
	case "maintenance":
		err = e.setMaintenance(ctx, repository, request.Number, request.On)
	case "skills":
		err = e.setSkills(ctx, repository, request.Number, request.On)
	default:
		return fmt.Errorf("unknown Workstream operation %q", request.Op)
	}
	if err != nil {
		return err
	}
	e.publish(Change{Workstreams: true})
	return nil
}
