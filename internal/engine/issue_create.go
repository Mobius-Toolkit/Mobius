package engine

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"slices"

	gh "github.com/google/go-github/v93/github"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/runner"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

type parentToAdd struct {
	id    int64
	at    issueAt
	issue *gh.Issue
}

// recordRef names the row of a record of Mobius: the kind is ci_break, ci_failure, check_timeout or init_failure.
type recordRef struct {
	Kind string `json:"kind"`
	ID   int64  `json:"id"`
}

type copiedIssueRequest struct {
	Repository string   `json:"repository"`
	Number     int64    `json:"number"`
	Title      string   `json:"title"`
	Body       string   `json:"body"`
	State      string   `json:"state"`
	Author     string   `json:"author"`
	GitHubID   int64    `json:"githubId"`
	Labels     []string `json:"labels"`
}

type issueToLinkRequest struct {
	ID    int64               `json:"id"`
	Issue *copiedIssueRequest `json:"issue,omitempty"`
}

func copiedIssueOf(at issueAt, issue *gh.Issue, body string) *copiedIssueRequest {
	labels := labelNames(issue)
	slices.Sort(labels)
	return &copiedIssueRequest{
		Repository: at.repository.FullName,
		Number:     at.number,
		Title:      issue.GetTitle(),
		Body:       body,
		State:      issue.GetState(),
		Author:     issue.GetUser().GetLogin(),
		GitHubID:   issue.GetID(),
		Labels:     labels,
	}
}

type addToCreateRequest struct {
	Repository           string                   `json:"repository"`
	Author               string                   `json:"author"`
	WorkstreamRepository string                   `json:"workstreamRepository"`
	Workstream           int64                    `json:"workstream"`
	Title                string                   `json:"title"`
	Body                 string                   `json:"body"`
	Mark                 string                   `json:"mark"`
	Parent               *issueToLinkRequest      `json:"parent,omitempty"`
	Blockers             []issueToLinkRequest     `json:"blockers"`
	Labels               []string                 `json:"labels"`
	Setting              *implementerSettingInput `json:"setting,omitempty"`
	Curator              bool                     `json:"curator"`
	Start                bool                     `json:"start"`
	Record               *recordRef               `json:"record,omitempty"`
}

// addToCreateOf gives the request of the create handler of a tree issue. A non-nil record is the handler of a record of
// Mobius.
func (e *Engine) addToCreateOf(repository github.Repository, workstream issueRef, title, body, mark string, parent *parentToAdd, blockers []resolvedBlocker, labels []string, setting *implementerSettingInput, curator, start bool, record *recordRef) addToCreateRequest {
	request := addToCreateRequest{
		Repository:           repository.FullName,
		Author:               appLogin(repository.AppSlug),
		WorkstreamRepository: workstream.repository,
		Workstream:           workstream.number,
		Title:                title,
		Body:                 e.WithoutChatLink(workstream.repository, workstream.number, body),
		Mark:                 mark,
		Blockers:             make([]issueToLinkRequest, 0, len(blockers)),
		Labels:               append(make([]string, 0, len(labels)), labels...),
		Setting:              setting,
		Curator:              curator,
		Start:                start,
		Record:               record,
	}
	if parent != nil {
		request.Parent = &issueToLinkRequest{ID: parent.id}
		if parent.id == 0 && parent.issue != nil {
			request.Parent.Issue = copiedIssueOf(parent.at, parent.issue, e.WithoutChatLink(workstream.repository, workstream.number, parent.issue.GetBody()))
		}
	}
	for _, blocker := range blockers {
		link := issueToLinkRequest{ID: blocker.id}
		if blocker.id == 0 {
			link.Issue = copiedIssueOf(blocker.at, blocker.issue, blocker.issue.GetBody())
		}
		request.Blockers = append(request.Blockers, link)
	}
	return request
}

// addIssueToCreate asks the Bun server program for the create handler of a tree issue. It gives the id of the row of
// issues with no number and the id of its create change. A non-nil record is the handler of a record of Mobius.
func (e *Engine) addIssueToCreate(ctx context.Context, repository github.Repository, workstream issueRef, title, body, mark string, parent *parentToAdd, blockers []resolvedBlocker, labels []string, setting *implementerSettingInput, curator, start bool, record *recordRef) (int64, int64, error) {
	request := e.addToCreateOf(repository, workstream, title, body, mark, parent, blockers, labels, setting, curator, start, record)
	var answer struct {
		IssueID  int64 `json:"issueId"`
		CreateID int64 `json:"createId"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/issues/add-to-create", request, &answer); err != nil {
		return 0, 0, err
	}
	return answer.IssueID, answer.CreateID, nil
}

// sendIssueCreateNow sends the outgoing create change of issueID while holding the mutex of its item. When the row
// keeps no number and still exists, it sets awaits_number in the same lock so a later poll sends one issue_created
// event when it fills the number.
func (e *Engine) sendIssueCreateNow(ctx context.Context, repository github.Repository, issueID, createID int64) error {
	item := changeItem{kind: "issue", id: issueID}
	mu := e.outgoingItem(repository.FullName, item)
	mu.Lock()
	defer mu.Unlock()
	change, err := e.queries.GetOutgoingChange(ctx, createID)
	if err != nil {
		return err
	}
	if change.Status == "pending" {
		pending, err := e.pendingItemChanges(ctx, repository.FullName, item)
		if err != nil {
			return err
		}
		if len(pending) > 0 && pending[0].ID == change.ID {
			if _, err := e.send(ctx, repository, change); err != nil {
				return err
			}
		}
	}
	row, err := e.queries.GetIssueByID(ctx, issueID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if row.Number.Valid {
		return nil
	}
	_, err = e.queries.SetIssueAwaitsNumber(ctx, issueID)
	return err
}

// sendIssueCreate asks the Bun server program to create the issue of row on GitHub if it has no number, and to write its
// number, its GitHub id, its record, its kept Implementer setting and its issue_created event. It then adds the label
// mobius:triage to the copied row of a new triage issue, and sends the remaining changes of the issue.
func (e *Engine) sendIssueCreate(ctx context.Context, repository github.Repository, change store.OutgoingChange, row store.GetIssueByIDRow) (bool, error) {
	body := e.withChatLink(github.Repository{FullName: row.WorkstreamRepository.String}, row.WorkstreamNumber.Int64, row.Body)
	if change.Text.String != "" {
		body = runner.WithMark(body, change.Text.String)
	}
	var answer struct {
		Status string `json:"status"`
		Number int64  `json:"number"`
		Record bool   `json:"record"`
	}
	request := map[string]any{"repository": repository.FullName, "issue": row.ID, "change": change.ID, "body": body}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/issues/send-create", request, &answer); err != nil {
		return false, err
	}
	if answer.Status != "sent" {
		return answer.Status == "waiting", nil
	}
	if row.Triage {
		if err := e.changeCopiedLabels(ctx, change.Repository, answer.Number, []string{triageLabel}, nil); err != nil {
			return false, err
		}
	}
	if answer.Record {
		e.publish(Change{CIStops: true})
	}
	return e.sendNewIssue(ctx, repository, row.ID)
}

// sendNewIssue sends the remaining pending outgoing changes of issueID under the already held item mutex.
func (e *Engine) sendNewIssue(ctx context.Context, repository github.Repository, issueID int64) (bool, error) {
	pending, err := e.pendingItemChanges(ctx, repository.FullName, changeItem{kind: "issue", id: issueID})
	if err != nil {
		return false, err
	}
	for _, change := range pending {
		if waiting, err := e.send(ctx, repository, change); err != nil || waiting {
			return waiting, err
		}
	}
	return false, nil
}

// sendIssueParent asks the Bun server program to link row as a sub-issue of its parent issue, or of the Workstream
// issue, and to mark the change sent or refused. It tells if the change waits for the next poll.
func (e *Engine) sendIssueParent(ctx context.Context, repository github.Repository, change store.OutgoingChange, row store.GetIssueByIDRow) (bool, error) {
	var answer struct {
		Waiting bool `json:"waiting"`
	}
	request := map[string]any{"repository": repository.FullName, "issue": row.ID, "change": change.ID}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/issues/send-parent", request, &answer); err != nil {
		return false, err
	}
	return answer.Waiting, nil
}
