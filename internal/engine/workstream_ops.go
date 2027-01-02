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
	case "close":
		return e.handleWorkstreamClose(ctx, repository, request.Number, request.Reason)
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

// RemoveRecurringDirs removes the directories of the recurring tasks with ids.
func (e *Engine) RemoveRecurringDirs(ids []int64) {
	e.removeRecurringDirs(ids...)
}

// RecopyAfterRemoval copies the subtree rooted at number of the repository into the Workstream above it.
func (e *Engine) RecopyAfterRemoval(ctx context.Context, repositoryName string, number int64) error {
	repository, err := e.repository(repositoryName)
	if err != nil {
		return err
	}
	return e.recopyAfterRemoval(ctx, repository, number)
}

// StopWorkstream stops the Lead and ends the live tasks of the Workstream number of the repository.
func (e *Engine) StopWorkstream(ctx context.Context, repositoryName string, number int64) error {
	repository, err := e.repository(repositoryName)
	if err != nil {
		return err
	}
	return e.stopWorkstream(ctx, repository, number)
}
