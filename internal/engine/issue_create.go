package engine

import (
	"context"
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
