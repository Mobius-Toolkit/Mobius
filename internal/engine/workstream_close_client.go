package engine

import (
	"context"
	"database/sql"
	"fmt"
	"log"
	"net/http"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
)

// retryWorkstreamCloses asks the Bun server program to run again the close of each Workstream of repository whose
// earlier close failed.
func (e *Engine) retryWorkstreamCloses(ctx context.Context, repository github.Repository) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/workstream-close/retry", map[string]any{"repository": repository.FullName}, nil)
}

// recopyAfterRemoval asks the Bun server program to copy the subtree rooted at number into the Workstream above it.
func (e *Engine) recopyAfterRemoval(ctx context.Context, repository github.Repository, number int64) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/workstreams/recopy-after-removal", map[string]any{"repository": repository.FullName, "number": number}, nil)
}

// ApplyLevel acts on the live tasks of the Workstream number of the repository for level. The level is stored, so a
// failed read of GitHub must not hold the change or the poll.
func (e *Engine) ApplyLevel(ctx context.Context, repository string, number int64, level string) {
	if err := e.applyLevel(ctx, repository, number, level); err != nil {
		log.Printf("act on the live tasks of %s#%d after the level %s: %v", repository, number, level, err)
	}
}

// RemoveRecurringDirs removes the directories of the recurring tasks with ids.
func (e *Engine) RemoveRecurringDirs(ids []int64) {
	e.removeRecurringDirs(ids...)
}

// StopWorkstream stops the Lead and ends the live tasks of the Workstream number of the repository.
func (e *Engine) StopWorkstream(ctx context.Context, repositoryName string, number int64) error {
	repository, err := e.repository(repositoryName)
	if err != nil {
		return err
	}
	return e.stopWorkstream(ctx, repository, number)
}

// StoreCreatorClosed stores the close event of the Workstream number for its creator Lead, in the order of the chat, and
// gives it to the Lead.
func (e *Engine) StoreCreatorClosed(ctx context.Context, repository string, number, creator int64, title, reason string) error {
	e.chatOrder.Lock()
	defer e.chatOrder.Unlock()
	name, link := eventName(repository, repository, number, title, workstreamLink)
	text := fmt.Sprintf("%s close of Workstream %s that you created: %s.", time.Now().UTC().Format(timeFormat), name, reason)
	message, _, err := e.storeLeadEvent(ctx, e.queries, repository, creator, "", sql.NullInt64{}, "workstream_closed", text, now(), commentRef{}, []ChatLink{link})
	if err != nil {
		return err
	}
	if err := e.announceChatMessage(ctx, leadChat(repository, creator), eventAuthor, message); err != nil {
		return err
	}
	return e.sendEvents(ctx, repository, creator)
}
