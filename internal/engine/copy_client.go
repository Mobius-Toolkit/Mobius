package engine

import (
	"context"
	"encoding/json"
	"log"
	"net/http"
	"slices"
	"strings"

	gh "github.com/google/go-github/v93/github"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

// isCopied tells if the copy of the repository is complete. A failed read gives false, so the next poll copies the
// repository again.
func (e *Engine) isCopied(ctx context.Context, repository string) bool {
	var answer struct {
		Copied bool `json:"copied"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/copy/is-copied", map[string]any{"repository": repository}, &answer); err != nil {
		log.Printf("read the copy mark of %s: %v", repository, err)
		return false
	}
	return answer.Copied
}

// breakCopy tells that the copy of repository needs a repair after a failed update. The next poll calls syncCopy, also
// after a restart.
func (e *Engine) breakCopy(ctx context.Context, repository string) {
	if err := e.bunCall(ctx, http.MethodPost, "/internal/copy/break", map[string]any{"repository": repository}, nil); err != nil {
		log.Printf("record the failed update of the copy of %s: %v", repository, err)
	}
}

// forgetCopies removes the copy and the issues cursor of each repository that is not in repositories.
func (e *Engine) forgetCopies(ctx context.Context, repositories []github.Repository) error {
	names := make([]string, len(repositories))
	for i, repository := range repositories {
		names[i] = repository.FullName
	}
	return e.bunCall(ctx, http.MethodPost, "/internal/copy/forget", map[string]any{"repositories": names}, nil)
}

// updateCopiedIssue applies the change of the author or labels of one issue of repository to its row in issues, and
// tells if the copy changed.
func (e *Engine) updateCopiedIssue(ctx context.Context, issue *gh.Issue, repository string, changes copyCounts) (bool, error) {
	labels := labelNames(issue)
	slices.Sort(labels)
	request := map[string]any{
		"repository":   repository,
		"number":       issue.GetNumber(),
		"author":       issue.GetUser().GetLogin(),
		"labels":       labels,
		"labelChanges": changes.labels,
	}
	var answer struct {
		Changed bool `json:"changed"`
	}
	err := e.bunCall(ctx, http.MethodPost, "/internal/copy/update-issue", request, &answer)
	return answer.Changed, err
}

// copiedWorkstreamOf gives the Workstream of the issue number of repositoryURL in the copy of repository.
func (e *Engine) copiedWorkstreamOf(ctx context.Context, repository string, number int64, repositoryURL string) (int64, bool, error) {
	request := map[string]any{"repository": repository, "number": number, "repositoryUrl": repositoryURL}
	var answer struct {
		Workstream int64 `json:"workstream"`
		Known      bool  `json:"known"`
	}
	err := e.bunCall(ctx, http.MethodPost, "/internal/copy/workstream-of", request, &answer)
	return answer.Workstream, answer.Known, err
}

// The local copy holds the open Workstreams of each managed repository with their trees. The Workstream list reads
// only the copy. Mobius never writes to GitHub from the copy.

// copiedBucket is a bucket of a Workstream on GitHub. The key github of workstreams.metadata holds the buckets. A
// pending bucket is not complete: its issue is open when it has to be closed, or it is no sub-issue of the Workstream
// yet. Marker is the marker in the body of the issue of a bucket that fillBuckets made, and Number is empty until
// fillBuckets knows the issue.
type copiedBucket struct {
	Number  int64  `json:"number,omitempty"`
	State   string `json:"state"`
	Title   string `json:"title"`
	Pending bool   `json:"pending,omitempty"`
	Marker  string `json:"marker,omitempty"`
}

// issueGitHub is the key github of issues.metadata.
type issueGitHub struct {
	ID     int64    `json:"id"`
	Labels []string `json:"labels"`
	// Bucket is the number of the bucket that holds the issue, or 0.
	Bucket int64 `json:"bucket,omitempty"`
}

func githubMetadata(issue *gh.Issue, bucket int64) (string, error) {
	labels := labelNames(issue)
	slices.Sort(labels)
	text, err := json.Marshal(issueGitHub{ID: issue.GetID(), Labels: labels, Bucket: bucket})
	return string(text), err
}

// parseMetadata gives the key github of the metadata of an issue row.
func parseMetadata(metadata string) (issueGitHub, error) {
	var parsed struct {
		GitHub issueGitHub `json:"github"`
	}
	err := json.Unmarshal([]byte(metadata), &parsed)
	return parsed.GitHub, err
}

const projectKind = "project"

func issueKind(labels []string) string {
	if slices.Contains(labels, projectLabel) {
		return projectKind
	}
	return "task"
}

// issueRepository gives the repository of the issue, which is a sub-issue or a blocker of an issue of from, and tells
// if the App can read that repository.
func (e *Engine) issueRepository(issue *gh.Issue, from github.Repository) (github.Repository, bool) {
	return e.namedRepository(repositoryOfURL(issue.GetRepositoryURL()), from)
}

// namedRepository gives the repository name, and tells if the App can read it. It gives from for the name of from.
func (e *Engine) namedRepository(name string, from github.Repository) (github.Repository, bool) {
	if strings.EqualFold(name, from.FullName) {
		return from, true
	}
	return e.github.Repository(name)
}

// lowerRef gives the key of the issue number of repository in a map. GitHub does not tell the case of a name.
func lowerRef(repository string, number int64) issueRef {
	return issueRef{strings.ToLower(repository), number}
}

// repositoryOfURL gives the full name of the repository of repositoryURL, the API URL of a repository.
func repositoryOfURL(repositoryURL string) string {
	_, name, _ := strings.Cut(repositoryURL, "/repos/")
	return name
}

// changeCopiedLabels asks the Bun server program to add and remove labels on the copied row of the issue number of
// repositoryName, and to count the change.
func (e *Engine) changeCopiedLabels(ctx context.Context, repositoryName string, number int64, add, remove []string) error {
	request := map[string]any{"repository": repositoryName, "number": number, "add": append([]string{}, add...), "remove": append([]string{}, remove...)}
	return e.bunCall(ctx, http.MethodPost, "/internal/copy/change-labels", request, nil)
}

type issueRef struct {
	repository string
	number     int64
}

type copyCounts struct {
	labels int
}

func (e *Engine) labelChangeCount(ctx context.Context, repository string) (copyCounts, error) {
	count, err := e.queries.GetRepositoryLabelChanges(ctx, strings.ToLower(repository))
	return copyCounts{labels: int(count)}, err
}

// blockerRepository gives the full name of the repository of the issue. It gives repository for an issue of repository.
func blockerRepository(issue *gh.Issue, repository string) string {
	if !inOtherRepository(issue, repository) {
		return repository
	}
	return repositoryOfURL(issue.GetRepositoryURL())
}

func labelNames(issue *gh.Issue) []string {
	names := []string{}
	for _, label := range issue.Labels {
		names = append(names, label.GetName())
	}
	return names
}

// treeRow is a row of a copied tree with the labels of its metadata.
type treeRow struct {
	store.ListCopiedTreeRow
	labels []string
}

// orderTree gives the rows of a copied tree depth first, with the siblings in the order of number. rows must be in the
// order of number.
func orderTree(rows []store.ListCopiedTreeRow) ([]treeRow, error) {
	children := map[int64][]store.ListCopiedTreeRow{}
	for _, row := range rows {
		children[row.Parent.Int64] = append(children[row.Parent.Int64], row)
	}
	ordered := make([]treeRow, 0, len(rows))
	var walk func(parent int64) error
	walk = func(parent int64) error {
		for _, row := range children[parent] {
			stored, err := parseMetadata(row.Metadata)
			if err != nil {
				return err
			}
			ordered = append(ordered, treeRow{row, stored.Labels})
			if err := walk(row.ID); err != nil {
				return err
			}
		}
		return nil
	}
	return ordered, walk(0)
}
