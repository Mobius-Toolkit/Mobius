package testkit

import (
	"bytes"
	"cmp"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

type issueKey struct {
	repository string
	number     int64
}

type issue struct {
	id     int64
	title  string
	body   string
	author string
	state  string
	// stateReason is the reason of the last close, or "".
	stateReason string
	// closedAt is the time of the last close, or 0 for an open issue.
	closedAt    int64
	pullRequest bool
	merged      bool
	labels      []string
	updatedAt   int64
	// A sub-issue can live in another repository than its parent.
	subIssues []issueKey
	// A blocker can live in another repository than the issue.
	blockedBy        []issueKey
	events           []eventJSON
	bodyEdits        []bodyEdit
	comments         []commentJSON
	reviews          []reviewJSON
	reviewComments   []reviewCommentJSON
	submittedReviews []SubmittedReview
}

type loginJSON struct {
	Login string `json:"login"`
}

type nameJSON struct {
	Name string `json:"name"`
}

// bodyEdit is an edit of the body of an issue. diff is the full body after the edit.
type bodyEdit struct {
	id       string
	editedAt int64
	editor   string
	diff     string
}

type renameJSON struct {
	From string `json:"from"`
	To   string `json:"to"`
}

type eventRepoJSON struct {
	FullName string `json:"full_name"`
}

type eventIssueJSON struct {
	ID            int64         `json:"id"`
	Number        int64         `json:"number"`
	Repository    eventRepoJSON `json:"repository"`
	RepositoryURL string        `json:"repository_url"`
}

type eventJSON struct {
	ID          int64           `json:"id"`
	Event       string          `json:"event"`
	Actor       loginJSON       `json:"actor"`
	Label       nameJSON        `json:"label"`
	Rename      *renameJSON     `json:"rename,omitempty"`
	ParentIssue *eventIssueJSON `json:"parent_issue,omitempty"`
	SubIssue    *eventIssueJSON `json:"sub_issue,omitempty"`
	BlockedBy   *eventIssueJSON `json:"blocked_by,omitempty"`
	CreatedAt   string          `json:"created_at"`
}

type commentJSON struct {
	ID        int64     `json:"id"`
	IssueURL  string    `json:"issue_url"`
	HTMLURL   string    `json:"html_url"`
	User      loginJSON `json:"user"`
	Body      string    `json:"body"`
	CreatedAt string    `json:"created_at"`
	UpdatedAt string    `json:"updated_at"`
	// PerformedViaGitHubApp is the App of a comment that a user wrote through that App, for example the Lead as the Owner.
	PerformedViaGitHubApp *slugJSON `json:"performed_via_github_app,omitempty"`
}

type slugJSON struct {
	Slug string `json:"slug"`
}

// hold makes a request wait until release.
type hold struct {
	// reached closes when the request arrives.
	reached chan struct{}
	// release makes the request go on when it closes.
	release chan struct{}
}

// newHold makes a hold whose release is idempotent and runs at test cleanup, so a failed test ends with no open
// handler in httptest.Server.Close.
func (g *FakeGitHub) newHold() (*hold, func()) {
	h := &hold{reached: make(chan struct{}), release: make(chan struct{})}
	release := sync.OnceFunc(func() { close(h.release) })
	g.t.Cleanup(release)
	return h, release
}

// wait closes reached and waits until release closes.
func (h *hold) wait() {
	close(h.reached)
	<-h.release
}

type issueJSON struct {
	ID            int64      `json:"id"`
	Number        int64      `json:"number"`
	Title         string     `json:"title"`
	Body          string     `json:"body"`
	User          loginJSON  `json:"user"`
	HTMLURL       string     `json:"html_url"`
	RepositoryURL string     `json:"repository_url"`
	State         string     `json:"state"`
	StateReason   string     `json:"state_reason,omitempty"`
	ClosedAt      string     `json:"closed_at,omitempty"`
	CreatedAt     string     `json:"created_at"`
	UpdatedAt     string     `json:"updated_at"`
	Labels        []nameJSON `json:"labels"`
	PullRequest   *urlJSON   `json:"pull_request,omitempty"`
	// GitHub gives no dependency summary for a pull request.
	IssueDependenciesSummary *dependenciesJSON `json:"issue_dependencies_summary,omitempty"`
	SubIssuesSummary         *subIssuesJSON    `json:"sub_issues_summary,omitempty"`
	// BodyHTML is the rendered body. Only the route of one issue gives it, for the media type html+json or full+json.
	BodyHTML string `json:"body_html,omitempty"`
}

type subIssuesJSON struct {
	Total int `json:"total"`
}

type urlJSON struct {
	URL string `json:"url"`
}

type dependenciesJSON struct {
	// BlockedBy counts the open blockers only.
	BlockedBy      int `json:"blocked_by"`
	TotalBlockedBy int `json:"total_blocked_by"`
}

// Comment is a comment of an issue or a pull request.
type Comment struct {
	Author string
	Body   string
}

// AddIssue adds the open issue number with title and the author "owner". The issue is a year old, so it is no new
// issue for the Triager.
func (g *FakeGitHub) AddIssue(repository string, number int64, title string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.insertOldIssue(issueKey{repository, number}, title)
}

// CreateIssue adds the open issue number with title, body and author, created now.
func (g *FakeGitHub) CreateIssue(repository string, number int64, title, body, author string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.insertIssue(issueKey{repository, number}, title, body, author)
}

// CreateLabeledIssue adds the open issue number with title, body, author and label, created now. A poll sees the
// issue with its label.
func (g *FakeGitHub) CreateLabeledIssue(repository string, number int64, title, body, author, label string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	key := issueKey{repository, number}
	g.insertIssue(key, title, body, author)
	g.label(key, label, author)
}

// HasIssue tells if the repository has the issue or the pull request number.
func (g *FakeGitHub) HasIssue(repository string, number int64) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	_, ok := g.issues[issueKey{repository, number}]
	return ok
}

// AddPullRequest adds the open pull request number with title and the author "owner".
func (g *FakeGitHub) AddPullRequest(repository string, number int64, title string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	key := issueKey{repository, number}
	g.insertIssue(key, title, "", "owner")
	g.issues[key].pullRequest = true
}

func (g *FakeGitHub) eventIssue(key issueKey) *eventIssueJSON {
	var id int64
	if found, ok := g.issues[key]; ok {
		id = found.id
	}
	return &eventIssueJSON{
		ID:            id,
		Number:        key.number,
		Repository:    eventRepoJSON{FullName: key.repository},
		RepositoryURL: "https://api.github.com/repos/" + key.repository,
	}
}

func (g *FakeGitHub) linkSubIssue(parent, child issueKey, actor string) {
	at := timestamp(g.clock)
	for other, found := range g.issues {
		if other == parent || !slices.Contains(found.subIssues, child) {
			continue
		}
		found.subIssues = slices.DeleteFunc(found.subIssues, func(sub issueKey) bool { return sub == child })
		found.events = append(found.events, eventJSON{ID: g.newEventID(), Event: "sub_issue_removed", Actor: loginJSON{actor}, SubIssue: g.eventIssue(child), CreatedAt: at})
		if childIssue, ok := g.issues[child]; ok {
			childIssue.events = append(childIssue.events, eventJSON{ID: g.newEventID(), Event: "parent_issue_removed", Actor: loginJSON{actor}, ParentIssue: g.eventIssue(other), CreatedAt: at})
		}
	}
	parentIssue := g.issues[parent]
	if !slices.Contains(parentIssue.subIssues, child) {
		parentIssue.subIssues = append(parentIssue.subIssues, child)
	}
	parentIssue.events = append(parentIssue.events, eventJSON{ID: g.newEventID(), Event: "sub_issue_added", Actor: loginJSON{actor}, SubIssue: g.eventIssue(child), CreatedAt: at})
	if childIssue, ok := g.issues[child]; ok {
		childIssue.events = append(childIssue.events, eventJSON{ID: g.newEventID(), Event: "parent_issue_added", Actor: loginJSON{actor}, ParentIssue: g.eventIssue(parent), CreatedAt: at})
	}
}

func (g *FakeGitHub) unlinkSubIssue(parent, child issueKey, actor string) {
	at := timestamp(g.clock)
	found := g.issues[parent]
	if !slices.Contains(found.subIssues, child) {
		return
	}
	found.subIssues = slices.DeleteFunc(found.subIssues, func(sub issueKey) bool { return sub == child })
	found.events = append(found.events, eventJSON{ID: g.newEventID(), Event: "sub_issue_removed", Actor: loginJSON{actor}, SubIssue: g.eventIssue(child), CreatedAt: at})
	if childIssue, ok := g.issues[child]; ok {
		childIssue.events = append(childIssue.events, eventJSON{ID: g.newEventID(), Event: "parent_issue_removed", Actor: loginJSON{actor}, ParentIssue: g.eventIssue(parent), CreatedAt: at})
	}
}

// AddSubIssue makes child a sub-issue of parent as the owner. Both issues are in repository. The change of the link
// changes the update time of no issue.
func (g *FakeGitHub) AddSubIssue(repository string, parent, child int64) {
	g.AddForeignSubIssueBy(repository, parent, repository, child, "owner")
}

// AddSubIssueBy makes child a sub-issue of parent as actor.
func (g *FakeGitHub) AddSubIssueBy(repository string, parent, child int64, actor string) {
	g.AddForeignSubIssueBy(repository, parent, repository, child, actor)
}

// AddForeignSubIssue makes the issue child of childRepository a sub-issue of parent in repository as the owner.
func (g *FakeGitHub) AddForeignSubIssue(repository string, parent int64, childRepository string, child int64) {
	g.AddForeignSubIssueBy(repository, parent, childRepository, child, "owner")
}

// AddForeignSubIssueBy makes the issue child of childRepository a sub-issue of parent in repository as actor.
func (g *FakeGitHub) AddForeignSubIssueBy(repository string, parent int64, childRepository string, child int64, actor string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.linkSubIssue(issueKey{repository, parent}, issueKey{childRepository, child}, actor)
}

// RemoveSubIssue removes child from the sub-issues of parent as the owner. Both issues are in repository. The change of
// the link changes the update time of no issue.
func (g *FakeGitHub) RemoveSubIssue(repository string, parent, child int64) {
	g.RemoveForeignSubIssueBy(repository, parent, repository, child, "owner")
}

// RemoveSubIssueBy removes child from the sub-issues of parent as actor.
func (g *FakeGitHub) RemoveSubIssueBy(repository string, parent, child int64, actor string) {
	g.RemoveForeignSubIssueBy(repository, parent, repository, child, actor)
}

// RemoveForeignSubIssue removes the issue child of childRepository from the sub-issues of parent in repository as the owner.
func (g *FakeGitHub) RemoveForeignSubIssue(repository string, parent int64, childRepository string, child int64) {
	g.RemoveForeignSubIssueBy(repository, parent, childRepository, child, "owner")
}

// RemoveForeignSubIssueBy removes the issue child of childRepository from the sub-issues of parent in repository as actor.
func (g *FakeGitHub) RemoveForeignSubIssueBy(repository string, parent int64, childRepository string, child int64, actor string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.unlinkSubIssue(issueKey{repository, parent}, issueKey{childRepository, child}, actor)
}

// AddSubIssueOf adds the open issue number with title below parent in one step, so a poll sees both.
func (g *FakeGitHub) AddSubIssueOf(repository string, parent, number int64, title string) {
	g.AddSubIssueOfBy(repository, parent, number, title, "owner")
}

// AddSubIssueOfBy adds the open issue number with title below parent in one step as actor.
func (g *FakeGitHub) AddSubIssueOfBy(repository string, parent, number int64, title, actor string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	key := issueKey{repository, number}
	g.insertOldIssue(key, title)
	g.linkSubIssue(issueKey{repository, parent}, key, actor)
}

// AddBlockedBy makes blocker a blocker of the issue number as the owner. Both issues are in repository. The change of
// the blockers changes the update time of no issue.
func (g *FakeGitHub) AddBlockedBy(repository string, number, blocker int64) {
	g.AddForeignBlockedByBy(repository, number, repository, blocker, "owner")
}

// AddBlockedByBy makes blocker a blocker of the issue number as actor.
func (g *FakeGitHub) AddBlockedByBy(repository string, number, blocker int64, actor string) {
	g.AddForeignBlockedByBy(repository, number, repository, blocker, actor)
}

// AddForeignBlockedBy makes the issue blocker of blockerRepository a blocker of the issue number in repository as the owner.
func (g *FakeGitHub) AddForeignBlockedBy(repository string, number int64, blockerRepository string, blocker int64) {
	g.AddForeignBlockedByBy(repository, number, blockerRepository, blocker, "owner")
}

// AddForeignBlockedByBy makes the issue blocker of blockerRepository a blocker of the issue number in repository as actor.
func (g *FakeGitHub) AddForeignBlockedByBy(repository string, number int64, blockerRepository string, blocker int64, actor string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	key := issueKey{repository, number}
	blockerKey := issueKey{blockerRepository, blocker}
	found := g.issues[key]
	if !slices.Contains(found.blockedBy, blockerKey) {
		found.blockedBy = append(found.blockedBy, blockerKey)
	}
	found.events = append(found.events, eventJSON{ID: g.newEventID(), Event: "blocked_by_added", Actor: loginJSON{actor}, BlockedBy: g.eventIssue(blockerKey), CreatedAt: timestamp(g.clock)})
}

// RemoveBlockedBy removes blocker from the blockers of the issue number as the owner. The change of the blockers
// changes the update time of no issue.
func (g *FakeGitHub) RemoveBlockedBy(repository string, number, blocker int64) {
	g.RemoveForeignBlockedByBy(repository, number, repository, blocker, "owner")
}

// RemoveBlockedByBy removes blocker from the blockers of the issue number as actor.
func (g *FakeGitHub) RemoveBlockedByBy(repository string, number, blocker int64, actor string) {
	g.RemoveForeignBlockedByBy(repository, number, repository, blocker, actor)
}

// RemoveForeignBlockedByBy removes blocker of blockerRepository from the blockers of the issue number in repository as actor.
func (g *FakeGitHub) RemoveForeignBlockedByBy(repository string, number int64, blockerRepository string, blocker int64, actor string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	key := issueKey{repository, number}
	blockerKey := issueKey{blockerRepository, blocker}
	found := g.issues[key]
	if !slices.Contains(found.blockedBy, blockerKey) {
		return
	}
	found.blockedBy = slices.DeleteFunc(found.blockedBy, func(other issueKey) bool { return other == blockerKey })
	found.events = append(found.events, eventJSON{ID: g.newEventID(), Event: "blocked_by_removed", Actor: loginJSON{actor}, BlockedBy: g.eventIssue(blockerKey), CreatedAt: timestamp(g.clock)})
}

// SetAuthor sets the author of the issue.
func (g *FakeGitHub) SetAuthor(repository string, number int64, author string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	found := g.issues[issueKey{repository, number}]
	found.author = author
	found.updatedAt = g.tick()
}

// SetBody sets the body of the issue as the author of the issue. Like GitHub, it keeps the edit. The first edit of an
// issue also keeps the first body with the creation time of the issue.
func (g *FakeGitHub) SetBody(repository string, number int64, body string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	key := issueKey{repository, number}
	g.setBody(key, body, g.issues[key].author)
}

// SetBodyBy is SetBody with the editor as the user of the edit.
func (g *FakeGitHub) SetBodyBy(repository string, number int64, body, editor string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.setBody(issueKey{repository, number}, body, editor)
}

func (g *FakeGitHub) setBody(key issueKey, body, editor string) {
	found := g.issues[key]
	if len(found.bodyEdits) == 0 {
		found.bodyEdits = append(found.bodyEdits, bodyEdit{fmt.Sprintf("UCE_%d", g.newEventID()), g.createdAt[key], found.author, found.body})
	}
	found.body = body
	found.updatedAt = g.tick()
	found.bodyEdits = append(found.bodyEdits, bodyEdit{fmt.Sprintf("UCE_%d", g.newEventID()), found.updatedAt, editor, body})
}

// SetTitle sets the title of the issue, and adds a renamed event of the author of the issue.
func (g *FakeGitHub) SetTitle(repository string, number int64, title string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	key := issueKey{repository, number}
	g.setTitle(key, title, g.issues[key].author)
}

// SetTitleBy is SetTitle with the actor as the actor of the renamed event.
func (g *FakeGitHub) SetTitleBy(repository string, number int64, title, actor string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.setTitle(issueKey{repository, number}, title, actor)
}

func (g *FakeGitHub) setTitle(key issueKey, title, actor string) {
	found := g.issues[key]
	rename := &renameJSON{From: found.title, To: title}
	found.title = title
	found.updatedAt = g.tick()
	found.events = append(found.events, eventJSON{ID: g.newEventID(), Event: "renamed", Actor: loginJSON{actor}, Rename: rename, CreatedAt: timestamp(found.updatedAt)})
}

// CloseIssue closes the issue as the owner, with no reason.
func (g *FakeGitHub) CloseIssue(repository string, number int64) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.setState(issueKey{repository, number}, "closed", "", "owner")
}

// CloseIssueAs closes the issue as the owner, with the reason "completed" or "not_planned".
func (g *FakeGitHub) CloseIssueAs(repository string, number int64, reason string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.setState(issueKey{repository, number}, "closed", reason, "owner")
}

// ReopenIssue opens the closed issue again as the owner.
func (g *FakeGitHub) ReopenIssue(repository string, number int64) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.setState(issueKey{repository, number}, "open", "", "owner")
}

// ReopenIssueBy opens the closed issue again as actor.
func (g *FakeGitHub) ReopenIssueBy(repository string, number int64, actor string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.setState(issueKey{repository, number}, "open", "", actor)
}

// CloseIssueBy closes the issue as actor, with no reason.
func (g *FakeGitHub) CloseIssueBy(repository string, number int64, actor string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.setState(issueKey{repository, number}, "closed", "", actor)
}

// State gives the state of the issue and the reason of its last close.
func (g *FakeGitHub) State(repository string, number int64) (string, string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	found := g.issues[issueKey{repository, number}]
	return found.state, found.stateReason
}

// FailClose makes each close of the issue fail.
func (g *FakeGitHub) FailClose(repository string, number int64) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.failedCloses[issueKey{repository, number}] = true
}

// AllowClose makes the closes of the issue work again after FailClose.
func (g *FakeGitHub) AllowClose(repository string, number int64) {
	g.mu.Lock()
	defer g.mu.Unlock()
	delete(g.failedCloses, issueKey{repository, number})
}

// RefuseCloses makes each close of an issue give the status. The status 0 makes the close work.
func (g *FakeGitHub) RefuseCloses(status int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.closeRefusal = status
}

// FailIssueReads makes the next times reads of the issue fail.
func (g *FakeGitHub) FailIssueReads(repository string, number int64, times int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.failedIssueReads[issueKey{repository, number}] = times
}

// GoneIssue makes each read of the issue answer 410 Gone.
func (g *FakeGitHub) GoneIssue(repository string, number int64) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.goneIssues[issueKey{repository, number}] = true
}

// ForbidIssue makes each read of the issue answer 403 Forbidden.
func (g *FakeGitHub) ForbidIssue(repository string, number int64) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.forbiddenIssues[issueKey{repository, number}] = true
}

// PendingIssueReadFailures gives the number of reads of the issue that FailIssueReads still makes fail.
func (g *FakeGitHub) PendingIssueReadFailures(repository string, number int64) int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.failedIssueReads[issueKey{repository, number}]
}

// HideFromIssueList leaves the changes of the issue number of repository out of the issue list read (IssuesSince).
func (g *FakeGitHub) HideFromIssueList(repository string, number int64) {
	g.mu.Lock()
	defer g.mu.Unlock()
	key := issueKey{repository, number}
	g.hiddenFromIssueList[key] = true
	if found := g.issues[key]; found != nil {
		found.updatedAt = g.tick()
	}
}

// HideFromSubIssues leaves the issue number of repository out of each read of sub-issues, or shows it again when hide is
// false. The issue need not exist yet. The read gives the old list of a GitHub that lists a new sub-issue late.
func (g *FakeGitHub) HideFromSubIssues(repository string, number int64, hide bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.hiddenFromSubIssues[issueKey{repository, number}] = hide
}

// FailSubIssues makes each read of the sub-issues of the issue fail, or work again when fail is false.
func (g *FakeGitHub) FailSubIssues(repository string, number int64, fail bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.failedSubIssues[issueKey{repository, number}] = fail
}

// SubIssueReads gives the number of the reads of the sub-issues of the issue.
func (g *FakeGitHub) SubIssueReads(repository string, number int64) int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.subIssueReads[issueKey{repository, number}]
}

// FailAddSubIssue makes each new sub-issue that Mobius adds below the issue fail, or work again when fail is false.
func (g *FakeGitHub) FailAddSubIssue(repository string, number int64, fail bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.failedSubIssueAdds[issueKey{repository, number}] = fail
}

// RefuseAddSubIssues makes each new sub-issue that Mobius adds below the issue fail with 422, or work again when refuse
// is false. GitHub gives 422 for a parent with 100 sub-issues and for a parent of another organization.
func (g *FakeGitHub) RefuseAddSubIssues(repository string, number int64, refuse bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.refusedSubIssueAdds[issueKey{repository, number}] = refuse
}

// RefuseOpenBucketAdds makes each add of an open issue below an issue with the label mobius:bucket fail with 422, as
// GitHub does at the depth limit, or work again when refuse is false.
func (g *FakeGitHub) RefuseOpenBucketAdds(refuse bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.refuseOpenBucketAdds = refuse
}

// FailParents makes each read of the parent of the issue fail, or work again when fail is false.
func (g *FakeGitHub) FailParents(repository string, number int64, fail bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.failedParents[issueKey{repository, number}] = fail
}

// FailAddComment makes each new comment that Mobius writes on the issue fail, or work again when fail is false.
func (g *FakeGitHub) FailAddComment(repository string, number int64, fail bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.failedComments[issueKey{repository, number}] = fail
}

// LoseCommentAnswers makes each new comment that Mobius writes on the issue work, but gives the answer 500, or works
// again when lose is false.
func (g *FakeGitHub) LoseCommentAnswers(repository string, number int64, lose bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.lostCommentAnswers[issueKey{repository, number}] = lose
}

// FailIssueCreates makes the next times creates of an issue fail with the status 500 and make no issue.
func (g *FakeGitHub) FailIssueCreates(times int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.failedIssueCreates = times
}

// FailIssueCreatesOf makes each create of an issue with the title fail with the status 500 and make no issue. The other
// creates work.
func (g *FakeGitHub) FailIssueCreatesOf(title string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.failedIssueCreateTitles = append(g.failedIssueCreateTitles, title)
}

// RefuseIssueCreates makes each create of an issue give the status and make no issue. The status 0 makes the create work.
func (g *FakeGitHub) RefuseIssueCreates(status int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.refusedIssueCreates = status
}

// LoseIssueCreateAnswers makes the next times creates of an issue make the issue, but give the status 500.
func (g *FakeGitHub) LoseIssueCreateAnswers(times int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.lostIssueCreateAnswers = times
}

// HoldIssueCreateAnswer makes the next create of an issue make the issue, hold the answer until release is called, and
// then give the status 500. The channel closes when the issue exists.
func (g *FakeGitHub) HoldIssueCreateAnswer() (<-chan struct{}, func()) {
	g.mu.Lock()
	defer g.mu.Unlock()
	h, release := g.newHold()
	g.issueCreateHold = h
	return h.reached, release
}

// RefuseNextComment makes the next new comment that Mobius writes on the issue give the status. The later comments
// work.
func (g *FakeGitHub) RefuseNextComment(repository string, number int64, status int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.refusedNextComments[issueKey{repository, number}] = status
}

// RefuseNextCommentList makes the next read of the comments of the issue give the status. The later reads work.
func (g *FakeGitHub) RefuseNextCommentList(repository string, number int64, status int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.refusedNextCommentLists[issueKey{repository, number}] = status
}

// RefuseCommentLists makes each read of the comments of the issue give the status. The status 0 makes the reads work.
func (g *FakeGitHub) RefuseCommentLists(repository string, number int64, status int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.refusedCommentLists[issueKey{repository, number}] = status
}

// RefuseAddComment makes each new comment that Mobius writes on the issue give the status. The status 0 makes the
// comment work.
func (g *FakeGitHub) RefuseAddComment(repository string, number int64, status int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.refusedComments[issueKey{repository, number}] = status
}

// RefusedCommentCalls gives the number of new comments that RefuseAddComment refused.
func (g *FakeGitHub) RefusedCommentCalls() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.refusedCommentCalls
}

// FailUpdateComment makes each update of a comment of the issue fail, or work again when fail is false.
func (g *FakeGitHub) FailUpdateComment(repository string, number int64, fail bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.failedCommentUpdates[issueKey{repository, number}] = fail
}

// FailAddLabels makes each new label that Mobius adds to the issue fail, or work again when fail is false.
func (g *FakeGitHub) FailAddLabels(repository string, number int64, fail bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.failedLabels[issueKey{repository, number}] = fail
}

// FailRemoveLabels makes each removal of a label from the issue fail, or work again when fail is false.
func (g *FakeGitHub) FailRemoveLabels(repository string, number int64, fail bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.failedRemoveLabels[issueKey{repository, number}] = fail
}

// RefuseAddLabels makes each add of a label to the issue give the status. The status 0 makes the label work.
func (g *FakeGitHub) RefuseAddLabels(repository string, number int64, status int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.refusedLabels[issueKey{repository, number}] = status
}

// KeepLabelFromBot makes each removal of label from the issue by a bot fail, so only a user can remove it. An empty
// label makes the removal work again.
func (g *FakeGitHub) KeepLabelFromBot(repository string, number int64, label string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.botKeptLabels[issueKey{repository, number}] = label
}

// LabelWrites gives the number of label additions and removals that Mobius sent for the issue, with or without an effect.
func (g *FakeGitHub) LabelWrites(repository string, number int64) int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.labelWrites[issueKey{repository, number}]
}

// Issue gives the title and the body of the issue.
func (g *FakeGitHub) Issue(repository string, number int64) (string, string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	found := g.issues[issueKey{repository, number}]
	return found.title, found.body
}

// SubIssueNumbers gives the numbers of the sub-issues of the issue.
func (g *FakeGitHub) SubIssueNumbers(repository string, number int64) []int64 {
	g.mu.Lock()
	defer g.mu.Unlock()
	var numbers []int64
	for _, child := range g.issues[issueKey{repository, number}].subIssues {
		numbers = append(numbers, child.number)
	}
	return numbers
}

// BlockerNumbers gives the numbers of the blockers of the issue.
func (g *FakeGitHub) BlockerNumbers(repository string, number int64) []int64 {
	g.mu.Lock()
	defer g.mu.Unlock()
	var numbers []int64
	for _, blocker := range g.issues[issueKey{repository, number}].blockedBy {
		numbers = append(numbers, blocker.number)
	}
	return numbers
}

// writeMarker is the hidden marker that Mobius adds at the end of a comment that an outgoing change sends.
var writeMarker = regexp.MustCompile(`\n\n<!-- mobius:write \d+ -->$`)

// Comments gives the comments of the issue, without the hidden write marker of Mobius at the end of a body.
func (g *FakeGitHub) Comments(repository string, number int64) []Comment {
	comments := g.CommentsWithMarkers(repository, number)
	for i := range comments {
		comments[i].Body = writeMarker.ReplaceAllString(comments[i].Body, "")
	}
	return comments
}

// CommentsWithMarkers gives the comments of the issue with their full body.
func (g *FakeGitHub) CommentsWithMarkers(repository string, number int64) []Comment {
	g.mu.Lock()
	defer g.mu.Unlock()
	var comments []Comment
	for _, comment := range g.issues[issueKey{repository, number}].comments {
		comments = append(comments, Comment{comment.User.Login, comment.Body})
	}
	return comments
}

// AddComment adds a comment of author to the issue, and gives the id of the comment.
func (g *FakeGitHub) AddComment(repository string, number int64, author, body string) int64 {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.comment(issueKey{repository, number}, author, body).ID
}

// AddCommentInLastSecond adds a comment of author to the issue with the time of the last write, and gives the id of
// the comment. GitHub writes two comments in one second, and `since` has a resolution of one second.
func (g *FakeGitHub) AddCommentInLastSecond(repository string, number int64, author, body string) int64 {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.commentAt(issueKey{repository, number}, author, body, g.clock).ID
}

// AddCommentCreatedAt adds a comment of author to the issue that was created at createdAt, and gives the id of the
// comment. Its update time is new, so the poll reads it as a new comment. It shows a comment that Mobius reads only
// after the event that it precedes.
func (g *FakeGitHub) AddCommentCreatedAt(repository string, number int64, author, body string, createdAt time.Time) int64 {
	g.mu.Lock()
	defer g.mu.Unlock()
	key := issueKey{repository, number}
	comment := g.comment(key, author, body)
	comments := g.issues[key].comments
	comments[len(comments)-1].CreatedAt = timestamp(createdAt.Unix())
	return comment.ID
}

// CommentIDs gives the ids of the comments of the issue, the oldest first.
func (g *FakeGitHub) CommentIDs(repository string, number int64) []int64 {
	g.mu.Lock()
	defer g.mu.Unlock()
	var ids []int64
	for _, comment := range g.issues[issueKey{repository, number}].comments {
		ids = append(ids, comment.ID)
	}
	return ids
}

// SetCommentCreatedAt sets the creation time of the comment id of an issue of the repository. The update time of the
// comment stays, so the poll does not read the comment again. It shows a clock of GitHub that differs from the clock of
// Mobius.
func (g *FakeGitHub) SetCommentCreatedAt(repository string, id int64, createdAt time.Time) {
	g.mu.Lock()
	defer g.mu.Unlock()
	for key, found := range g.issues {
		if key.repository != repository {
			continue
		}
		for i := range found.comments {
			if found.comments[i].ID == id {
				found.comments[i].CreatedAt = timestamp(createdAt.Unix())
			}
		}
	}
}

// EditComment replaces the body of the comment id of an issue of the repository. It gives false when the repository
// has no such comment.
func (g *FakeGitHub) EditComment(repository string, id int64, body string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	_, ok := g.editComment(repository, id, body)
	return ok
}

// CommentReads gives the number of reads of the comments of one issue or pull request, and the number of reads of the
// comments of a whole repository.
func (g *FakeGitHub) CommentReads() (single, repositories int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.singleCommentReads, g.repositoryCommentReads
}

// listedComment is a comment that the next issue list adds after it builds its page. The list must have the issue of
// the comment, or it must be the next list of the repository when anyList is true.
type listedComment struct {
	key          issueKey
	author, body string
	anyList      bool
}

// AddCommentAfterList adds a comment to the issue number after the next issue list that has the issue. The page of
// that list shows the issue without the comment, but a later read of the comments gives the comment.
func (g *FakeGitHub) AddCommentAfterList(repository string, number int64, author, body string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.commentsAfterList = append(g.commentsAfterList, listedComment{key: issueKey{repository, number}, author: author, body: body})
}

// AddCommentAfterNextList adds a comment to the issue number after the next issue list of the repository, also when
// the page of that list has no such issue.
func (g *FakeGitHub) AddCommentAfterNextList(repository string, number int64, author, body string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.commentsAfterList = append(g.commentsAfterList, listedComment{key: issueKey{repository, number}, author: author, body: body, anyList: true})
}

// AfterNextIssueListRead makes the fake run f once, after the next issue list read with since of repository.
func (g *FakeGitHub) AfterNextIssueListRead(repository string, f func()) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.afterIssueListReads[repository] = f
}

// AfterNextIssueEventsRead makes the fake run f once, after the next event list read of the issue number. The poll gets
// the answer after f returns, and the answer has only the events from before f runs.
func (g *FakeGitHub) AfterNextIssueEventsRead(repository string, number int64, f func()) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.afterIssueEventsReads[issueKey{repository, number}] = f
}

// AddAppComment adds a comment with body of author to the issue number, written through the Mobius App, as the gh of
// the Lead writes it. It gives the id of the comment.
func (g *FakeGitHub) AddAppComment(repository string, number int64, author, body string) int64 {
	g.mu.Lock()
	defer g.mu.Unlock()
	key := issueKey{repository, number}
	g.comment(key, author, body)
	comments := g.issues[key].comments
	comments[len(comments)-1].PerformedViaGitHubApp = &slugJSON{AppSlug}
	return comments[len(comments)-1].ID
}

// AddLabel adds label to the issue as actor.
func (g *FakeGitHub) AddLabel(repository string, number int64, label, actor string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.label(issueKey{repository, number}, label, actor)
}

// AddLabelInLastSecond adds label to the issue as actor with an event at the update time of the issue, and keeps the
// update time. The cursor of a poll that read the issue is this time, so the event is in the second of the cursor. The
// issue must not have the label.
func (g *FakeGitHub) AddLabelInLastSecond(repository string, number int64, label, actor string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	found := g.issues[issueKey{repository, number}]
	found.labels = append(found.labels, label)
	found.events = append(found.events, eventJSON{ID: g.newEventID(), Event: "labeled", Actor: loginJSON{actor}, Label: nameJSON{label}, CreatedAt: timestamp(found.updatedAt)})
}

// RemoveLabel removes label from the issue as actor. The issue must have the label.
func (g *FakeGitHub) RemoveLabel(repository string, number int64, label, actor string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if !g.unlabel(issueKey{repository, number}, label, actor) {
		panic(fmt.Sprintf("%s#%d has no label %s", repository, number, label))
	}
}

// IssuesWithLabel gives the numbers of the issues of the repository that have label, in ascending order.
func (g *FakeGitHub) IssuesWithLabel(repository, label string) []int64 {
	g.mu.Lock()
	defer g.mu.Unlock()
	var numbers []int64
	for key, issue := range g.issues {
		if key.repository == repository && slices.Contains(issue.labels, label) {
			numbers = append(numbers, key.number)
		}
	}
	slices.Sort(numbers)
	return numbers
}

// LabelActor gives the actor of the last labeled or unlabeled event of label, or "".
func (g *FakeGitHub) LabelActor(repository string, number int64, label string) string {
	g.mu.Lock()
	defer g.mu.Unlock()
	events := g.issues[issueKey{repository, number}].events
	for i := len(events) - 1; i >= 0; i-- {
		if events[i].Label.Name == label {
			return events[i].Actor.Login
		}
	}
	return ""
}

// LabelAddedBy tells whether the issue has a labeled event of label by actor.
func (g *FakeGitHub) LabelAddedBy(repository string, number int64, label, actor string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return slices.ContainsFunc(g.issues[issueKey{repository, number}].events, func(event eventJSON) bool {
		return event.Event == "labeled" && event.Label.Name == label && event.Actor.Login == actor
	})
}

// LabelRemovedBy tells whether the issue has an unlabeled event of label by actor.
func (g *FakeGitHub) LabelRemovedBy(repository string, number int64, label, actor string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return slices.ContainsFunc(g.issues[issueKey{repository, number}].events, func(event eventJSON) bool {
		return event.Event == "unlabeled" && event.Label.Name == label && event.Actor.Login == actor
	})
}

// Labels gives the labels of the issue, in the order of their addition.
func (g *FakeGitHub) Labels(repository string, number int64) []string {
	g.mu.Lock()
	defer g.mu.Unlock()
	return slices.Clone(g.issues[issueKey{repository, number}].labels)
}

func (g *FakeGitHub) insertIssue(key issueKey, title, body, author string) {
	g.lastIssueID++
	g.issues[key] = &issue{id: g.lastIssueID, title: title, body: body, author: author, state: "open", updatedAt: g.tick()}
	g.issueKeys[g.lastIssueID] = key
	g.createdAt[key] = g.issues[key].updatedAt
}

func (g *FakeGitHub) insertOldIssue(key issueKey, title string) {
	g.insertIssue(key, title, "", "owner")
	g.createdAt[key] -= 365 * 24 * 60 * 60
}

func (g *FakeGitHub) newEventID() int64 {
	g.lastEventID++
	return g.lastEventID
}

func (g *FakeGitHub) label(key issueKey, label, actor string) {
	found := g.issues[key]
	// GitHub records no `labeled` event for a label that the issue has.
	if slices.Contains(found.labels, label) {
		return
	}
	now := g.tick()
	found.labels = append(found.labels, label)
	found.updatedAt = now
	found.events = append(found.events, eventJSON{ID: g.newEventID(), Event: "labeled", Actor: loginJSON{actor}, Label: nameJSON{label}, CreatedAt: timestamp(now)})
}

func (g *FakeGitHub) unlabel(key issueKey, label, actor string) bool {
	found := g.issues[key]
	if !slices.Contains(found.labels, label) {
		return false
	}
	now := g.tick()
	found.labels = slices.DeleteFunc(found.labels, func(name string) bool { return name == label })
	found.updatedAt = now
	found.events = append(found.events, eventJSON{ID: g.newEventID(), Event: "unlabeled", Actor: loginJSON{actor}, Label: nameJSON{label}, CreatedAt: timestamp(now)})
	return true
}

func (g *FakeGitHub) setState(key issueKey, state, reason, actor string) {
	now := g.tick()
	found := g.issues[key]
	found.state = state
	found.stateReason = reason
	found.closedAt = 0
	if state == "closed" {
		found.closedAt = now
	}
	found.updatedAt = now
	event := "closed"
	if state == "open" {
		event = "reopened"
	}
	found.events = append(found.events, eventJSON{ID: g.newEventID(), Event: event, Actor: loginJSON{actor}, CreatedAt: timestamp(now)})
}

func (g *FakeGitHub) issueJSON(key issueKey) issueJSON {
	found := g.issues[key]
	labels := []nameJSON{}
	for _, label := range found.labels {
		labels = append(labels, nameJSON{label})
	}
	result := issueJSON{
		ID:            found.id,
		Number:        key.number,
		Title:         found.title,
		Body:          found.body,
		User:          loginJSON{found.author},
		HTMLURL:       fmt.Sprintf("https://github.com/%s/issues/%d", key.repository, key.number),
		RepositoryURL: "https://api.github.com/repos/" + key.repository,
		State:         found.state,
		StateReason:   found.stateReason,
		CreatedAt:     timestamp(g.createdAt[key]),
		UpdatedAt:     timestamp(found.updatedAt),
		Labels:        labels,
	}
	if found.closedAt != 0 {
		result.ClosedAt = timestamp(found.closedAt)
	}
	if found.pullRequest {
		result.PullRequest = &urlJSON{fmt.Sprintf("https://api.github.com/repos/%s/pulls/%d", key.repository, key.number)}
		return result
	}
	summary := &dependenciesJSON{TotalBlockedBy: len(found.blockedBy)}
	for _, blocker := range found.blockedBy {
		if g.issues[blocker].state == "open" {
			summary.BlockedBy++
		}
	}
	result.IssueDependenciesSummary = summary
	result.SubIssuesSummary = &subIssuesJSON{Total: len(found.subIssues)}
	return result
}

func repository(r *http.Request) string {
	return r.PathValue("owner") + "/" + r.PathValue("repo")
}

// issue gives the key of the issue in the path of r, when the issue exists. The caller must hold the lock.
func (g *FakeGitHub) issue(w http.ResponseWriter, r *http.Request) (issueKey, bool) {
	number, err := strconv.ParseInt(r.PathValue("number"), 10, 64)
	key := issueKey{repository(r), number}
	if _, ok := g.issues[key]; err != nil || !ok {
		notFound(w)
		return key, false
	}
	return key, true
}

// listIssues gives the issues in the order of their last change. It gives status 304
// with no body when If-None-Match has the ETag of the result, and counts each 304.
func (g *FakeGitHub) listIssues(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	var since int64
	if query.Has("since") {
		parsed, err := time.Parse(time.RFC3339, query.Get("since"))
		if err != nil {
			message(w, http.StatusUnprocessableEntity, err.Error())
			return
		}
		if refusedOldSince(w, parsed) {
			return
		}
		since = parsed.Unix()
	}
	state := query.Get("state")
	if state == "" {
		state = "open"
	}
	var labels []string
	if query.Has("labels") {
		labels = strings.Split(query.Get("labels"), ",")
	}
	var afterRead func()
	defer func() {
		if afterRead != nil {
			afterRead()
		}
	}()
	g.mu.Lock()
	defer g.mu.Unlock()
	g.touchPushedPullRequests(repository(r))
	var keys []issueKey
	for key, found := range g.issues {
		if key.repository == repository(r) &&
			!g.hiddenFromIssueList[key] &&
			(state == "all" || state == found.state) &&
			found.updatedAt >= since &&
			(!g.pullRequestsUnlisted || !found.pullRequest) &&
			!slices.ContainsFunc(labels, func(label string) bool { return !slices.Contains(found.labels, label) }) {
			keys = append(keys, key)
		}
	}
	slices.SortFunc(keys, func(a, b issueKey) int {
		return cmp.Or(cmp.Compare(g.issues[a].updatedAt, g.issues[b].updatedAt), cmp.Compare(a.number, b.number))
	})
	if query.Get("sort") == "created" && query.Get("direction") == "desc" {
		slices.SortFunc(keys, func(a, b issueKey) int {
			return cmp.Or(cmp.Compare(g.createdAt[b], g.createdAt[a]), cmp.Compare(b.number, a.number))
		})
	}
	issues := []issueJSON{}
	for _, key := range keys {
		issues = append(issues, g.issueJSON(key))
	}
	body, err := json.Marshal(page(w, r, issues))
	if err != nil {
		message(w, http.StatusInternalServerError, err.Error())
		return
	}
	sum := sha256.Sum256(body)
	etag := fmt.Sprintf(`"%x"`, sum[:8])
	sinceList := query.Has("since") && !query.Has("labels")
	if sinceList {
		g.polls++
	}
	if (!sinceList || g.afterIssueListReads[repository(r)] == nil) && r.Header.Get("If-None-Match") == etag {
		g.notModified++
		w.WriteHeader(http.StatusNotModified)
		return
	}
	if sinceList {
		afterRead = g.afterIssueListReads[repository(r)]
		delete(g.afterIssueListReads, repository(r))
	}
	g.commentsAfterList = slices.DeleteFunc(g.commentsAfterList, func(pending listedComment) bool {
		if !pending.anyList && !slices.Contains(keys, pending.key) || pending.key.repository != repository(r) {
			return false
		}
		g.comment(pending.key, pending.author, pending.body)
		return true
	})
	w.Header().Set("ETag", etag)
	w.Header().Set("Content-Type", "application/json")
	_, _ = w.Write(body)
}

// searchIssues gives the issues of the repository in the term "repo:" of the query that have each other word of the
// query in the title or the body, with no regard to case. It knows no other search term.
func (g *FakeGitHub) searchIssues(w http.ResponseWriter, r *http.Request) {
	var repository string
	var words []string
	for _, word := range strings.Fields(r.URL.Query().Get("q")) {
		switch {
		case strings.HasPrefix(word, "repo:"):
			repository = strings.TrimPrefix(word, "repo:")
		case word != "is:issue":
			words = append(words, strings.ToLower(word))
		}
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	var keys []issueKey
	for key, found := range g.issues {
		text := strings.ToLower(found.title + "\n" + found.body)
		if key.repository == repository && !found.pullRequest && !slices.ContainsFunc(words, func(word string) bool { return !strings.Contains(text, word) }) {
			keys = append(keys, key)
		}
	}
	slices.SortFunc(keys, func(a, b issueKey) int { return cmp.Compare(a.number, b.number) })
	items := []issueJSON{}
	for _, key := range keys {
		items = append(items, g.issueJSON(key))
	}
	writeJSON(w, http.StatusOK, map[string]any{"total_count": len(items), "incomplete_results": false, "items": page(w, r, items)})
}

// IssueListReads gives the number of issue list requests of the polls, with status 304 or not.
func (g *FakeGitHub) IssueListReads() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.polls
}

// NotModifiedCount gives the number of issue list requests that got status 304.
func (g *FakeGitHub) NotModifiedCount() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.notModified
}

// createIssue creates the issue with the next free number. The token owner is the author.
func (g *FakeGitHub) createIssue(w http.ResponseWriter, r *http.Request) {
	var request struct {
		Title  string   `json:"title"`
		Body   string   `json:"body"`
		Labels []string `json:"labels"`
	}
	if !decode(w, r, &request) {
		return
	}
	caller, _ := g.validToken(r)
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.failedIssueCreates > 0 {
		g.failedIssueCreates--
		message(w, http.StatusInternalServerError, "Server Error")
		return
	}
	if slices.Contains(g.failedIssueCreateTitles, request.Title) {
		message(w, http.StatusInternalServerError, "Server Error")
		return
	}
	if g.refusedIssueCreates != 0 {
		message(w, g.refusedIssueCreates, "Resource not accessible by integration")
		return
	}
	key := issueKey{repository(r), 1}
	for other := range g.issues {
		if other.repository == key.repository {
			key.number = max(key.number, other.number+1)
		}
	}
	g.insertIssue(key, request.Title, request.Body, caller.login)
	for _, label := range request.Labels {
		g.label(key, label, caller.login)
	}
	if h := g.issueCreateHold; h != nil {
		g.issueCreateHold = nil
		g.mu.Unlock()
		h.wait()
		g.mu.Lock()
		message(w, http.StatusInternalServerError, "Server Error")
		return
	}
	if g.lostIssueCreateAnswers > 0 {
		g.lostIssueCreateAnswers--
		message(w, http.StatusInternalServerError, "Server Error")
		return
	}
	writeJSON(w, http.StatusCreated, g.issueJSON(key))
}

// closeIssue closes the issue or the pull request of the path as the token owner, with the reason of the body.
// It takes no other change.
func (g *FakeGitHub) closeIssue(w http.ResponseWriter, r *http.Request) {
	var request struct {
		State       string  `json:"state"`
		StateReason string  `json:"state_reason"`
		Body        *string `json:"body"`
		Title       *string `json:"title"`
	}
	if !decode(w, r, &request) {
		return
	}
	caller, _ := g.validToken(r)
	g.mu.Lock()
	defer g.mu.Unlock()
	key, ok := g.issue(w, r)
	if !ok {
		return
	}
	if request.Title != nil && utf8.RuneCountInString(*request.Title) > 256 {
		message(w, http.StatusUnprocessableEntity, "Title is too long (maximum is 256 characters)")
		return
	}
	if request.Body != nil {
		if g.failBodyWrites {
			message(w, http.StatusInternalServerError, "Server Error")
			return
		}
		g.bodyWrites[key]++
		g.setBody(key, *request.Body, caller.login)
		if h := g.bodyAnswerHold; h != nil {
			g.bodyAnswerHold = nil
			g.mu.Unlock()
			h.wait()
			g.mu.Lock()
		}
		if request.State == "" && request.Title == nil {
			writeJSON(w, http.StatusOK, g.issueJSON(key))
			return
		}
	}
	if request.Title != nil {
		g.setTitle(key, *request.Title, caller.login)
		if request.State == "" {
			writeJSON(w, http.StatusOK, g.issueJSON(key))
			return
		}
	}
	if request.State != "closed" && request.State != "open" {
		message(w, http.StatusUnprocessableEntity, "The fake GitHub only sets the state, the title and the body.")
		return
	}
	if g.closeRefusal != 0 {
		message(w, g.closeRefusal, "Resource not accessible by integration")
		return
	}
	if g.failedCloses[key] {
		message(w, http.StatusInternalServerError, "Server Error")
		return
	}
	if request.State == "closed" {
		g.recordEvent("close", key)
	}
	g.setState(key, request.State, request.StateReason, caller.login)
	writeJSON(w, http.StatusOK, g.issueJSON(key))
}

// recordEvent keeps the number of the poll of the write of kind to the issue or pull request key. The caller must hold
// the lock.
func (g *FakeGitHub) recordEvent(kind string, key issueKey) {
	g.eventPolls[fmt.Sprintf("%s #%d", kind, key.number)] = g.polls
}

// PollOf gives the number of the poll of Mobius that made the last write of kind to the issue or pull request number,
// or 0 when there was none. The kinds are "approve" (an APPROVED review), "update-branch", "merge" and "close" (a close
// of an issue). Two writes of one poll have the same number, because the poll starts with one issue list request.
func (g *FakeGitHub) PollOf(kind string, number int64) int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.eventPolls[fmt.Sprintf("%s #%d", kind, number)]
}

// HoldIssue makes the next request for the issue number wait until a call of release. The channel closes when the
// request arrives.
func (g *FakeGitHub) HoldIssue(repository string, number int64) (<-chan struct{}, func()) {
	g.mu.Lock()
	defer g.mu.Unlock()
	h, release := g.newHold()
	g.issueHolds[issueKey{repository, number}] = h
	return h.reached, release
}

// HoldComment makes the next request to add a comment to the issue or pull request number wait. The channel closes when
// the request arrives, and the function lets the request go on.
func (g *FakeGitHub) HoldComment(repository string, number int64) (<-chan struct{}, func()) {
	g.mu.Lock()
	defer g.mu.Unlock()
	h, release := g.newHold()
	g.commentHolds[issueKey{repository, number}] = h
	return h.reached, release
}

func (g *FakeGitHub) getIssue(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	number, _ := strconv.ParseInt(r.PathValue("number"), 10, 64)
	key := issueKey{repository(r), number}
	h := g.issueHolds[key]
	delete(g.issueHolds, key)
	g.mu.Unlock()
	if h != nil {
		h.wait()
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.failedIssueReads[key] > 0 {
		g.failedIssueReads[key]--
		message(w, http.StatusInternalServerError, "Server Error")
		return
	}
	if g.goneIssues[key] {
		message(w, http.StatusGone, "Gone")
		return
	}
	if g.forbiddenIssues[key] {
		message(w, http.StatusForbidden, "Forbidden")
		return
	}
	if g.refusedHTML(w, r) {
		return
	}
	if key, ok := g.issue(w, r); ok {
		result := g.issueJSON(key)
		if wantsHTML(r) {
			result.BodyHTML = g.bodyHTML(result.Body)
		}
		writeJSON(w, http.StatusOK, result)
	}
}

func (g *FakeGitHub) subIssues(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	defer g.mu.Unlock()
	key, ok := g.issue(w, r)
	if !ok {
		return
	}
	g.subIssueReads[key]++
	if g.failedSubIssues[key] {
		message(w, http.StatusInternalServerError, "Server Error")
		return
	}
	children := []issueJSON{}
	for _, child := range g.issues[key].subIssues {
		if !g.hiddenFromSubIssues[child] {
			children = append(children, g.issueJSON(child))
		}
	}
	writeJSON(w, http.StatusOK, page(w, r, children))
}

// parent gives the issue, in any repository, that has the issue as a sub-issue.
func (g *FakeGitHub) parent(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	defer g.mu.Unlock()
	key, ok := g.issue(w, r)
	if !ok {
		return
	}
	if g.failedParents[key] {
		message(w, http.StatusInternalServerError, "Server Error")
		return
	}
	for other, found := range g.issues {
		if slices.Contains(found.subIssues, key) {
			writeJSON(w, http.StatusOK, g.issueJSON(other))
			return
		}
	}
	notFound(w)
}

// addSubIssue moves the issue with the id sub_issue_id below the issue of the path. The issue can be in another
// repository of the same owner.
func (g *FakeGitHub) addSubIssue(w http.ResponseWriter, r *http.Request) {
	var request struct {
		SubIssueID    int64 `json:"sub_issue_id"`
		ReplaceParent bool  `json:"replace_parent"`
	}
	if !decode(w, r, &request) {
		return
	}
	caller, _ := g.validToken(r)
	g.mu.Lock()
	defer g.mu.Unlock()
	key, ok := g.issue(w, r)
	if !ok {
		return
	}
	if g.failedSubIssueAdds[key] {
		message(w, http.StatusInternalServerError, "Server Error")
		return
	}
	if g.refusedSubIssueAdds[key] {
		message(w, http.StatusUnprocessableEntity, "Validation Failed")
		return
	}
	child, ok := g.issueKeyOf(w, key, request.SubIssueID)
	if !ok {
		return
	}
	if g.refuseOpenBucketAdds && g.issues[child].state == "open" && slices.Contains(g.issues[key].labels, "mobius:bucket") {
		message(w, http.StatusUnprocessableEntity, "Depth limit exceeded")
		return
	}
	if len(g.issues[key].subIssues) >= 100 && !slices.Contains(g.issues[key].subIssues, child) {
		message(w, http.StatusUnprocessableEntity, "Parent cannot have more than 100 sub-issues")
		return
	}
	for _, found := range g.issues {
		if !slices.Contains(found.subIssues, child) {
			continue
		}
		if !request.ReplaceParent {
			message(w, http.StatusUnprocessableEntity, "The issue already has a parent.")
			return
		}
	}
	g.linkSubIssue(key, child, caller.login)
	writeJSON(w, http.StatusCreated, g.issueJSON(key))
}

// removeSubIssue removes the issue with the id sub_issue_id from the sub-issues of the issue of the path. It answers
// 404 when that issue is not a sub-issue.
func (g *FakeGitHub) removeSubIssue(w http.ResponseWriter, r *http.Request) {
	var request struct {
		SubIssueID int64 `json:"sub_issue_id"`
	}
	if !decode(w, r, &request) {
		return
	}
	caller, _ := g.validToken(r)
	g.mu.Lock()
	defer g.mu.Unlock()
	key, ok := g.issue(w, r)
	if !ok {
		return
	}
	child, ok := g.issueKeyOf(w, key, request.SubIssueID)
	if !ok || !slices.Contains(g.issues[key].subIssues, child) {
		notFound(w)
		return
	}
	g.unlinkSubIssue(key, child, caller.login)
	writeJSON(w, http.StatusOK, g.issueJSON(key))
}

// issueKeyOf gives the key of the issue with the id. It answers 404 for an unknown id and 422 for an issue of
// another owner than the owner of key.
func (g *FakeGitHub) issueKeyOf(w http.ResponseWriter, key issueKey, id int64) (issueKey, bool) {
	found, ok := g.issueKeys[id]
	if !ok {
		notFound(w)
		return issueKey{}, false
	}
	if owner, _, _ := strings.Cut(found.repository, "/"); !strings.HasPrefix(key.repository, owner+"/") {
		message(w, http.StatusUnprocessableEntity, "The issue is in another organization.")
		return issueKey{}, false
	}
	return found, true
}

func (g *FakeGitHub) blockedBy(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	defer g.mu.Unlock()
	key, ok := g.issue(w, r)
	if !ok {
		return
	}
	blockers := []issueJSON{}
	for _, blocker := range g.issues[key].blockedBy {
		blockers = append(blockers, g.issueJSON(blocker))
	}
	writeJSON(w, http.StatusOK, page(w, r, blockers))
}

// FailBlockerWrites makes each add or remove of a blocker through the API fail with status 500, or work again when
// fail is false.
func (g *FakeGitHub) FailBlockerWrites(fail bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.failBlockerWrites = fail
}

// addBlockedBy makes the issue with the id issue_id a blocker of the issue of the path. The blocker can be in another
// repository of the same owner.
func (g *FakeGitHub) addBlockedBy(w http.ResponseWriter, r *http.Request) {
	var request struct {
		IssueID int64 `json:"issue_id"`
	}
	if !decode(w, r, &request) {
		return
	}
	caller, _ := g.validToken(r)
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.failBlockerWrites {
		message(w, http.StatusInternalServerError, "Server Error")
		return
	}
	key, ok := g.issue(w, r)
	if !ok {
		return
	}
	blocker, ok := g.issueKeyOf(w, key, request.IssueID)
	if !ok {
		return
	}
	found := g.issues[key]
	if !slices.Contains(found.blockedBy, blocker) {
		found.blockedBy = append(found.blockedBy, blocker)
	}
	found.events = append(found.events, eventJSON{ID: g.newEventID(), Event: "blocked_by_added", Actor: loginJSON{caller.login}, BlockedBy: g.eventIssue(blocker), CreatedAt: timestamp(g.clock)})
	writeJSON(w, http.StatusCreated, g.issueJSON(blocker))
}

// removeBlockedBy removes the issue with the id issue_id from the blockers of the issue of the path. It answers 404 when
// that issue is not a blocker.
func (g *FakeGitHub) removeBlockedBy(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("issue_id"), 10, 64)
	if err != nil {
		notFound(w)
		return
	}
	caller, _ := g.validToken(r)
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.failBlockerWrites {
		message(w, http.StatusInternalServerError, "Server Error")
		return
	}
	key, ok := g.issue(w, r)
	if !ok {
		return
	}
	blocker, ok := g.issueKeys[id]
	found := g.issues[key]
	if !ok || !slices.Contains(found.blockedBy, blocker) {
		notFound(w)
		return
	}
	found.blockedBy = slices.DeleteFunc(found.blockedBy, func(other issueKey) bool { return other == blocker })
	found.events = append(found.events, eventJSON{ID: g.newEventID(), Event: "blocked_by_removed", Actor: loginJSON{caller.login}, BlockedBy: g.eventIssue(blocker), CreatedAt: timestamp(g.clock)})
	writeJSON(w, http.StatusOK, g.issueJSON(key))
}

// HoldIssueEvents makes the next request for the events of the issue number wait until a call of release. The channel
// closes when the request arrives.
func (g *FakeGitHub) HoldIssueEvents(repository string, number int64) (<-chan struct{}, func()) {
	g.mu.Lock()
	defer g.mu.Unlock()
	h, release := g.newHold()
	g.holds[issueKey{repository, number}] = h
	return h.reached, release
}

func (g *FakeGitHub) issueEvents(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	number, _ := strconv.ParseInt(r.PathValue("number"), 10, 64)
	key := issueKey{repository(r), number}
	h := g.holds[key]
	delete(g.holds, key)
	g.mu.Unlock()
	if h != nil {
		h.wait()
	}
	g.mu.Lock()
	key, ok := g.issue(w, r)
	if !ok {
		g.mu.Unlock()
		return
	}
	events := page(w, r, g.issues[key].events)
	after := g.afterIssueEventsReads[key]
	delete(g.afterIssueEventsReads, key)
	g.mu.Unlock()
	if after != nil {
		after()
	}
	writeJSON(w, http.StatusOK, events)
}

func (g *FakeGitHub) issueComments(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.singleCommentReads++
	if key, ok := g.issue(w, r); ok {
		if status := g.refusedCommentLists[key]; status != 0 {
			message(w, status, "Internal Server Error")
			return
		}
		if status := g.refusedNextCommentLists[key]; status != 0 {
			delete(g.refusedNextCommentLists, key)
			message(w, status, "Not Found")
			return
		}
		writeJSON(w, http.StatusOK, page(w, r, g.issues[key].comments))
	}
}

// repositoryIssueComments lists the comments of all issues and pull requests of the repository that changed at or
// after `since`.
func (g *FakeGitHub) repositoryIssueComments(w http.ResponseWriter, r *http.Request) {
	if refusedOldSinceOf(w, r) {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	g.repositoryCommentReads++
	comments := []commentJSON{}
	for key, found := range g.issues {
		if key.repository == repository(r) {
			comments = append(comments, found.comments...)
		}
	}
	comments = changedComments(r, comments, func(comment commentJSON) (int64, string) { return comment.ID, comment.UpdatedAt })
	writeJSON(w, http.StatusOK, page(w, r, comments))
}

// refusedOldSinceOf answers 422 and gives true when the query of r has a `since` of a year before 1970 that parses.
func refusedOldSinceOf(w http.ResponseWriter, r *http.Request) bool {
	parsed, err := time.Parse(time.RFC3339, r.URL.Query().Get("since"))
	return err == nil && refusedOldSince(w, parsed)
}

// refusedOldSince answers 422 with the message of GitHub and gives true when since is before 1970, as the zero time is.
func refusedOldSince(w http.ResponseWriter, since time.Time) bool {
	if since.Year() >= 1970 {
		return false
	}
	message(w, http.StatusUnprocessableEntity, "The since parameter needs to be in ISO 8601 format: YYYY-MM-DDTHH:MM:SSZ")
	return true
}

// changedComments keeps the comments with an update time at or after `since`, and sorts them by `sort` and `direction`.
// The default sort is created, and the default direction is asc, as on GitHub. fields gives the id and the update time
// of a comment.
func changedComments[T any](r *http.Request, comments []T, fields func(T) (int64, string)) []T {
	query := r.URL.Query()
	if since := query.Get("since"); since != "" {
		comments = slices.DeleteFunc(comments, func(comment T) bool {
			_, updatedAt := fields(comment)
			return updatedAt < since
		})
	}
	slices.SortFunc(comments, func(a, b T) int {
		aID, aUpdatedAt := fields(a)
		bID, bUpdatedAt := fields(b)
		if query.Get("sort") == "updated" {
			return cmp.Or(cmp.Compare(aUpdatedAt, bUpdatedAt), cmp.Compare(aID, bID))
		}
		return cmp.Compare(aID, bID)
	})
	if query.Get("direction") == "desc" {
		slices.Reverse(comments)
	}
	return comments
}

// addComment adds the comment as the token owner: the user of a user token, through the App of the token, or the App bot of an installation token.
func (g *FakeGitHub) addComment(w http.ResponseWriter, r *http.Request) {
	var request struct {
		Body string `json:"body"`
	}
	if !decode(w, r, &request) {
		return
	}
	caller, _ := g.validToken(r)
	number, _ := strconv.ParseInt(r.PathValue("number"), 10, 64)
	held := issueKey{repository(r), number}
	g.mu.Lock()
	h := g.commentHolds[held]
	delete(g.commentHolds, held)
	g.mu.Unlock()
	if h != nil {
		h.wait()
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	key, ok := g.issue(w, r)
	if !ok {
		return
	}
	if g.failedComments[key] {
		message(w, http.StatusInternalServerError, "Server Error")
		return
	}
	if status := g.refusedNextComments[key]; status != 0 {
		delete(g.refusedNextComments, key)
		message(w, status, "Not Found")
		return
	}
	if status := g.refusedComments[key]; status != 0 {
		g.refusedCommentCalls++
		message(w, status, "Resource not accessible by integration")
		return
	}
	if strings.TrimSpace(request.Body) == "" || utf8.RuneCountInString(request.Body) > 65535 {
		message(w, http.StatusUnprocessableEntity, "Validation Failed")
		return
	}
	created := g.comment(key, caller.login, request.Body)
	if !caller.installation {
		comments := g.issues[key].comments
		comments[len(comments)-1].PerformedViaGitHubApp = &slugJSON{apps[caller.app].slug}
		created = comments[len(comments)-1]
	}
	if g.lostCommentAnswers[key] {
		message(w, http.StatusInternalServerError, "Server Error")
		return
	}
	writeJSON(w, http.StatusCreated, created)
}

// updateComment replaces the body of the comment of an issue of the repository.
func (g *FakeGitHub) updateComment(w http.ResponseWriter, r *http.Request) {
	var request struct {
		Body string `json:"body"`
	}
	if !decode(w, r, &request) {
		return
	}
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	g.mu.Lock()
	defer g.mu.Unlock()
	for key, found := range g.issues {
		if key.repository == repository(r) && g.failedCommentUpdates[key] && slices.ContainsFunc(found.comments, func(comment commentJSON) bool { return comment.ID == id }) {
			message(w, http.StatusInternalServerError, "Server Error")
			return
		}
	}
	if comment, ok := g.editComment(repository(r), id, request.Body); ok {
		writeJSON(w, http.StatusOK, comment)
		return
	}
	notFound(w)
}

// editComment replaces the body of the comment id of an issue of the repository, and sets its update time. The caller
// must hold the lock.
func (g *FakeGitHub) editComment(repository string, id int64, body string) (commentJSON, bool) {
	for key, found := range g.issues {
		if key.repository != repository {
			continue
		}
		for i := range found.comments {
			if found.comments[i].ID == id {
				now := g.tick()
				found.comments[i].Body = body
				found.comments[i].UpdatedAt = timestamp(now)
				found.updatedAt = now
				return found.comments[i], true
			}
		}
	}
	return commentJSON{}, false
}

// comment adds a comment of author to the issue. The caller must hold the lock.
func (g *FakeGitHub) comment(key issueKey, author, body string) commentJSON {
	return g.commentAt(key, author, body, g.tick())
}

// commentAt adds a comment of author to the issue at the time now, in seconds after the Unix epoch. The caller must
// hold the lock.
func (g *FakeGitHub) commentAt(key issueKey, author, body string, now int64) commentJSON {
	found := g.issues[key]
	g.lastCommentID++
	kind := "issues"
	if found.pullRequest {
		kind = "pull"
	}
	comment := commentJSON{
		ID:        g.lastCommentID,
		IssueURL:  fmt.Sprintf("https://api.github.com/repos/%s/issues/%d", key.repository, key.number),
		HTMLURL:   fmt.Sprintf("https://github.com/%s/%s/%d#issuecomment-%d", key.repository, kind, key.number, g.lastCommentID),
		User:      loginJSON{author},
		Body:      body,
		CreatedAt: timestamp(now),
		UpdatedAt: timestamp(now),
	}
	found.comments = append(found.comments, comment)
	found.updatedAt = now
	return comment
}

// labelNames is the body of a label addition. GitHub takes an array of names or an object with the field labels.
type labelNames []string

func (l *labelNames) UnmarshalJSON(data []byte) error {
	if bytes.HasPrefix(bytes.TrimSpace(data), []byte("[")) {
		return json.Unmarshal(data, (*[]string)(l))
	}
	var object struct {
		Labels []string `json:"labels"`
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&object); err != nil {
		return err
	}
	*l = object.Labels
	return nil
}

// addLabels adds the labels as the token owner: the user of a user token, or the App bot of an installation token.
func (g *FakeGitHub) addLabels(w http.ResponseWriter, r *http.Request) {
	var labels labelNames
	if !decode(w, r, &labels) {
		return
	}
	caller, _ := g.validToken(r)
	g.mu.Lock()
	defer g.mu.Unlock()
	key, ok := g.issue(w, r)
	if !ok {
		return
	}
	g.labelWrites[key]++
	if status := g.refusedLabels[key]; status != 0 {
		message(w, status, "Resource not accessible by integration")
		return
	}
	if g.failedLabels[key] {
		message(w, http.StatusInternalServerError, "Server Error")
		return
	}
	for _, label := range labels {
		g.label(key, label, caller.login)
	}
	writeJSON(w, http.StatusOK, g.issueJSON(key).Labels)
}

func (g *FakeGitHub) removeLabel(w http.ResponseWriter, r *http.Request) {
	caller, _ := g.validToken(r)
	g.mu.Lock()
	defer g.mu.Unlock()
	key, ok := g.issue(w, r)
	if !ok {
		return
	}
	g.labelWrites[key]++
	if kept := g.botKeptLabels[key]; kept != "" && kept == r.PathValue("name") && strings.HasSuffix(caller.login, "[bot]") {
		message(w, http.StatusForbidden, "Forbidden")
		return
	}
	if g.failedRemoveLabels[key] {
		message(w, http.StatusInternalServerError, "Server Error")
		return
	}
	if !g.unlabel(key, r.PathValue("name"), caller.login) {
		notFound(w)
		return
	}
	writeJSON(w, http.StatusOK, g.issueJSON(key).Labels)
}
