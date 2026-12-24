package engine

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"slices"

	"github.com/Mobius-Toolkit/Mobius/internal/runner"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

// minFreeDisk is the free disk space in bytes that a check on a full disk waits for.
const minFreeDisk = 20 << 30

// keepHouse prunes the records of the removed worktrees, lets the checks that wait for free disk space run again when
// the disk has minFreeDisk of free space, deletes the old outgoing changes that ended, deletes the old incoming changes
// that are done and the old own writes, and checks the missing Workstreams.
func (e *Engine) keepHouse(ctx context.Context) {
	if err := e.pruneWorktrees(ctx); err != nil {
		log.Printf("Housekeeper: %v", err)
	}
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

// pruneWorktrees removes the records of the worktrees whose directories are gone from the bare clone of each repository
// below worktrees.
func (e *Engine) pruneWorktrees(ctx context.Context) error {
	worktrees := filepath.Join(e.config.DataDir, "worktrees")
	owners, err := subdirectories(worktrees)
	if err != nil {
		return err
	}
	e.gitMu.Lock()
	defer e.gitMu.Unlock()
	for _, owner := range owners {
		repositories, err := subdirectories(filepath.Join(worktrees, owner))
		if err != nil {
			return err
		}
		for _, repository := range repositories {
			if err := runner.Prune(ctx, e.config.DataDir, owner+"/"+repository); err != nil {
				return err
			}
		}
	}
	return nil
}

// subdirectories gives the names of the directories in dir. A dir that does not exist has none.
func subdirectories(dir string) ([]string, error) {
	entries, err := os.ReadDir(dir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var names []string
	for _, entry := range entries {
		if entry.IsDir() {
			names = append(names, entry.Name())
		}
	}
	return names, nil
}
