package engine

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"

	gh "github.com/google/go-github/v93/github"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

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

// copyRepairEndpoint is the endpoint in the sync_cursors table of the row that tells that an update of the copy of a
// repository failed. breakCopy writes the row, the Bun tree sync removes it after it copies the trees again, and
// forgetCopies removes it with the copy.
const copyRepairEndpoint = "copy_repair"

// syncCopy copies the trees of the open Workstreams of repository. On the first poll of repository, when
// sync_cursors has no issues row, it also adds a row in workstreams for each open Workstream issue on GitHub.
// When the database already holds tree issues for repository and breakCopy recorded no failed update, it reads and
// writes nothing, because the incoming changes keep the copy current. After a failed update, it refreshes only the
// author and GitHub metadata of the tree issues, and keeps the title, body, state, kind, parent, Workstream and
// blockers of each existing row unchanged.
func (e *Engine) syncCopy(ctx context.Context, repository github.Repository) error {
	_, err := e.queries.GetSyncCursor(ctx, store.GetSyncCursorParams{Repository: repository.FullName, Endpoint: issuesEndpoint})
	firstPoll := errors.Is(err, sql.ErrNoRows)
	if err != nil && !firstPoll {
		return err
	}
	if firstPoll {
		return e.syncTrees(ctx, repository.FullName, "first", false, false)
	}
	hasTree, err := e.queries.HasRepositoryTreeIssues(ctx, repository.FullName)
	if err != nil {
		return err
	}
	_, err = e.queries.GetSyncCursor(ctx, store.GetSyncCursorParams{Repository: repository.FullName, Endpoint: copyRepairEndpoint})
	broken := err == nil
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if hasTree && !broken {
		return nil
	}
	mode := "rebuild"
	if hasTree {
		mode = "refresh"
	}
	return e.syncTrees(ctx, repository.FullName, mode, hasTree, broken)
}

// issueRepository gives the repository of the issue, which is a sub-issue or a blocker of an issue of from, and tells
// if the App can read that repository.
func (e *Engine) issueRepository(issue *gh.Issue, from github.Repository) (github.Repository, bool) {
	return e.urlRepository(issue.GetRepositoryURL(), from)
}

// urlRepository gives the repository of repositoryURL, the API URL of a repository, and tells if the App can read it.
// It gives from for the URL of from.
func (e *Engine) urlRepository(repositoryURL string, from github.Repository) (github.Repository, bool) {
	return e.namedRepository(repositoryOfURL(repositoryURL), from)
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
