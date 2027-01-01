package engine

import (
	"context"
	"net/http"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

// The changes of an issue on GitHub. They are the values of event of an issue event, of incoming_changes.change and of
// the change in the metadata of own_writes. editedChange has no issue event: it is the change of a body edit.
const (
	labeledChange   = "labeled"
	unlabeledChange = "unlabeled"
	closedChange    = "closed"
	reopenedChange  = "reopened"
	renamedChange   = "renamed"
	editedChange    = "edited"
	addedChange     = "added"
	removedChange   = "removed"
)

type parentMetadata struct {
	ParentRepository string `json:"parent_repository"`
	Parent           int64  `json:"parent"`
}

type blockerMetadata struct {
	BlockerRepository string `json:"blocker_repository"`
	Blocker           int64  `json:"blocker"`
}

// applyIncomingChanges applies each pending incoming change of the repository in the order of the rows, and marks it
// done. A change that fails stays pending, and holds the later changes until the next poll.
func (e *Engine) applyIncomingChanges(ctx context.Context, repository github.Repository) error {
	_, err := e.applyIncomingChangesOf(ctx, repository.FullName, repository)
	return err
}

func (e *Engine) applyIncomingChangesOf(ctx context.Context, target string, repository github.Repository) ([]issueRef, error) {
	changes, err := e.queries.ListPendingIncomingChanges(ctx, target)
	if err != nil {
		return nil, err
	}
	var entered []issueRef
	for _, change := range changes {
		added, err := e.applyIncomingChange(ctx, repository, change)
		if err != nil {
			return nil, err
		}
		if added {
			entered = append(entered, lowerRef(change.Repository, change.Number))
		}
		if err := e.queries.SetIncomingChangeDone(ctx, change.ID); err != nil {
			return nil, err
		}
	}
	return entered, nil
}

// applyIncomingChange calls the handler of the field of the incoming change.
func (e *Engine) applyIncomingChange(ctx context.Context, repository github.Repository, change store.IncomingChange) (bool, error) {
	if change.Field == stateLabelsField {
		return false, e.applyStateLabelsChange(ctx, repository, change)
	}
	if change.Field == parentField {
		return e.applyParentChange(ctx, repository, change)
	}
	if change.Field == blockersField {
		return false, e.applyBlockersChange(ctx, repository, change)
	}
	if change.Field == kindField {
		_, err := e.applyTreeIssueChange(ctx, repository, change)
		return false, err
	}
	if change.Field == triageField {
		return false, e.applyTriageChange(ctx, repository, change)
	}
	if change.Field == startField {
		return false, e.applyStartChange(ctx, repository, change)
	}
	if _, setting := settingLabels[change.Field]; setting {
		return false, e.applySettingChange(ctx, repository, change)
	}
	if change.Field != workstreamField {
		stored, err := e.queries.HasWorkstream(ctx, store.HasWorkstreamParams{Repository: change.Repository, Number: change.Number})
		if err != nil {
			return false, err
		}
		if !stored {
			inTree, err := e.applyTreeIssueChange(ctx, repository, change)
			if err != nil || inTree {
				return false, err
			}
			if change.Field == stateField && change.Change == reopenedChange {
				return false, e.applyReopenChange(ctx, repository, change)
			}
			return false, nil
		}
	}
	return false, e.applyWorkstreamChange(ctx, repository, change)
}

func (e *Engine) applyWorkstreamChange(ctx context.Context, repository github.Repository, change store.IncomingChange) error {
	return e.applyFieldChange(ctx, "/internal/incoming/apply-workstream", repository, change)
}

func (e *Engine) applySettingChange(ctx context.Context, repository github.Repository, change store.IncomingChange) error {
	return e.applyFieldChange(ctx, "/internal/incoming/apply-setting", repository, change)
}

func (e *Engine) applyReopenChange(ctx context.Context, repository github.Repository, change store.IncomingChange) error {
	return e.applyFieldChange(ctx, "/internal/incoming/apply-reopen", repository, change)
}

func (e *Engine) applyFieldChange(ctx context.Context, path string, repository github.Repository, change store.IncomingChange) error {
	request := map[string]any{
		"repository": repository.FullName,
		"change":     map[string]any{"repository": change.Repository, "number": change.Number, "field": change.Field, "change": change.Change, "actor": change.Actor, "metadata": change.Metadata},
		"trusted":    e.trustedUser(change.Actor),
	}
	return e.bunCall(ctx, http.MethodPost, path, request, nil)
}

// applyTreeIssueChange applies the change of a field of an issue in a Workstream tree, and tells if the issue is in a tree.
func (e *Engine) applyTreeIssueChange(ctx context.Context, repository github.Repository, change store.IncomingChange) (bool, error) {
	request := map[string]any{
		"repository": repository.FullName,
		"change":     map[string]any{"repository": change.Repository, "number": change.Number, "field": change.Field, "change": change.Change, "actor": change.Actor, "metadata": change.Metadata},
		"trusted":    e.trustedUser(change.Actor),
	}
	var answer struct {
		InTree bool `json:"inTree"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/incoming/apply-tree-issue", request, &answer); err != nil {
		return false, err
	}
	return answer.InTree, nil
}

func (e *Engine) changeRepository(name string, fallback github.Repository) github.Repository {
	if repo, ok := e.namedRepository(name, fallback); ok {
		return repo
	}
	return fallback
}

func (e *Engine) applyParentChange(ctx context.Context, repository github.Repository, change store.IncomingChange) (bool, error) {
	request := map[string]any{
		"repository": repository.FullName,
		"change":     map[string]any{"repository": change.Repository, "number": change.Number, "change": change.Change, "actor": change.Actor, "metadata": change.Metadata},
		"trusted":    e.trustedUser(change.Actor),
	}
	var answer struct {
		Added bool `json:"added"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/incoming/apply-parent", request, &answer); err != nil {
		return false, err
	}
	return answer.Added, nil
}

func (e *Engine) applyBlockersChange(ctx context.Context, repository github.Repository, change store.IncomingChange) error {
	request := map[string]any{
		"repository": repository.FullName,
		"change":     map[string]any{"repository": change.Repository, "number": change.Number, "change": change.Change, "metadata": change.Metadata},
		"trusted":    e.trustedUser(change.Actor),
	}
	return e.bunCall(ctx, http.MethodPost, "/internal/incoming/apply-blockers", request, nil)
}

func (e *Engine) detachIssueSubtreeTx(ctx context.Context, q *store.Queries, rootID int64) error {
	ids, err := e.subtreeIDs(ctx, rootID)
	if err != nil {
		return err
	}
	for _, id := range ids {
		if err := q.DetachIssue(ctx, id); err != nil {
			return err
		}
	}
	return nil
}
