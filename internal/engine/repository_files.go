package engine

import (
	"context"
	"fmt"
	"net/http"
	"runtime"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
)

// leadFetchTimeout bounds the fetch of a Lead session before it uses the last fetch.
var leadFetchTimeout = time.Minute

// serverSection gives the operating system of the server as a prompt section.
func serverSection() string {
	text := fmt.Sprintf("The server runs %s.", runtime.GOOS)
	if runtime.GOOS == "darwin" {
		text = "The server runs macOS. The shell tools are the BSD tools.\n" +
			"The option -i of sed needs an argument for the suffix of the backup file. For no backup, use an empty suffix: sed -i '' 's|old|new|' file\n" +
			"The commands a, i and c of the BSD sed need a backslash and a new line before the text."
	}
	text += "\nPut each pattern for a command in quotes, for example --include='*.go'. The shell can be zsh, and zsh does not run a command with an unquoted pattern that matches no file."
	return fmt.Sprintf("# Server\n\n%s\n\n", text)
}

type sectionsRequest struct {
	Repository         string `json:"repository"`
	Role               string `json:"role"`
	DefaultBranch      string `json:"defaultBranch"`
	CloneURL           string `json:"cloneUrl"`
	Token              string `json:"token"`
	FetchError         string `json:"fetchError,omitempty"`
	FetchTimeoutMillis int64  `json:"fetchTimeoutMillis"`
}

type fetchRequest struct {
	Repository string `json:"repository"`
	CloneURL   string `json:"cloneUrl"`
	Token      string `json:"token"`
}

type sectionsAnswer struct {
	Text    string `json:"text"`
	Fetched bool   `json:"fetched"`
}

// repositorySections gives the prompt sections of the Bun server program for role: the server section, the facts file,
// the instruction file of role and the memory files. Fetched is false when the fetch of a Lead failed and the sections
// come from the last fetch.
func (e *Engine) repositorySections(ctx context.Context, repository github.Repository, role string) (string, bool, error) {
	request := sectionsRequest{
		Repository:    repository.FullName,
		Role:          role,
		DefaultBranch: repository.DefaultBranch,
		CloneURL:      repository.CloneURL,
	}
	if role == "lead" {
		request.FetchTimeoutMillis = leadFetchTimeout.Milliseconds()
	}
	token, err := repository.Token(ctx)
	if err != nil {
		if role != "lead" || ctx.Err() != nil {
			return "", false, err
		}
		request.FetchError = err.Error()
	} else {
		request.Token = token
	}
	var answer sectionsAnswer
	if err := e.bunCall(ctx, http.MethodPost, "/internal/repository-sections", request, &answer); err != nil {
		return "", false, err
	}
	return answer.Text, answer.Fetched, nil
}

// fetchRepository fetches the bare clone of repository in the Bun server program.
func (e *Engine) fetchRepository(ctx context.Context, repository github.Repository) error {
	token, err := repository.Token(ctx)
	if err != nil {
		return err
	}
	request := fetchRequest{
		Repository: repository.FullName,
		CloneURL:   repository.CloneURL,
		Token:      token,
	}
	return e.bunCall(ctx, http.MethodPost, "/internal/fetch", request, nil)
}
