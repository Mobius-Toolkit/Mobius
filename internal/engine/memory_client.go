package engine

import (
	"context"
	"net/http"
	"slices"
)

// MemoryFileShared is the name of the memory file that each role gets.
const MemoryFileShared = "shared"

// memoryRoleFiles are the names of the role memory files, in the order of the prompt section of the Curator.
var memoryRoleFiles = []string{"lead", "implementer", "reviewer", "judge", "researcher", "diagnoser", "curator"}

// memoryFileNames are the names of each memory file of a repository.
var memoryFileNames = slices.Concat([]string{MemoryFileShared}, memoryRoleFiles)

func (e *Engine) curatorEditMemory(ctx context.Context, repository, file, oldText, newText, reason string) (string, error) {
	var answer struct {
		Text    string `json:"text"`
		Refused string `json:"refused"`
	}
	err := e.bunCall(ctx, http.MethodPost, "/internal/memory/edit", map[string]any{
		"repository": repository,
		"file":       file,
		"old":        oldText,
		"new":        newText,
		"reason":     reason,
	}, &answer)
	if err != nil {
		return "", err
	}
	if answer.Refused != "" {
		return "", refuse("%s", answer.Refused)
	}
	return answer.Text, nil
}
