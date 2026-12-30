package engine

import (
	"context"
	"fmt"
	"log"
	"slices"

	"github.com/Mobius-Toolkit/Mobius/internal/runner"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

// minFreeDisk is the free disk space in bytes that a check on a full disk waits for.
const minFreeDisk = 20 << 30

// keepHouse lets the checks that wait for free disk space run again when
// the disk has minFreeDisk of free space, deletes the old outgoing changes that ended, deletes the old incoming changes
// that are done and the old own writes, and checks the missing Workstreams.
func (e *Engine) keepHouse(ctx context.Context) {
	if err := e.freeDisk(ctx); err != nil {
		log.Printf("Housekeeper: %v", err)
	}
	if err := e.deleteFinishedOutgoingChanges(ctx); err != nil {
		log.Printf("Housekeeper: %v", err)
	}
	if err := e.deleteOldIncomingChanges(ctx); err != nil {
		log.Printf("Housekeeper: %v", err)
	}
	if err := e.syncMissingWorkstreams(ctx, false); err != nil {
		log.Printf("Housekeeper: %v", err)
	}
}

// freeDisk dismisses the Inbox items of a full disk and wakes the checks that wait for free disk space, when the disk
// has minFreeDisk of free space.
func (e *Engine) freeDisk(ctx context.Context) error {
	free, err := runner.FreeSpace(ctx, e.config.DataDir, e.agents.Path)
	if err != nil || free < minFreeDisk {
		return err
	}
	items, err := e.Inbox(ctx)
	if err != nil {
		return err
	}
	for _, item := range items {
		if item.Kind == fullDiskKind {
			if err := e.Dismiss(ctx, item.ID); err != nil {
				return err
			}
		}
	}
	e.diskFreed.notify()
	return nil
}

// waitForDisk holds until the Housekeeper finds minFreeDisk of free space. The check of the issue of the task with
// title waits for it. All checks on a full disk share one Inbox item.
func (e *Engine) waitForDisk(ctx context.Context, task store.Task, title string) error {
	freed := e.diskFreed.wait()
	if err := e.addFullDiskItem(ctx, task, title); err != nil {
		return err
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-freed:
		return nil
	}
}

// addFullDiskItem adds the Inbox item of a full disk, unless the Inbox has one.
func (e *Engine) addFullDiskItem(ctx context.Context, task store.Task, title string) error {
	e.fullDiskItem.Lock()
	defer e.fullDiskItem.Unlock()
	items, err := e.Inbox(ctx)
	if err != nil || slices.ContainsFunc(items, func(item store.InboxItem) bool { return item.Kind == fullDiskKind }) {
		return err
	}
	free, err := runner.FreeSpace(ctx, e.config.DataDir, e.agents.Path)
	if err != nil {
		return err
	}
	repository, err := e.repository(task.Repository)
	if err != nil {
		return err
	}
	issue, err := e.existingIssue(ctx, repository, task.Issue)
	if err != nil {
		return err
	}
	err = e.addInboxItem(ctx, store.AddInboxItemParams{
		Kind:                 fullDiskKind,
		Organization:         repository.Owner(),
		Repository:           task.Repository,
		WorkstreamRepository: task.WorkstreamRepository,
		Workstream:           task.Workstream,
		Issue:                task.Issue,
		Title:                title,
		Reason:               "The disk is full",
		Text: fmt.Sprintf("The disk of the Mobius server is full. The .mobius/check of #%d \"%s\" waits for %d GiB of free space. The disk has %d GiB of free space.",
			task.Issue, title, minFreeDisk>>30, free>>30),
		Link: issue.GetHTMLURL(),
	})
	return err
}
