package engine

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"slices"

	gh "github.com/google/go-github/v93/github"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/runner"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

type issueMetadata struct {
	GitHub issueGitHub `json:"github"`
}

type parentToAdd struct {
	id    int64
	at    issueAt
	issue *gh.Issue
}

func parseIssueMetadata(metadata string) (issueMetadata, error) {
	var parsed issueMetadata
	err := json.Unmarshal([]byte(metadata), &parsed)
	return parsed, err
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

// addIssueToCreate asks the Bun server program for the create handler of a tree issue. It gives the id of the row of
// issues with no number and the id of its create change. A non-nil record is the handler of a record of Mobius.
func (e *Engine) addIssueToCreate(ctx context.Context, repository github.Repository, workstream issueRef, title, body, mark string, parent *parentToAdd, blockers []resolvedBlocker, labels []string, setting *implementerSettingInput, curator, start bool, record *recordRef) (int64, int64, error) {
	request := struct {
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
	}{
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
	if answer.Number != 0 && row.Triage {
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

// sendIssueParent links row as a sub-issue of its parent issue, or of the Workstream issue when row has no parent row.
// It waits for the next poll if the parent row has no number yet.
func (e *Engine) sendIssueParent(ctx context.Context, repository github.Repository, change store.OutgoingChange, row store.GetIssueByIDRow) (bool, error) {
	var parentRepo github.Repository
	var parentNumber int64
	if row.Parent.Valid {
		parentRow, err := e.queries.GetIssueByID(ctx, row.Parent.Int64)
		if errors.Is(err, sql.ErrNoRows) {
			log.Printf("write the parent of %s#%d: the parent row is gone", change.Repository, row.Number.Int64)
			return false, e.refuse(ctx, change)
		}
		if err != nil {
			return false, err
		}
		if !parentRow.Number.Valid {
			return true, nil
		}
		var ok bool
		if parentRepo, ok = e.namedRepository(parentRow.Repository, repository); !ok {
			return false, e.refuse(ctx, change)
		}
		parentNumber = parentRow.Number.Int64
	} else {
		var ok bool
		if parentRepo, ok = e.namedRepository(row.WorkstreamRepository.String, repository); !ok {
			return false, e.refuse(ctx, change)
		}
		parentNumber = row.WorkstreamNumber.Int64
	}
	meta, err := parseIssueMetadata(row.Metadata)
	if err != nil {
		return false, err
	}
	if meta.GitHub.ID == 0 {
		found, err := repository.Issue(ctx, row.Number.Int64)
		if err != nil {
			return e.failed(ctx, repository, change, err)
		}
		if found == nil {
			return false, e.refuse(ctx, change)
		}
		meta.GitHub.ID = found.GetID()
	}
	ownWrite, err := addParentOwnWrite(ctx, e.queries, change.Repository, row.Number.Int64, parentRepo.FullName, parentNumber, addedChange)
	if err != nil {
		return false, err
	}
	if _, _, err := parentRepo.Client.SubIssue.Add(ctx, parentRepo.Owner(), parentRepo.Name(), parentNumber, gh.SubIssueRequest{SubIssueID: meta.GitHub.ID, ReplaceParent: new(true)}); err != nil {
		if delErr := e.queries.DeleteOwnWrite(ctx, ownWrite); delErr != nil {
			return false, delErr
		}
		if !row.Parent.Valid && refusedByGitHub(err) {
			return e.sendIssueToBucket(ctx, repository, change, row, parentRepo, parentNumber, meta.GitHub.ID, err)
		}
		return e.failed(ctx, repository, change, err)
	}
	return false, e.markSent(ctx, change)
}

// sendIssueToBucket links row as a sub-issue of an open bucket of the Workstream, after GitHub refused the link to the
// Workstream issue, and stores the bucket in the row. The row keeps the Workstream as its parent. When no open bucket
// takes the issue and the Workstream issue is full, the change waits for the buckets that fillBuckets makes. Else the
// refusal of GitHub is the result.
func (e *Engine) sendIssueToBucket(ctx context.Context, repository github.Repository, change store.OutgoingChange, row store.GetIssueByIDRow, workstream github.Repository, number, githubID int64, refusal error) (bool, error) {
	buckets, err := e.queries.ListOpenBuckets(ctx, store.ListOpenBucketsParams{Repository: workstream.FullName, Workstream: number})
	if err != nil {
		return false, err
	}
	for _, bucket := range buckets {
		own, err := addOwnWrite(ctx, e.queries, change.Repository, row.Number.Int64, bucketField, "", addedChange)
		if err != nil {
			return false, err
		}
		_, _, err = workstream.Client.SubIssue.Add(ctx, workstream.Owner(), workstream.Name(), bucket, gh.SubIssueRequest{SubIssueID: githubID, ReplaceParent: new(true)})
		if err != nil {
			if delErr := e.queries.DeleteOwnWrite(ctx, own); delErr != nil {
				return false, delErr
			}
			if !refusedByGitHub(err) {
				return e.failed(ctx, repository, change, err)
			}
			log.Printf("write the parent of %s#%d below %s#%d: %v", change.Repository, row.Number.Int64, workstream.FullName, bucket, err)
			continue
		}
		if err := e.queries.SetIssueBucket(ctx, store.SetIssueBucketParams{Bucket: bucket, ID: row.ID}); err != nil {
			return false, err
		}
		return false, e.markSent(ctx, change)
	}
	direct, err := workstream.SubIssues(ctx, number)
	if err != nil {
		return e.failed(ctx, repository, change, err)
	}
	if len(direct) >= bucketCapacity {
		return true, nil
	}
	return e.failed(ctx, repository, change, refusal)
}
