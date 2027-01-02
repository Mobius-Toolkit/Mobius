package testkit

import (
	"encoding/json"
	"fmt"
	"net/http"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

type reviewJSON struct {
	ID          int64     `json:"id"`
	User        loginJSON `json:"user"`
	CommitID    string    `json:"commit_id"`
	Body        string    `json:"body"`
	State       string    `json:"state"`
	SubmittedAt string    `json:"submitted_at,omitempty"`
}

type reviewCommentJSON struct {
	ID             int64     `json:"id"`
	PullRequestURL string    `json:"pull_request_url"`
	User           loginJSON `json:"user"`
	Body           string    `json:"body"`
	CreatedAt      string    `json:"created_at"`
	UpdatedAt      string    `json:"updated_at"`
	Path           string    `json:"path"`
	Line           int       `json:"line"`
	// InReplyToID is the id of the first comment of the thread. The first comment has no InReplyToID.
	InReplyToID int64 `json:"in_reply_to_id,omitempty"`
	// OriginalCommitID is the head of the pull request when the comment was posted.
	OriginalCommitID string `json:"original_commit_id"`
}

// SubmittedReview is a review that a client posted with its inline comments.
type SubmittedReview struct {
	CommitID string          `json:"commit_id"`
	Body     string          `json:"body"`
	Event    string          `json:"event"`
	Comments []InlineComment `json:"comments"`
}

// InlineComment is a comment of a submitted review on a line of a file.
type InlineComment struct {
	Path string `json:"path"`
	Line int    `json:"line"`
	Body string `json:"body"`
}

// Thread is a review thread of a pull request.
type Thread struct {
	Resolved bool
	Comments []Comment
}

// AddReview adds a submitted review of author with state, for example "APPROVED", to the pull request, and gives its
// id.
func (g *FakeGitHub) AddReview(repository string, number int64, author, state, body string) int64 {
	g.mu.Lock()
	defer g.mu.Unlock()
	found := g.issues[issueKey{repository, number}]
	g.lastReviewID++
	found.reviews = append(found.reviews, reviewJSON{ID: g.lastReviewID, User: loginJSON{author}, CommitID: g.headOf(repository, number), Body: body, State: state, SubmittedAt: timestamp(g.tick())})
	found.updatedAt = g.tick()
	return g.lastReviewID
}

// StartReview adds a pending review of author to the pull request, and gives its id. A pending review has no submit
// time.
func (g *FakeGitHub) StartReview(repository string, number int64, author string) int64 {
	g.mu.Lock()
	defer g.mu.Unlock()
	found := g.issues[issueKey{repository, number}]
	g.lastReviewID++
	found.reviews = append(found.reviews, reviewJSON{ID: g.lastReviewID, User: loginJSON{author}, CommitID: g.headOf(repository, number), State: "PENDING"})
	found.updatedAt = g.tick()
	return g.lastReviewID
}

// SubmitStartedReview gives the pending review id of the pull request the state, for example "APPROVED", and a submit time.
// The review keeps its place in the list.
func (g *FakeGitHub) SubmitStartedReview(repository string, number, id int64, state string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	found := g.issues[issueKey{repository, number}]
	for i := range found.reviews {
		if found.reviews[i].ID == id {
			found.reviews[i].State = state
			found.reviews[i].SubmittedAt = timestamp(g.tick())
		}
	}
	found.updatedAt = g.tick()
}

// DismissReview sets the state of the review id of the pull request to DISMISSED.
func (g *FakeGitHub) DismissReview(repository string, number, id int64) {
	g.mu.Lock()
	defer g.mu.Unlock()
	found := g.issues[issueKey{repository, number}]
	for i := range found.reviews {
		if found.reviews[i].ID == id {
			found.reviews[i].State = "DISMISSED"
		}
	}
	found.updatedAt = g.tick()
}

// AddReviewComment adds a review comment of author on line 12 of src/plan.rs to the pull request, and gives its id.
// A reply has the id of the first comment of its thread in inReplyTo. The first comment has 0.
func (g *FakeGitHub) AddReviewComment(repository string, number, inReplyTo int64, author, body string) int64 {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.reviewComment(issueKey{repository, number}, inReplyTo, author, InlineComment{"src/plan.rs", 12, body}).ID
}

// ResolveReviewThread marks the review thread that starts with the comment root as resolved. The update time of the
// pull request does not change, as on GitHub.
func (g *FakeGitHub) ResolveReviewThread(root int64) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.resolvedThreads[root] = true
}

// FailResolveThreads makes each resolve of a review thread through the API fail, or work again when fail is false.
func (g *FakeGitHub) FailResolveThreads(fail bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.failResolves = fail
}

// RateLimitResolveThreads makes each resolve of a review thread through the API give the GraphQL error RATE_LIMITED
// with the status 200, or work again when limit is false.
func (g *FakeGitHub) RateLimitResolveThreads(limit bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.limitedResolves = limit
}

// FailPullRequestReads makes each read of a single pull request fail, or work again when fail is false.
func (g *FakeGitHub) FailPullRequestReads(fail bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.failPullReads = fail
}

// FailReviewCommentReads makes each read of the review comments of a single pull request fail, or work again when fail
// is false.
func (g *FakeGitHub) FailReviewCommentReads(fail bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.failReviewReads = fail
}

// FailBodyWrites makes each body write of an issue or a pull request through the API fail, or work again when fail is
// false.
func (g *FakeGitHub) FailBodyWrites(fail bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.failBodyWrites = fail
}

// HoldBodyWriteAnswer makes the next body write through the API change the body, but hold the answer until release is
// called. The channel closes when the body changed.
func (g *FakeGitHub) HoldBodyWriteAnswer() (<-chan struct{}, func()) {
	g.mu.Lock()
	defer g.mu.Unlock()
	h, release := g.newHold()
	g.bodyAnswerHold = h
	return h.reached, release
}

// BodyWrites gives the number of body writes through the API for the issue or pull request number.
func (g *FakeGitHub) BodyWrites(repository string, number int64) int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.bodyWrites[issueKey{repository, number}]
}

// FailMarkReadyForReview makes each mutation markPullRequestReadyForReview fail, or work again when fail is false.
func (g *FakeGitHub) FailMarkReadyForReview(fail bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.failMarkReady = fail
}

// UnresolveReviewThread marks the review thread that starts with the comment root as not resolved.
func (g *FakeGitHub) UnresolveReviewThread(root int64) {
	g.mu.Lock()
	defer g.mu.Unlock()
	delete(g.resolvedThreads, root)
}

// SubmittedReviews gives the reviews that clients posted on the pull request, the oldest first.
func (g *FakeGitHub) SubmittedReviews(repository string, number int64) []SubmittedReview {
	g.mu.Lock()
	defer g.mu.Unlock()
	return append([]SubmittedReview{}, g.issues[issueKey{repository, number}].submittedReviews...)
}

// ReviewIDs gives the ids of the reviews of the pull request, the oldest first.
func (g *FakeGitHub) ReviewIDs(repository string, number int64) []int64 {
	g.mu.Lock()
	defer g.mu.Unlock()
	var ids []int64
	for _, review := range g.issues[issueKey{repository, number}].reviews {
		ids = append(ids, review.ID)
	}
	return ids
}

// ReviewThread gives the review thread of the pull request that starts with the comment root, without the hidden write
// marker of Mobius at the end of a body.
func (g *FakeGitHub) ReviewThread(repository string, number, root int64) Thread {
	thread := g.ReviewThreadWithMarkers(repository, number, root)
	for i := range thread.Comments {
		thread.Comments[i].Body = writeMarker.ReplaceAllString(thread.Comments[i].Body, "")
	}
	return thread
}

// ReviewThreadWithMarkers gives the review thread of the pull request that starts with the comment root, with the full
// body of each comment.
func (g *FakeGitHub) ReviewThreadWithMarkers(repository string, number, root int64) Thread {
	g.mu.Lock()
	defer g.mu.Unlock()
	thread := Thread{Resolved: g.resolvedThreads[root]}
	for _, comment := range g.issues[issueKey{repository, number}].reviewComments {
		if comment.ID == root || comment.InReplyToID == root {
			thread.Comments = append(thread.Comments, Comment{comment.User.Login, comment.Body})
		}
	}
	return thread
}

// reviewComment adds a review comment. The comment ids of all issues are different. The caller must hold the lock.
func (g *FakeGitHub) reviewComment(key issueKey, inReplyTo int64, author string, inline InlineComment) reviewCommentJSON {
	now := g.tick()
	found := g.issues[key]
	g.lastCommentID++
	comment := reviewCommentJSON{
		ID:             g.lastCommentID,
		PullRequestURL: fmt.Sprintf("https://api.github.com/repos/%s/pulls/%d", key.repository, key.number),
		User:           loginJSON{author},
		Body:           inline.Body,
		CreatedAt:      timestamp(now),
		UpdatedAt:      timestamp(now),
		Path:           inline.Path,
		Line:           inline.Line,
		InReplyToID:    inReplyTo,

		OriginalCommitID: g.headOf(key.repository, key.number),
	}
	found.reviewComments = append(found.reviewComments, comment)
	found.updatedAt = now
	return comment
}

func (g *FakeGitHub) reviews(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if key, ok := g.issue(w, r); ok {
		writeJSON(w, http.StatusOK, page(w, r, append([]reviewJSON{}, g.issues[key].reviews...)))
	}
}

func (g *FakeGitHub) reviewComments(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.singleCommentReads++
	if g.failReviewReads {
		message(w, http.StatusInternalServerError, "Server Error")
		return
	}
	if key, ok := g.issue(w, r); ok {
		writeJSON(w, http.StatusOK, page(w, r, append([]reviewCommentJSON{}, g.issues[key].reviewComments...)))
	}
}

// repositoryReviewComments lists the review comments of all pull requests of the repository that changed at or after
// `since`.
func (g *FakeGitHub) repositoryReviewComments(w http.ResponseWriter, r *http.Request) {
	if refusedOldSinceOf(w, r) {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	g.repositoryCommentReads++
	comments := []reviewCommentJSON{}
	for key, found := range g.issues {
		if key.repository == repository(r) {
			comments = append(comments, found.reviewComments...)
		}
	}
	comments = changedComments(r, comments, func(comment reviewCommentJSON) (int64, string) { return comment.ID, comment.UpdatedAt })
	writeJSON(w, http.StatusOK, page(w, r, comments))
}

// RefuseReviewReplies makes each reply in a review thread give the status. The status 0 makes the reply work.
func (g *FakeGitHub) RefuseReviewReplies(status int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.replyRefusal = status
}

// LoseReviewReplyAnswers makes each reply in a review thread work, but gives the answer 500, or works again when
// lose is false.
func (g *FakeGitHub) LoseReviewReplyAnswers(lose bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.lostReplyAnswers = lose
}

// replyToReviewComment adds a reply of the token owner to the thread that starts with the comment in_reply_to.
func (g *FakeGitHub) replyToReviewComment(w http.ResponseWriter, r *http.Request) {
	var request struct {
		Body      string `json:"body"`
		InReplyTo int64  `json:"in_reply_to"`
	}
	if !decode(w, r, &request) {
		return
	}
	if id := r.PathValue("id"); id != "" {
		request.InReplyTo, _ = strconv.ParseInt(id, 10, 64)
	}
	caller, _ := g.validToken(r)
	g.mu.Lock()
	defer g.mu.Unlock()
	key, ok := g.issue(w, r)
	if !ok {
		return
	}
	if g.replyRefusal != 0 {
		message(w, g.replyRefusal, "Resource not accessible by integration")
		return
	}
	for _, comment := range g.issues[key].reviewComments {
		if comment.ID == request.InReplyTo && comment.InReplyToID == 0 {
			created := g.reviewComment(key, request.InReplyTo, caller.login, InlineComment{comment.Path, comment.Line, request.Body})
			if g.lostReplyAnswers {
				message(w, http.StatusInternalServerError, "Server Error")
				return
			}
			writeJSON(w, http.StatusCreated, created)
			return
		}
	}
	notFound(w)
}

// FailReviews makes the next times review writes give the status. The count 0 makes the review writes work.
func (g *FakeGitHub) FailReviews(status, times int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.reviewFailure, g.reviewFailures = status, times
}

// HoldReview makes the next request to submit a review of the pull request wait. The channel closes when the request
// arrives, and the function lets the request go on.
func (g *FakeGitHub) HoldReview(repository string, number int64) (<-chan struct{}, func()) {
	g.mu.Lock()
	defer g.mu.Unlock()
	h, release := g.newHold()
	g.reviewHolds[issueKey{repository, number}] = h
	return h.reached, release
}

// submitReview adds the review and its inline comments as the token owner.
func (g *FakeGitHub) submitReview(w http.ResponseWriter, r *http.Request) {
	var review SubmittedReview
	if !decode(w, r, &review) {
		return
	}
	caller, _ := g.validToken(r)
	number, _ := strconv.ParseInt(r.PathValue("number"), 10, 64)
	held := issueKey{repository(r), number}
	g.mu.Lock()
	h := g.reviewHolds[held]
	delete(g.reviewHolds, held)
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
	if g.reviewFailures > 0 {
		g.reviewFailures--
		message(w, g.reviewFailure, "Server Error")
		return
	}
	found := g.issues[key]
	g.lastReviewID++
	state := "COMMENTED"
	if review.Event == "APPROVE" {
		state = "APPROVED"
		g.recordEvent("approve", key)
	}
	found.reviews = append(found.reviews, reviewJSON{ID: g.lastReviewID, User: loginJSON{caller.login}, CommitID: review.CommitID, Body: review.Body, State: state, SubmittedAt: timestamp(g.tick())})
	for _, comment := range review.Comments {
		g.reviewComment(key, 0, caller.login, comment)
	}
	found.submittedReviews = append(found.submittedReviews, review)
	writeJSON(w, http.StatusOK, map[string]any{"id": len(found.submittedReviews), "node_id": fmt.Sprintf("RV_%d", g.lastReviewID)})
}

type graphqlThread struct {
	ID         string `json:"id"`
	IsResolved bool   `json:"isResolved"`
	Path       string `json:"path"`
	Line       int    `json:"line"`
	Comments   any    `json:"comments"`
}

type graphqlComment struct {
	DatabaseID int64             `json:"databaseId"`
	Author     map[string]string `json:"author"`
	Body       string            `json:"body"`
	CreatedAt  string            `json:"createdAt"`

	OriginalCommit map[string]string `json:"originalCommit"`
}

// HoldReviewThreads makes the next request for the reviews and the review threads of the pull request wait. A second
// call makes the request after it wait too. The channel closes when the request arrives, and the function lets the
// request go on.
func (g *FakeGitHub) HoldReviewThreads(repository string, number int64) (<-chan struct{}, func()) {
	g.mu.Lock()
	defer g.mu.Unlock()
	h, release := g.newHold()
	key := issueKey{repository, number}
	g.threadHolds[key] = append(g.threadHolds[key], h)
	return h.reached, release
}

// SetGraphQLPageSize makes each connection of the GraphQL answers give at most size nodes in a page.
func (g *FakeGitHub) SetGraphQLPageSize(size int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.graphqlPageSize = size
}

// PullRequestReads gives the number of GraphQL queries for the reviews and the review threads of pull requests. A
// query for the next page of a connection is not one of them.
func (g *FakeGitHub) PullRequestReads() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.pullRequestReads
}

var pullRequestAlias = regexp.MustCompile(`pr(\d+): pullRequest\(number: (\d+)\)`)

// graphql answers the query of the reviews and the review threads of pull requests, the query of the next page of a
// connection, the query of the body edits of an issue, and the mutations resolveReviewThread, markPullRequestReadyForReview and convertPullRequestToDraft.
// The node id of a thread is "RT_" and the id of its first comment, the node id of a review is "RV_" and its id, and
// the node id of a pull request is "PR_" and its number.
func (g *FakeGitHub) graphql(w http.ResponseWriter, r *http.Request) {
	var request struct {
		Query     string `json:"query"`
		Variables struct {
			ID     string `json:"id"`
			Owner  string `json:"owner"`
			Name   string `json:"name"`
			After  string `json:"after"`
			Number int64  `json:"number"`
		} `json:"variables"`
	}
	if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
		message(w, http.StatusBadRequest, err.Error())
		return
	}
	variables := request.Variables
	repository := variables.Owner + "/" + variables.Name
	aliases := pullRequestAlias.FindAllStringSubmatch(request.Query, -1)
	var holds []*hold
	g.mu.Lock()
	for _, alias := range aliases {
		number, _ := strconv.ParseInt(alias[2], 10, 64)
		key := issueKey{repository, number}
		if queue := g.threadHolds[key]; len(queue) > 0 {
			holds = append(holds, queue[0])
			g.threadHolds[key] = queue[1:]
		}
	}
	g.mu.Unlock()
	for _, h := range holds {
		h.wait()
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	switch {
	case strings.Contains(request.Query, "markPullRequestReadyForReview"):
		g.markReadyForReview(w, variables.ID)
	case strings.Contains(request.Query, "convertPullRequestToDraft"):
		g.convertToDraft(w, variables.ID)
	case strings.Contains(request.Query, "resolveReviewThread"):
		root, err := strconv.ParseInt(strings.TrimPrefix(variables.ID, "RT_"), 10, 64)
		if err != nil || !strings.HasPrefix(variables.ID, "RT_") {
			writeJSON(w, http.StatusOK, map[string]any{"data": nil, "errors": []map[string]string{{"message": "Could not resolve to a node"}}})
			return
		}
		if g.failResolves {
			writeJSON(w, http.StatusOK, map[string]any{"data": nil, "errors": []map[string]string{{"type": "FORBIDDEN", "message": "Resolve failed"}}})
			return
		}
		if g.limitedResolves {
			writeJSON(w, http.StatusOK, map[string]any{"data": nil, "errors": []map[string]string{{"type": "RATE_LIMITED", "message": "API rate limit exceeded"}}})
			return
		}
		g.resolvedThreads[root] = true
		writeJSON(w, http.StatusOK, map[string]any{"data": map[string]any{"resolveReviewThread": map[string]any{"clientMutationId": nil}}})
	case strings.Contains(request.Query, "closingIssuesReferences"):
		g.closingIssuesNodes(w, aliases)
	case strings.Contains(request.Query, "userContentEdits"):
		g.bodyEdits(w, issueKey{repository, variables.Number}, variables.After)
	case strings.Contains(request.Query, "node(id:"):
		g.nextPage(w, request.Query, variables.ID, variables.After)
	default:
		g.pullRequestReads++
		pulls := map[string]any{}
		for _, alias := range aliases {
			number, _ := strconv.ParseInt(alias[2], 10, 64)
			key := issueKey{repository, number}
			pulls["pr"+alias[1]] = g.pullRequestNode(key)
			if found, ok := g.issues[key]; ok && len(found.reviews) > 0 {
				g.reviewRead = true
			}
		}
		writeJSON(w, http.StatusOK, map[string]any{"data": map[string]any{"repository": pulls}})
	}
}

// bodyEdits answers the query of the edits of the body of an issue, the newest first, from the cursor after. The caller
// must hold the lock.
func (g *FakeGitHub) bodyEdits(w http.ResponseWriter, key issueKey, after string) {
	found, ok := g.issues[key]
	if !ok {
		writeJSON(w, http.StatusOK, map[string]any{"data": map[string]any{"repository": map[string]any{"issue": nil}}})
		return
	}
	nodes := []map[string]any{}
	for _, edit := range slices.Backward(found.bodyEdits) {
		nodes = append(nodes, map[string]any{"id": edit.id, "editedAt": timestamp(edit.editedAt), "editor": graphqlActor(edit.editor), "diff": edit.diff})
	}
	page := g.connection(nodes, after)
	writeJSON(w, http.StatusOK, map[string]any{"data": map[string]any{"repository": map[string]any{"issue": map[string]any{"page": page}}}})
}

// pullRequestNode gives the node of the pull request, or nil when the repository has no such pull request. The caller
// must hold the lock.
func (g *FakeGitHub) pullRequestNode(key issueKey) map[string]any {
	found, ok := g.issues[key]
	if !ok || !found.pullRequest {
		return nil
	}
	return map[string]any{
		"id":            fmt.Sprintf("PR_%d", key.number),
		"reviews":       g.connection(g.reviewNodes(found), ""),
		"reviewThreads": g.connection(g.threadNodes(found), ""),
	}
}

// nextPage answers the query of a connection of the node id, from the cursor after. The caller must hold the lock.
func (g *FakeGitHub) nextPage(w http.ResponseWriter, query, id, after string) {
	var page map[string]any
	switch {
	case strings.Contains(query, "... on PullRequestReviewThread"):
		for _, found := range g.issues {
			for _, thread := range g.threadNodes(found) {
				if thread.ID == id {
					page = g.connection(thread.comments, after)
				}
			}
		}
	case strings.Contains(query, "... on PullRequest {"):
		number, _ := strconv.ParseInt(strings.TrimPrefix(id, "PR_"), 10, 64)
		for key, found := range g.issues {
			if key.number != number || !found.pullRequest {
				continue
			}
			if strings.Contains(query, "page: reviews(") {
				page = g.connection(g.reviewNodes(found), after)
			} else {
				page = g.connection(g.threadNodes(found), after)
			}
		}
	}
	if page == nil {
		writeJSON(w, http.StatusOK, map[string]any{"data": nil, "errors": []map[string]string{{"message": "Could not resolve to a node"}}})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"data": map[string]any{"node": map[string]any{"page": page}}})
}

// connection gives the page of nodes that starts after the cursor after. The cursor is the number of nodes before the
// page. The caller must hold the lock.
func (g *FakeGitHub) connection(nodes any, after string) map[string]any {
	list := reflect.ValueOf(nodes)
	start, _ := strconv.Atoi(after)
	end := list.Len()
	if g.graphqlPageSize > 0 {
		end = min(end, start+g.graphqlPageSize)
	}
	return map[string]any{
		"nodes":    list.Slice(start, end).Interface(),
		"pageInfo": map[string]any{"hasNextPage": end < list.Len(), "endCursor": strconv.Itoa(end)},
	}
}

func (g *FakeGitHub) reviewNodes(found *issue) []map[string]any {
	nodes := []map[string]any{}
	for _, review := range found.reviews {
		nodes = append(nodes, map[string]any{
			"id":          fmt.Sprintf("RV_%d", review.ID),
			"state":       review.State,
			"author":      graphqlActor(review.User.Login),
			"commit":      map[string]string{"oid": review.CommitID},
			"submittedAt": submittedAt(review),
		})
	}
	return nodes
}

// threadNode is a review thread with its comments. The caller must hold the lock.
type threadNode struct {
	graphqlThread
	comments []graphqlComment
}

func (g *FakeGitHub) threadNodes(found *issue) []threadNode {
	nodes := []threadNode{}
	for _, root := range found.reviewComments {
		if root.InReplyToID != 0 {
			continue
		}
		thread := threadNode{graphqlThread: graphqlThread{ID: fmt.Sprintf("RT_%d", root.ID), IsResolved: g.resolvedThreads[root.ID], Path: root.Path, Line: root.Line}}
		for _, comment := range found.reviewComments {
			if comment.ID == root.ID || comment.InReplyToID == root.ID {
				thread.comments = append(thread.comments, graphqlComment{comment.ID, graphqlActor(comment.User.Login), comment.Body, comment.CreatedAt, map[string]string{"oid": comment.OriginalCommitID}})
			}
		}
		thread.Comments = g.connection(thread.comments, "")
		nodes = append(nodes, thread)
	}
	return nodes
}

func graphqlActor(login string) map[string]string {
	if bot, ok := strings.CutSuffix(login, "[bot]"); ok {
		return map[string]string{"__typename": "Bot", "login": bot}
	}
	return map[string]string{"__typename": "User", "login": login}
}

func submittedAt(review reviewJSON) any {
	if review.SubmittedAt == "" {
		return nil
	}
	return review.SubmittedAt
}
