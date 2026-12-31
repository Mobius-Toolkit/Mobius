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

// SaveMemory writes text to the memory file of the repository with the name file and adds a version with author and
// reason.
func (e *Engine) SaveMemory(ctx context.Context, repository, file, author, reason, text string) error {
	return e.bunCall(ctx, http.MethodPost, "/internal/memory/save", map[string]any{
		"repository": repository,
		"file":       file,
		"author":     author,
		"reason":     reason,
		"text":       text,
	}, nil)
}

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

// memorySizesSection gives the bytes, the byte limit and the free bytes of each memory file of repository as a prompt
// section.
func (e *Engine) memorySizesSection(ctx context.Context, repository string) (string, error) {
	var answer struct {
		Section string `json:"section"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/memory/sizes", map[string]any{"repository": repository}, &answer); err != nil {
		return "", err
	}
	return answer.Section, nil
}

// newestMemoryVersionID gives the newest id of a version of any memory file of the repository, and 0 when it has no
// version.
func (e *Engine) newestMemoryVersionID(ctx context.Context, repository string) (int64, error) {
	var answer struct {
		ID int64 `json:"id"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/memory/newest", map[string]any{"repository": repository}, &answer); err != nil {
		return 0, err
	}
	return answer.ID, nil
}

// memoryPaths gives the path of each memory file that exists, for each repository of organization.
func (e *Engine) memoryPaths(ctx context.Context, organization string) ([]string, error) {
	var names []string
	for _, repository := range e.github.Repositories() {
		if repository.Owner() == organization {
			names = append(names, repository.FullName)
		}
	}
	slices.Sort(names)
	if len(names) == 0 {
		return nil, nil
	}
	var answer struct {
		Paths []string `json:"paths"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/memory/paths", map[string]any{"repositories": names}, &answer); err != nil {
		return nil, err
	}
	return answer.Paths, nil
}
