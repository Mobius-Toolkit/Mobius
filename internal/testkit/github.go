package testkit

import (
	"bytes"
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// The Apps of the fake GitHub. Both Apps sign with AppPrivateKey.
const (
	AppID                 int64 = 7
	AppSlug                     = "mobius-test"
	AppClientID                 = "Iv23test"
	AppClientSecret             = "client-secret"
	SecondAppID           int64 = 8
	SecondAppSlug               = "mobius-second"
	SecondAppClientID           = "Iv23second"
	SecondAppClientSecret       = "second-client-secret"
)

// AppPrivateKey is a test key with no use outside the tests.
//
//go:embed testdata/app_private_key.pem
var AppPrivateKey string

type githubApp struct {
	id           int64
	slug         string
	clientID     string
	clientSecret string
}

// The manifest conversions create the Apps in this order. The installation id of an App is its index plus 1.
var apps = []githubApp{
	{AppID, AppSlug, AppClientID, AppClientSecret},
	{SecondAppID, SecondAppSlug, SecondAppClientID, SecondAppClientSecret},
}

const botUserID = 41898282

// The ids of the issues count up from this offset, so a number in place of an id finds no issue.
const issueIDOffset = 100_000

// The permissions of an App or an installation with no SetAppPermissions or SetInstallationPermissions.
var defaultPermissions = map[string]string{
	"issues":        "write",
	"pull_requests": "write",
	"contents":      "write",
	"checks":        "write",
	"metadata":      "read",
}

// FakeGitHub is an in-memory GitHub API on an httptest server.
//
// To add an endpoint, add its route in routes, its handler as a method next to the
// handlers of the same area, and its state as a field of FakeGitHub.
type FakeGitHub struct {
	URL string
	key *rsa.PublicKey
	t   testing.TB
	// remotes holds the bare git repository of each repository.
	remotes string

	mu sync.Mutex
	// requestsMu guards requests. It is separate from mu, because a handler can write its response while it holds mu.
	requestsMu sync.Mutex
	requests   []Request
	// Each write is one second after the last, so a `since` filter compares exactly. The unit is seconds after the Unix epoch.
	clock                   int64
	accountTypes            map[string]string
	manifestCodes           map[string]bool
	manifestCodesGiven      int
	appsCreated             int
	secondAppAccounts       map[string]bool
	failedApps              map[int64]bool
	installationReads       int
	appPermissions          map[int64]map[string]string
	installationPermissions map[int64]map[string]string
	userCodes               map[string]grant
	refreshTokens           map[string]grant
	tokens                  map[string]token
	tokenPermissions        map[string]map[string]string
	userTokensGiven         int
	installationTokensGiven int
	installationTokenLife   time.Duration
	repositories            []string
	cloneURLs               map[string]string
	issues                  map[issueKey]*issue
	// The ids of all issues and pull requests are different, as on GitHub.
	lastIssueID int64
	issueKeys   map[int64]issueKey
	// commentsAfterList holds the comments that the next issue list adds after it builds its page.
	commentsAfterList []listedComment
	// afterIssueListReads holds the functions that run once after the next issue list read of a repository.
	afterIssueListReads map[string]func()
	// afterIssueEventsReads holds the functions that run once after the next event list read of an issue. The answer
	// of that read has only the events from before the function runs.
	afterIssueEventsReads map[issueKey]func()
	// The comment ids of all issues are different, as on GitHub.
	lastCommentID int64
	lastReviewID  int64
	// The event ids of all issues are different, as on GitHub.
	lastEventID int64
	// graphqlPageSize is the most nodes in a page of a GraphQL connection, or 0 for no limit.
	graphqlPageSize  int
	pullRequestReads int
	singlePullReads  map[issueKey]int
	repositoryLabels map[labelKey]Label
	labelPatches     []labelKey
	notModified      int
	// polls is the number of issue list requests that a poll of Mobius makes, and eventPolls gives the value of polls at
	// the last write of each kind (see PollOf).
	polls      int
	eventPolls map[string]int
	// The numbers of reads of a comment list of one issue or pull request, and of a comment list of a repository.
	singleCommentReads, repositoryCommentReads int
	failedCloses                               map[issueKey]bool
	failedIssueReads                           map[issueKey]int
	goneIssues                                 map[issueKey]bool
	forbiddenIssues                            map[issueKey]bool
	failedSubIssues                            map[issueKey]bool
	subIssueReads                              map[issueKey]int
	hiddenFromIssueList                        map[issueKey]bool
	hiddenFromSubIssues                        map[issueKey]bool
	failedParents                              map[issueKey]bool
	failedSubIssueAdds                         map[issueKey]bool
	refusedSubIssueAdds                        map[issueKey]bool
	refuseOpenBucketAdds                       bool
	failedComments                             map[issueKey]bool
	lostCommentAnswers                         map[issueKey]bool
	refusedIssueCreates                        int
	failedIssueCreates                         int
	failedIssueCreateTitles                    []string
	lostIssueCreateAnswers                     int
	issueCreateHold                            *hold
	refusedNextComments                        map[issueKey]int
	refusedNextCommentLists                    map[issueKey]int
	refusedCommentLists                        map[issueKey]int
	refusedComments                            map[issueKey]int
	failedCommentUpdates                       map[issueKey]bool
	failedLabels                               map[issueKey]bool
	failedRemoveLabels                         map[issueKey]bool
	refusedLabels                              map[issueKey]int
	botKeptLabels                              map[issueKey]string
	labelWrites                                map[issueKey]int
	reactions                                  map[reactionKey][]storedReaction
	nextReactionID                             int64
	failedReactions                            map[string]bool
	// The ids of the first comments of the resolved review threads.
	resolvedThreads map[int64]bool
	failResolves    bool
	// limitedResolves is true when a resolve of a review thread gives the GraphQL error RATE_LIMITED.
	limitedResolves   bool
	failPullReads     bool
	failReviewReads   bool
	failMarkReady     bool
	failCheckUpdates  bool
	failBodyWrites    bool
	bodyAnswerHold    *hold
	failBlockerWrites bool
	// bodyWrites counts the body writes through the API, for each issue and pull request.
	bodyWrites map[issueKey]int
	// failedCheckUpdates counts the updates of a check run that failCheckUpdates made fail.
	failedCheckUpdates int
	// refusedCommentCalls counts the new comments that refusedComments refused.
	refusedCommentCalls int
	latestRelease       *releaseJSON
	lastAssetID         int64
	releaseAssetFailure int
	releaseHasNoProgram bool
	releaseHasNoBun     bool
	comparedCommits     []string
	closingIssues       map[int][]int
	notPullRequests     map[int]bool
	holds               map[issueKey]*hold
	threadHolds         map[issueKey][]*hold
	mergeHolds          map[issueKey][]*hold
	issueHolds          map[issueKey]*hold
	commentHolds        map[issueKey]*hold
	reviewHolds         map[issueKey]*hold
	pullHolds           map[issueKey]*hold
	// anonymousRateLimited tells if each request of the releases and of the comparisons with no token gets the
	// rate-limit answer.
	anonymousRateLimited bool
	// rateLimited tells if each request gets the rate-limit answer.
	rateLimited bool
	// hangs holds the route patterns whose next request gets no answer. The channel closes when that request waits.
	hangs map[string]chan struct{}
	// networkDown makes the network check fail with a reset connection.
	networkDown bool
	// routeLimits holds the route patterns whose next request gets the rate-limit answer, with the reset time.
	routeLimits map[string]time.Time
	// routeHolds holds the route patterns whose next request waits for the close of the channel. A key of the form
	// "<pattern> <path>" holds only a request to that path.
	routeHolds   map[string]chan struct{}
	pullRequests []pullRequest
	// createdAt holds the creation time of each issue and pull request, in seconds after the Unix epoch.
	createdAt map[issueKey]int64
	behind    map[issueKey]bool
	// pushedHeads holds the head commit of each pull request at the last list of the issues of its repository. A new
	// head sets the update time of the pull request, as a push does on GitHub.
	pushedHeads map[issueKey]string
	// pullRequestsUnlisted tells that the list of the issues has no pull request.
	pullRequestsUnlisted bool
	// mergeRefusals holds the reason that the merge of a pull request gets, for each pull request that refuses a merge.
	mergeRefusals map[issueKey]string
	// autoCloseIssues holds the issue number that a merge of the pull request closes with the caller actor.
	autoCloseIssues map[issueKey]int64
	// mergedHeads holds the head commit of each merged pull request at its merge. A push after the merge does not
	// change it.
	mergedHeads map[issueKey]string
	// mergeCalls, updateBranchCalls and checkRunReads are the numbers of requests to merge a pull request, to update
	// its branch and to list the check runs of a commit.
	mergeCalls, updateBranchCalls, checkRunReads int
	// holdBranchUpdates tells that an update of a branch gives status 202 and waits in heldBranchUpdates for the merge.
	holdBranchUpdates bool
	heldBranchUpdates []issueKey
	updateAnswerHold  *hold
	// branchUpdateRefusal is the status that the next update of the branch of a pull request gives, or 0 when it works.
	branchUpdateRefusal int
	// afterCheckRunRead runs once at the end of the first request for the check runs of a commit after a GraphQL answer
	// gave a review of a pull request. reviewRead tells if such an answer was given.
	afterCheckRunRead func()
	reviewRead        bool
	// lateCheckRun is added at the end of the next request for the check runs of its commit.
	lateCheckRun *checkRun
	// checkRunAfterUpdate is added on the merge commit of the next update of a branch.
	checkRunAfterUpdate *checkRun
	// lateFailure completes a check run and a workflow run with a failure at the end of the next request for the check
	// runs of its commit.
	lateFailure *lateFailure
	// unknownMergeable holds the pull requests whose mergeable GitHub still calculates.
	unknownMergeable map[issueKey]bool
	// The id of a check run is its index plus 1.
	checkRuns    []checkRun
	annotations  map[int64][]annotationJSON
	checkRunApps map[int64]string
	jobLogs      map[int64]string
	// The id of a workflow run is its index plus 1.
	workflowRuns     []workflowRun
	workflowJobs     []workflowJob
	workflowStates   map[workflowKey]string
	workflowNotFound map[workflowKey]bool
	// rerunRefusal is the status that each re-run of a workflow run gives, or 0 when it works.
	rerunRefusal int
	// rerunFailedJobsRefusal is the status that only the re-run of the failed jobs gives, or 0 when it works.
	rerunFailedJobsRefusal int
	// rerunRefusalOnce is the status that the next re-run of a workflow run gives, or 0 when it works.
	rerunRefusalOnce int
	// rerunRequests is the number of the requests to run the failed jobs again.
	rerunRequests int
	// cancelRefusal is the status that the cancel of a workflow run gives, or 0 when it works.
	cancelRefusal int
	// cancelRequests is the number of the requests to cancel a workflow run.
	cancelRequests int
	// runListRefusal is the status that the list of workflow runs gives, or 0 when it works.
	runListRefusal int
	// runListReads is the number of the reads of the list of workflow runs.
	runListReads int
	// jobListRefusal is the status that the list of the jobs of a run attempt gives, or 0 when it works.
	jobListRefusal int
	// jobLogRefusal is the status that the link to a job log gives, or 0 when it works.
	jobLogRefusal int
	// jobLogDownloadRefusal is the status that the download of a job log gives, or 0 when it works.
	jobLogDownloadRefusal int
	// closeRefusal is the status that the close of an issue gives, or 0 when it works.
	closeRefusal int
	// replyRefusal is the status that a reply in a review thread gives, or 0 when it works.
	replyRefusal int
	// lostReplyAnswers is true when a reply in a review thread works but gives the status 500.
	lostReplyAnswers bool
	// reviewFailure is the status that the next reviewFailures review writes give.
	reviewFailure, reviewFailures int
	// assets holds the files of the attachments by id. signedURLs holds the signed URLs that body_html gave by their
	// token, and signedLife is the time that a new signed URL works.
	assets                                   map[string]asset
	signedURLs                               map[string]signedURL
	signedLife                               time.Duration
	expiredAssetReads, assetReads, htmlReads int
	// htmlFailure and assetFailure are the statuses that a read with body_html and a request of a signed URL give. 0 gives
	// no failure.
	htmlFailure, assetFailure int
}

// A grant is a user code or a refresh token: the login of the user and the App index.
type grant struct {
	login string
	app   int
}

type token struct {
	// The login of the user, or the bot login of the App for an installation token.
	login        string
	app          int
	installation bool
	expires      time.Time
}

// NewFakeGitHub starts a fake GitHub with no accounts and no repositories.
func NewFakeGitHub(t testing.TB) *FakeGitHub {
	t.Helper()
	block, _ := pem.Decode([]byte(AppPrivateKey))
	key, err := x509.ParsePKCS1PrivateKey(block.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	g := &FakeGitHub{
		key:                     &key.PublicKey,
		t:                       t,
		remotes:                 t.TempDir(),
		clock:                   time.Now().Unix(),
		accountTypes:            map[string]string{},
		manifestCodes:           map[string]bool{},
		secondAppAccounts:       map[string]bool{},
		failedApps:              map[int64]bool{},
		bodyWrites:              map[issueKey]int{},
		appPermissions:          map[int64]map[string]string{},
		installationPermissions: map[int64]map[string]string{},
		userCodes:               map[string]grant{},
		refreshTokens:           map[string]grant{},
		tokens:                  map[string]token{},
		tokenPermissions:        map[string]map[string]string{},
		installationTokenLife:   time.Hour,
		issues:                  map[issueKey]*issue{},
		lastIssueID:             issueIDOffset,
		issueKeys:               map[int64]issueKey{},
		repositoryLabels:        map[labelKey]Label{},
		reactions:               map[reactionKey][]storedReaction{},
		failedReactions:         map[string]bool{},
		resolvedThreads:         map[int64]bool{},
		failedCloses:            map[issueKey]bool{},
		eventPolls:              map[string]int{},
		failedIssueReads:        map[issueKey]int{},
		goneIssues:              map[issueKey]bool{},
		forbiddenIssues:         map[issueKey]bool{},
		failedSubIssues:         map[issueKey]bool{},
		subIssueReads:           map[issueKey]int{},
		hiddenFromIssueList:     map[issueKey]bool{},
		hiddenFromSubIssues:     map[issueKey]bool{},
		failedParents:           map[issueKey]bool{},
		failedSubIssueAdds:      map[issueKey]bool{},
		refusedSubIssueAdds:     map[issueKey]bool{},
		failedComments:          map[issueKey]bool{},
		lostCommentAnswers:      map[issueKey]bool{},
		refusedNextComments:     map[issueKey]int{},
		refusedNextCommentLists: map[issueKey]int{},
		refusedCommentLists:     map[issueKey]int{},
		refusedComments:         map[issueKey]int{},
		failedCommentUpdates:    map[issueKey]bool{},
		failedLabels:            map[issueKey]bool{},
		failedRemoveLabels:      map[issueKey]bool{},
		refusedLabels:           map[issueKey]int{},
		botKeptLabels:           map[issueKey]string{},
		labelWrites:             map[issueKey]int{},
		holds:                   map[issueKey]*hold{},
		threadHolds:             map[issueKey][]*hold{},
		mergeHolds:              map[issueKey][]*hold{},
		issueHolds:              map[issueKey]*hold{},
		commentHolds:            map[issueKey]*hold{},
		reviewHolds:             map[issueKey]*hold{},
		pullHolds:               map[issueKey]*hold{},
		hangs:                   map[string]chan struct{}{},
		routeHolds:              map[string]chan struct{}{},
		routeLimits:             map[string]time.Time{},
		createdAt:               map[issueKey]int64{},
		behind:                  map[issueKey]bool{},
		pushedHeads:             map[issueKey]string{},
		mergeRefusals:           map[issueKey]string{},
		mergedHeads:             map[issueKey]string{},
		unknownMergeable:        map[issueKey]bool{},
		singlePullReads:         map[issueKey]int{},
		annotations:             map[int64][]annotationJSON{},
		cloneURLs:               map[string]string{},
		checkRunApps:            map[int64]string{},
		jobLogs:                 map[int64]string{},
		workflowStates:          map[workflowKey]string{},
		workflowNotFound:        map[workflowKey]bool{},
		afterIssueListReads:     map[string]func(){},
		afterIssueEventsReads:   map[issueKey]func(){},
		assets:                  map[string]asset{},
		signedURLs:              map[string]signedURL{},
		signedLife:              signedURLLife,
	}
	server := httptest.NewServer(g.logging(g.singleItems(g.hanging(g.routes()))))
	t.Cleanup(server.Close)
	g.URL = server.URL
	return g
}

func (g *FakeGitHub) routes() *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /zen", g.zen)
	mux.HandleFunc("GET /users/{name}", g.getAccount)
	mux.HandleFunc("POST /settings/apps/new", g.newApp)
	mux.HandleFunc("POST /organizations/{org}/settings/apps/new", g.newApp)
	mux.HandleFunc("POST /app-manifests/{code}/conversions", g.convertManifest)
	mux.HandleFunc("POST /login/oauth/access_token", g.exchangeCode)
	mux.HandleFunc("GET /user", g.getUser)
	mux.HandleFunc("GET /app", g.getApp)
	mux.HandleFunc("GET /app/installations", g.listInstallations)
	mux.HandleFunc("POST /app/installations/{id}/access_tokens", g.createInstallationToken)
	mux.HandleFunc("GET /installation/repositories", g.listInstallationRepositories)
	mux.HandleFunc("GET /search/issues", g.withToken(g.searchIssues))
	mux.HandleFunc("GET /repos/{owner}/{repo}/issues", g.withToken(g.listIssues))
	mux.HandleFunc("POST /repos/{owner}/{repo}/issues", g.withToken(g.createIssue))
	mux.HandleFunc("GET /repos/{owner}/{repo}/issues/{number}", g.withToken(g.getIssue))
	mux.HandleFunc("PATCH /repos/{owner}/{repo}/issues/{number}", g.withToken(g.closeIssue))
	mux.HandleFunc("GET /repos/{owner}/{repo}/issues/{number}/sub_issues", g.withToken(g.subIssues))
	mux.HandleFunc("POST /repos/{owner}/{repo}/issues/{number}/sub_issues", g.withToken(g.addSubIssue))
	mux.HandleFunc("DELETE /repos/{owner}/{repo}/issues/{number}/sub_issue", g.withToken(g.removeSubIssue))
	mux.HandleFunc("GET /repos/{owner}/{repo}/issues/{number}/parent", g.withToken(g.parent))
	mux.HandleFunc("GET /repos/{owner}/{repo}/issues/{number}/dependencies/blocked_by", g.withToken(g.blockedBy))
	mux.HandleFunc("POST /repos/{owner}/{repo}/issues/{number}/dependencies/blocked_by", g.withToken(g.addBlockedBy))
	mux.HandleFunc("DELETE /repos/{owner}/{repo}/issues/{number}/dependencies/blocked_by/{issue_id}", g.withToken(g.removeBlockedBy))
	mux.HandleFunc("GET /repos/{owner}/{repo}/issues/{number}/events", g.withToken(g.issueEvents))
	mux.HandleFunc("GET /repos/{owner}/{repo}/issues/comments", g.withToken(g.repositoryIssueComments))
	mux.HandleFunc("GET /repos/{owner}/{repo}/issues/{number}/comments", g.withToken(g.issueComments))
	mux.HandleFunc("POST /repos/{owner}/{repo}/issues/{number}/comments", g.withToken(g.addComment))
	mux.HandleFunc("PATCH /repos/{owner}/{repo}/issues/comments/{id}", g.withToken(g.updateComment))
	mux.HandleFunc("POST /repos/{owner}/{repo}/issues/comments/{id}/reactions", g.withToken(g.addIssueCommentReaction))
	mux.HandleFunc("GET /repos/{owner}/{repo}/issues/comments/{id}/reactions", g.withToken(g.listIssueCommentReactions))
	mux.HandleFunc("DELETE /repos/{owner}/{repo}/issues/comments/{id}/reactions/{reaction}", g.withToken(g.deleteIssueCommentReaction))
	mux.HandleFunc("POST /repos/{owner}/{repo}/issues/{number}/labels", g.withToken(g.addLabels))
	mux.HandleFunc("DELETE /repos/{owner}/{repo}/issues/{number}/labels/{name}", g.withToken(g.removeLabel))
	mux.HandleFunc("GET /repos/{owner}/{repo}/labels", g.withToken(g.listRepositoryLabels))
	mux.HandleFunc("POST /repos/{owner}/{repo}/labels", g.withToken(g.createRepositoryLabel))
	mux.HandleFunc("PATCH /repos/{owner}/{repo}/labels/{name}", g.withToken(g.updateRepositoryLabel))
	mux.HandleFunc("POST /repos/{owner}/{repo}/pulls", g.withToken(g.createPullRequest))
	mux.HandleFunc("GET /repos/{owner}/{repo}/git/ref/heads/{branch...}", g.withToken(g.getBranchRef))
	mux.HandleFunc("GET /repos/{owner}/{repo}/pulls/{number}", g.withToken(g.getPullRequest))
	mux.HandleFunc("PATCH /repos/{owner}/{repo}/pulls/{number}", g.withToken(g.closeIssue))
	mux.HandleFunc("PUT /repos/{owner}/{repo}/pulls/{number}/merge", g.withToken(g.mergePullRequest))
	mux.HandleFunc("PUT /repos/{owner}/{repo}/pulls/{number}/update-branch", g.withToken(g.updatePullRequestBranch))
	mux.HandleFunc("GET /repos/{owner}/{repo}/pulls/{number}/reviews", g.withToken(g.reviews))
	mux.HandleFunc("POST /repos/{owner}/{repo}/pulls/{number}/reviews", g.withToken(g.submitReview))
	mux.HandleFunc("GET /repos/{owner}/{repo}/pulls/comments", g.withToken(g.repositoryReviewComments))
	mux.HandleFunc("GET /repos/{owner}/{repo}/pulls/{number}/comments", g.withToken(g.reviewComments))
	mux.HandleFunc("GET /signed/{id}/{rest...}", g.signedAsset)
	mux.HandleFunc("POST /repos/{owner}/{repo}/pulls/{number}/comments", g.withToken(g.replyToReviewComment))
	mux.HandleFunc("POST /repos/{owner}/{repo}/pulls/{number}/comments/{id}/replies", g.withToken(g.replyToReviewComment))
	mux.HandleFunc("POST /repos/{owner}/{repo}/pulls/comments/{id}/reactions", g.withToken(g.addReviewCommentReaction))
	mux.HandleFunc("GET /repos/{owner}/{repo}/pulls/comments/{id}/reactions", g.withToken(g.listReviewCommentReactions))
	mux.HandleFunc("DELETE /repos/{owner}/{repo}/pulls/comments/{id}/reactions/{reaction}", g.withToken(g.deleteReviewCommentReaction))
	mux.HandleFunc("POST /graphql", g.withToken(g.graphql))
	mux.HandleFunc("POST /repos/{owner}/{repo}/check-runs", g.withToken(g.createCheckRun))
	mux.HandleFunc("PATCH /repos/{owner}/{repo}/check-runs/{id}", g.withToken(g.updateCheckRun))
	mux.HandleFunc("GET /repos/{owner}/{repo}/check-runs/{id}/annotations", g.withToken(g.checkRunAnnotations))
	mux.HandleFunc("GET /repos/{owner}/{repo}/commits/{sha}", g.withToken(g.getCommit))
	mux.HandleFunc("GET /repos/{owner}/{repo}/pulls/{number}/files", g.withToken(g.pullRequestFiles))
	mux.HandleFunc("GET /repos/{owner}/{repo}/commits/{sha}/check-runs", g.withToken(g.commitCheckRuns))
	mux.HandleFunc("GET /repos/{owner}/{repo}/actions/runs", g.withToken(g.listWorkflowRuns))
	mux.HandleFunc("GET /repos/{owner}/{repo}/actions/runs/{id}", g.withToken(g.getWorkflowRun))
	mux.HandleFunc("GET /repos/{owner}/{repo}/actions/workflows/{id}", g.withToken(g.getWorkflow))
	mux.HandleFunc("GET /repos/{owner}/{repo}/actions/runs/{id}/jobs", g.withToken(g.listWorkflowJobs))
	mux.HandleFunc("GET /repos/{owner}/{repo}/actions/runs/{id}/attempts/{attempt}/jobs", g.withToken(g.listWorkflowJobsAttempt))
	mux.HandleFunc("POST /repos/{owner}/{repo}/actions/runs/{id}/cancel", g.withToken(g.cancelWorkflow))
	mux.HandleFunc("POST /repos/{owner}/{repo}/actions/runs/{id}/rerun", g.withToken(g.rerunWorkflow))
	mux.HandleFunc("POST /repos/{owner}/{repo}/actions/runs/{id}/rerun-failed-jobs", g.withToken(g.rerunFailedJobs))
	mux.HandleFunc("GET /repos/{owner}/{repo}/actions/jobs/{id}/logs", g.withToken(g.jobLogLink))
	mux.HandleFunc("GET /job-logs/{id}", g.jobLog)
	mux.HandleFunc("GET /repos/{owner}/{repo}/releases/latest", g.getLatestRelease)
	mux.HandleFunc("GET /repos/{owner}/{repo}/compare/{basehead}", g.compare)
	mux.HandleFunc("GET /repos/{owner}/{repo}/releases/assets/{id}", g.releaseAsset)
	mux.HandleFunc("GET /release-storage/{id}", g.releaseStorage)
	return mux
}

// HangNext makes the next request to the route pattern, for example "POST /repos/{owner}/{repo}/pulls", wait until the
// request ends. The returned channel closes when that request waits.
func (g *FakeGitHub) HangNext(pattern string) (hung <-chan struct{}) {
	g.mu.Lock()
	defer g.mu.Unlock()
	waiting := make(chan struct{})
	g.hangs[pattern] = waiting
	return waiting
}

// RateLimitNext makes the next request to the route pattern get the rate-limit answer of GitHub, with reset as the
// time of the reset of the limit.
func (g *FakeGitHub) RateLimitNext(pattern string, reset time.Time) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.routeLimits[pattern] = reset
}

// HoldNext makes the next request to the route pattern wait until the returned function is called.
func (g *FakeGitHub) HoldNext(pattern string) (release func()) {
	g.mu.Lock()
	defer g.mu.Unlock()
	hold := make(chan struct{})
	g.routeHolds[pattern] = hold
	release = sync.OnceFunc(func() { close(hold) })
	g.t.Cleanup(release)
	return release
}

// HoldNextOf makes the next request to the route pattern with the URL path path wait until the returned function is
// called. A request to another path of the route passes.
func (g *FakeGitHub) HoldNextOf(pattern, path string) (release func()) {
	return g.HoldNext(pattern + " " + path)
}

// Request is a request that the fake GitHub got, with the status of its response. The status is 0 while the request has
// no answer.
type Request struct {
	Method    string
	Path      string
	Query     string
	UserAgent string
	Status    int
	Time      time.Time
}

// Requests gives a copy of the log of the requests that the fake GitHub got, the oldest first.
func (g *FakeGitHub) Requests() []Request {
	g.requestsMu.Lock()
	defer g.requestsMu.Unlock()
	return slices.Clone(g.requests)
}

// statusRecorder writes the status of a response to its entry of the request log.
type statusRecorder struct {
	http.ResponseWriter
	g     *FakeGitHub
	index int
}

func (s *statusRecorder) WriteHeader(status int) {
	s.g.requestsMu.Lock()
	s.g.requests[s.index].Status = status
	s.g.requestsMu.Unlock()
	s.ResponseWriter.WriteHeader(status)
}

func (s *statusRecorder) Unwrap() http.ResponseWriter {
	return s.ResponseWriter
}

func (g *FakeGitHub) logging(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		g.requestsMu.Lock()
		g.requests = append(g.requests, Request{Method: r.Method, Path: r.URL.Path, Query: r.URL.RawQuery, UserAgent: r.UserAgent(), Time: time.Now()})
		index := len(g.requests) - 1
		g.requestsMu.Unlock()
		next.ServeHTTP(&statusRecorder{ResponseWriter: w, g: g, index: index}, r)
		g.requestsMu.Lock()
		if g.requests[index].Status == 0 {
			g.requests[index].Status = http.StatusOK
		}
		g.requestsMu.Unlock()
	})
}

// zen answers the call that checks the network. While SetNetworkDown is on, it resets the connection, as a lost network
// does.
func (g *FakeGitHub) zen(w http.ResponseWriter, _ *http.Request) {
	g.mu.Lock()
	down := g.networkDown
	g.mu.Unlock()
	if down {
		resetConnection(w)
		return
	}
	_, _ = io.WriteString(w, "Keep it logically awesome.")
}

// SetNetworkDown makes the call of Mobius that checks the network fail with a reset connection while down is true.
func (g *FakeGitHub) SetNetworkDown(down bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.networkDown = down
}

func (g *FakeGitHub) hanging(mux *http.ServeMux) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, pattern := mux.Handler(r)
		g.mu.Lock()
		limited := g.rateLimited
		hang := g.hangs[pattern]
		delete(g.hangs, pattern)
		pathKey := pattern + " " + r.URL.Path
		routeHold := g.routeHolds[pathKey]
		if routeHold != nil {
			delete(g.routeHolds, pathKey)
		} else {
			routeHold = g.routeHolds[pattern]
			delete(g.routeHolds, pattern)
		}
		reset, routeLimited := g.routeLimits[pattern]
		delete(g.routeLimits, pattern)
		g.mu.Unlock()
		if limited || routeLimited {
			var resetHeader string
			if routeLimited {
				resetHeader = strconv.FormatInt(reset.Unix(), 10)
			}
			writeRateLimited(w, "installation ID 1", resetHeader)
			return
		}
		if routeHold != nil {
			select {
			case <-routeHold:
			case <-r.Context().Done():
				return
			}
		}
		if hang != nil {
			close(hang)
			// The server sees the end of the connection only after the handler reads the whole body.
			_, _ = io.Copy(io.Discard, r.Body)
			<-r.Context().Done()
			return
		}
		serveWithETag(mux, w, r)
	})
}

// etagWriter gives each 200 answer of a GET request an ETag that is a hash of the body. A handler that sets its own
// ETag, and an answer with another status, pass unchanged.
type etagWriter struct {
	http.ResponseWriter
	started bool
	direct  bool
	body    bytes.Buffer
}

func (e *etagWriter) WriteHeader(status int) {
	if e.started {
		return
	}
	e.started = true
	if status != http.StatusOK || e.Header().Get("ETag") != "" {
		e.direct = true
		e.ResponseWriter.WriteHeader(status)
	}
}

func (e *etagWriter) Write(data []byte) (int, error) {
	e.WriteHeader(http.StatusOK)
	if e.direct {
		return e.ResponseWriter.Write(data)
	}
	return e.body.Write(data)
}

func (e *etagWriter) Unwrap() http.ResponseWriter {
	return e.ResponseWriter
}

// serveWithETag answers 304 with no body when If-None-Match of a GET request has the ETag of the answer.
func serveWithETag(handler http.Handler, w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		handler.ServeHTTP(w, r)
		return
	}
	recorder := &etagWriter{ResponseWriter: w}
	handler.ServeHTTP(recorder, r)
	recorder.WriteHeader(http.StatusOK)
	if recorder.direct {
		return
	}
	sum := sha256.Sum256(recorder.body.Bytes())
	etag := fmt.Sprintf(`"%x"`, sum[:8])
	w.Header().Set("ETag", etag)
	if r.Header.Get("If-None-Match") == etag {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(recorder.body.Bytes())
}

func writeRateLimited(w http.ResponseWriter, subject, reset string) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("X-RateLimit-Remaining", "0")
	if reset != "" {
		w.Header().Set("X-RateLimit-Reset", reset)
	}
	w.WriteHeader(http.StatusForbidden)
	_, _ = io.WriteString(w, `{"message": "API rate limit exceeded for `+subject+`."}`)
}

// SetAnonymousRateLimited makes each request for the latest release or for a comparison of commits of
// Mobius-Toolkit/Mobius with no Authorization header get the rate-limit answer of GitHub for calls with no token,
// while limited is true.
func (g *FakeGitHub) SetAnonymousRateLimited(limited bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.anonymousRateLimited = limited
}

// refuseAnonymous gives true after it wrote the rate-limit answer for a request with no token.
func (g *FakeGitHub) refuseAnonymous(w http.ResponseWriter, r *http.Request) bool {
	if !g.anonymousRateLimited || r.Header.Get("Authorization") != "" {
		return false
	}
	reset := strconv.FormatInt(time.Now().Add(time.Hour).Unix(), 10)
	writeRateLimited(w, "127.0.0.1", reset)
	return true
}

// SetRateLimited makes each request get the rate-limit answer of GitHub while limited is true. The answer has no
// X-RateLimit-Reset header, so the client of go-github does not refuse later requests on its own.
func (g *FakeGitHub) SetRateLimited(limited bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.rateLimited = limited
}

// Now gives the time of the last write.
func (g *FakeGitHub) Now() time.Time {
	g.mu.Lock()
	defer g.mu.Unlock()
	return time.Unix(g.clock, 0)
}

// tick gives the time of a new write. A write is never older than the wall clock, because the engine compares the time
// of an event with times that it wrote itself.
func (g *FakeGitHub) tick() int64 {
	g.clock = max(g.clock+1, time.Now().Unix()+1)
	return g.clock
}

func timestamp(seconds int64) string {
	return time.Unix(seconds, 0).UTC().Format(time.RFC3339)
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func message(w http.ResponseWriter, status int, text string) {
	writeJSON(w, status, map[string]string{"message": text})
}

func notFound(w http.ResponseWriter) {
	message(w, http.StatusNotFound, "Not Found")
}

func badCredentials(w http.ResponseWriter) {
	message(w, http.StatusUnauthorized, "Bad credentials")
}

// decode refuses a body with an unknown field, so a request with a field that the fake does not know fails.
func decode(w http.ResponseWriter, r *http.Request, body any) bool {
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(body); err != nil {
		message(w, http.StatusBadRequest, err.Error())
		return false
	}
	return true
}

// credential gives the token of the Authorization header: the scheme is "token" or "Bearer" in any case.
func credential(r *http.Request) string {
	scheme, value, _ := strings.Cut(r.Header.Get("Authorization"), " ")
	if strings.EqualFold(scheme, "token") || strings.EqualFold(scheme, "bearer") {
		return value
	}
	return ""
}

// validToken gives the installation or user token of r, when GitHub accepts it.
func (g *FakeGitHub) validToken(r *http.Request) (token, bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	found, ok := g.tokens[credential(r)]
	return found, ok && time.Now().Before(found.expires)
}

func (g *FakeGitHub) withToken(handler http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if _, ok := g.validToken(r); !ok {
			badCredentials(w)
			return
		}
		handler(w, r)
	}
}

// signer gives the App index of the JSON Web Token of r. GitHub accepts the token when
// the App key signed it with RS256, its `exp` is in the future, and its `iss` is the App id.
func (g *FakeGitHub) signer(r *http.Request) (int, bool) {
	parts := strings.Split(credential(r), ".")
	if len(parts) != 3 {
		return 0, false
	}
	signature, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return 0, false
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if rsa.VerifyPKCS1v15(g.key, crypto.SHA256, digest[:], signature) != nil {
		return 0, false
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return 0, false
	}
	var claims struct {
		Issuer  json.Number `json:"iss"`
		Expires int64       `json:"exp"`
	}
	if json.Unmarshal(payload, &claims) != nil || time.Now().Unix() >= claims.Expires {
		return 0, false
	}
	for index, app := range apps {
		if string(claims.Issuer) == strconv.FormatInt(app.id, 10) {
			return index, true
		}
	}
	return 0, false
}

// page gives the page of items that the `page` and `per_page` parameters select, and
// sets the Link header of the next page, as GitHub does.
func page[T any](w http.ResponseWriter, r *http.Request, items []T) []T {
	query := r.URL.Query()
	size, err := strconv.Atoi(query.Get("per_page"))
	if err != nil {
		size = 30
	}
	number, err := strconv.Atoi(query.Get("page"))
	if err != nil {
		number = 1
	}
	start := min((number-1)*size, len(items))
	end := min(start+size, len(items))
	if end < len(items) {
		query.Set("page", strconv.Itoa(number+1))
		query.Set("per_page", strconv.Itoa(size))
		w.Header().Set("Link", fmt.Sprintf(`<http://%s%s?%s>; rel="next"`, r.Host, r.URL.Path, query.Encode()))
	}
	return append([]T{}, items[start:end]...)
}

// resetConnection closes the connection of the request with a TCP reset, so the client gets "connection reset by peer".
func resetConnection(w http.ResponseWriter) {
	conn, _, err := http.NewResponseController(w).Hijack()
	if err != nil {
		return
	}
	if tcp, ok := conn.(*net.TCPConn); ok {
		_ = tcp.SetLinger(0)
	}
	_ = conn.Close()
}
