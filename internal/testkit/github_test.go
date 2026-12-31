package testkit

import (
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/bradleyfalzon/ghinstallation/v2"
)

// appJWT gives a JSON Web Token of the App appID, signed with the App key.
func appJWT(t *testing.T, appID int64, expires time.Time) string {
	t.Helper()
	block, _ := pem.Decode([]byte(AppPrivateKey))
	key, err := x509.ParsePKCS1PrivateKey(block.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	header := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256","typ":"JWT"}`))
	claims := base64.RawURLEncoding.EncodeToString(fmt.Appendf(nil, `{"iss":%d,"exp":%d}`, appID, expires.Unix()))
	digest := sha256.Sum256([]byte(header + "." + claims))
	signature, err := rsa.SignPKCS1v15(nil, key, crypto.SHA256, digest[:])
	if err != nil {
		t.Fatal(err)
	}
	return header + "." + claims + "." + base64.RawURLEncoding.EncodeToString(signature)
}

type result struct {
	StatusCode int
	Header     http.Header
}

// send sends the request with token and body, and decodes the JSON response into response when it is not nil.
func send(t *testing.T, method, url, token, body string, response any) result {
	t.Helper()
	request, err := http.NewRequest(method, url, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	if token != "" {
		request.Header.Set("Authorization", "Bearer "+token)
	}
	reply, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = reply.Body.Close() }()
	text, err := io.ReadAll(reply.Body)
	if err != nil {
		t.Fatal(err)
	}
	if response != nil {
		if err := json.Unmarshal(text, response); err != nil {
			t.Fatalf("%s %s: %v: %s", method, url, err, text)
		}
	}
	return result{reply.StatusCode, reply.Header}
}

func installationToken(t *testing.T, github *FakeGitHub) string {
	t.Helper()
	var response struct {
		Token string `json:"token"`
	}
	send(t, http.MethodPost, github.URL+"/app/installations/1/access_tokens", appJWT(t, AppID, time.Now().Add(time.Minute)), "", &response)
	return response.Token
}

func TestGhinstallationGetsAnInstallationTokenAndTheRepositoriesOfItsApp(t *testing.T) {
	github := NewFakeGitHub(t)
	github.InstallSecondApp("other")
	github.AddRepository("owner/shop")
	github.AddRepository("other/garden")
	github.AddRepository("owner/cafe")
	var names [][]string
	for installation, appID := range []int64{AppID, SecondAppID} {
		transport, err := ghinstallation.New(http.DefaultTransport, appID, int64(installation+1), []byte(AppPrivateKey))
		if err != nil {
			t.Fatal(err)
		}
		transport.BaseURL = github.URL
		response, err := (&http.Client{Transport: transport}).Get(github.URL + "/installation/repositories")
		if err != nil {
			t.Fatal(err)
		}
		var list struct {
			Repositories []struct {
				FullName string `json:"full_name"`
			} `json:"repositories"`
		}
		err = json.NewDecoder(response.Body).Decode(&list)
		_ = response.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		var appNames []string
		for _, repository := range list.Repositories {
			appNames = append(appNames, repository.FullName)
		}
		names = append(names, appNames)
		expires, _, err := transport.Expiry()
		if err != nil || expires.Before(time.Now().Add(59*time.Minute)) {
			t.Errorf("expiry = %v, %v", expires, err)
		}
	}

	want := [][]string{{"owner/shop", "owner/cafe"}, {"other/garden"}}
	if !reflect.DeepEqual(names, want) {
		t.Errorf("repositories = %v", names)
	}
}

func TestAnExpiredInstallationTokenIsRefused(t *testing.T) {
	github := NewFakeGitHub(t)
	github.AddRepository("owner/shop")
	github.SetInstallationTokenLife(0)

	response := send(t, http.MethodGet, github.URL+"/installation/repositories", installationToken(t, github), "", nil)

	if response.StatusCode != http.StatusUnauthorized {
		t.Errorf("status = %d", response.StatusCode)
	}
}

func TestAnAppTokenNeedsTheAppKeyAndAnExpiryInTheFuture(t *testing.T) {
	github := NewFakeGitHub(t)
	github.SetAppPermissions(SecondAppID, map[string]string{"issues": "read"})
	type app struct {
		ID          int64             `json:"id"`
		Slug        string            `json:"slug"`
		Permissions map[string]string `json:"permissions"`
	}
	var first, second app

	send(t, http.MethodGet, github.URL+"/app", appJWT(t, AppID, time.Now().Add(time.Minute)), "", &first)
	send(t, http.MethodGet, github.URL+"/app", appJWT(t, SecondAppID, time.Now().Add(time.Minute)), "", &second)

	if first.ID != AppID || first.Slug != AppSlug || !reflect.DeepEqual(first.Permissions, defaultPermissions) {
		t.Errorf("first app = %+v", first)
	}
	if second.ID != SecondAppID || !reflect.DeepEqual(second.Permissions, map[string]string{"issues": "read"}) {
		t.Errorf("second app = %+v", second)
	}
	for _, token := range []string{"", "ghs_1", appJWT(t, AppID, time.Now().Add(-time.Second))} {
		if response := send(t, http.MethodGet, github.URL+"/app", token, "", nil); response.StatusCode != http.StatusUnauthorized {
			t.Errorf("status with %q = %d", token, response.StatusCode)
		}
	}
}

func TestTheManifestConversionsCreateTheAppsInOrderAndUseEachCodeOneTime(t *testing.T) {
	github := NewFakeGitHub(t)
	github.AddManifestCode("first-code")
	github.AddManifestCode("second-code")
	var app struct {
		ID           int64  `json:"id"`
		Slug         string `json:"slug"`
		PEM          string `json:"pem"`
		ClientID     string `json:"client_id"`
		ClientSecret string `json:"client_secret"`
	}

	send(t, http.MethodPost, github.URL+"/app-manifests/first-code/conversions", "", "", &app)
	if app.ID != AppID || app.Slug != AppSlug || app.PEM != AppPrivateKey || app.ClientID != AppClientID || app.ClientSecret != AppClientSecret {
		t.Errorf("first app = %+v", app)
	}
	send(t, http.MethodPost, github.URL+"/app-manifests/second-code/conversions", "", "", &app)
	if app.ID != SecondAppID || app.Slug != SecondAppSlug {
		t.Errorf("second app = %+v", app)
	}
	if response := send(t, http.MethodPost, github.URL+"/app-manifests/first-code/conversions", "", "", nil); response.StatusCode != http.StatusNotFound {
		t.Errorf("status = %d", response.StatusCode)
	}
}

type exchangeResponse struct {
	AccessToken  string `json:"access_token"`
	ExpiresIn    int    `json:"expires_in"`
	RefreshToken string `json:"refresh_token"`
	Error        string `json:"error"`
}

func exchange(t *testing.T, github *FakeGitHub, body string) exchangeResponse {
	t.Helper()
	var response exchangeResponse
	send(t, http.MethodPost, github.URL+"/login/oauth/access_token", "", body, &response)
	return response
}

func TestAUserCodeGivesAUserTokenAndARefreshTokenGivesANewOne(t *testing.T) {
	github := NewFakeGitHub(t)
	github.AddUserCode(AppID, "user-code", "owner")
	github.AddUserCode(SecondAppID, "second-code", "owner")
	credentials := fmt.Sprintf(`"client_id": %q, "client_secret": %q`, AppClientID, AppClientSecret)

	first := exchange(t, github, `{`+credentials+`, "code": "user-code"}`)
	if first != (exchangeResponse{AccessToken: "ghu_1", ExpiresIn: 28800, RefreshToken: "ghr_1"}) {
		t.Errorf("first = %+v", first)
	}
	var user struct {
		Login string `json:"login"`
	}
	send(t, http.MethodGet, github.URL+"/user", "ghu_1", "", &user)
	if user.Login != "owner" {
		t.Errorf("user = %+v", user)
	}

	if again := exchange(t, github, `{`+credentials+`, "code": "user-code"}`); again.Error != "bad_verification_code" {
		t.Errorf("same code = %+v", again)
	}
	if other := exchange(t, github, `{`+credentials+`, "code": "second-code"}`); other.Error != "bad_verification_code" {
		t.Errorf("code of the second App = %+v", other)
	}
	refreshed := exchange(t, github, `{`+credentials+`, "grant_type": "refresh_token", "refresh_token": "ghr_1"}`)
	if refreshed.AccessToken != "ghu_2" || refreshed.RefreshToken != "ghr_2" {
		t.Errorf("refreshed = %+v", refreshed)
	}
	if again := exchange(t, github, `{`+credentials+`, "grant_type": "refresh_token", "refresh_token": "ghr_1"}`); again.Error != "bad_refresh_token" {
		t.Errorf("same refresh token = %+v", again)
	}
	if wrong := exchange(t, github, `{"client_id": "Iv23test", "client_secret": "wrong", "code": "second-code"}`); wrong.Error != "incorrect_client_credentials" {
		t.Errorf("wrong secret = %+v", wrong)
	}
}

func TestTheInstallationHasTheAccountOfTheFirstRepositoryAndCanFail(t *testing.T) {
	github := NewFakeGitHub(t)
	github.AddAccount("acme", "Organization")
	github.AddRepository("acme/shop")
	github.SetInstallationPermissions(AppID, map[string]string{"workflows": "write"})
	token := appJWT(t, AppID, time.Now().Add(time.Minute))
	var installations []struct {
		ID          int64             `json:"id"`
		Account     map[string]string `json:"account"`
		Permissions map[string]string `json:"permissions"`
	}

	send(t, http.MethodGet, github.URL+"/app/installations", token, "", &installations)
	if len(installations) != 1 || installations[0].ID != 1 ||
		!reflect.DeepEqual(installations[0].Account, map[string]string{"login": "acme", "type": "Organization"}) ||
		!reflect.DeepEqual(installations[0].Permissions, map[string]string{"workflows": "write"}) {
		t.Errorf("installations = %+v", installations)
	}
	send(t, http.MethodGet, github.URL+"/app/installations", appJWT(t, SecondAppID, time.Now().Add(time.Minute)), "", &installations)
	if len(installations) != 0 {
		t.Errorf("installations of the second App = %+v", installations)
	}

	github.FailInstallations(AppID, true)

	if response := send(t, http.MethodGet, github.URL+"/app/installations", token, "", nil); response.StatusCode != http.StatusInternalServerError {
		t.Errorf("status = %d", response.StatusCode)
	}
}

func TestTheAccountsAreTheAddedAccountsAndTheAppBots(t *testing.T) {
	github := NewFakeGitHub(t)
	github.AddAccount("acme", "Organization")
	var account accountJSON

	send(t, http.MethodGet, github.URL+"/users/acme", "", "", &account)
	if account != (accountJSON{Login: "acme", ID: 1, Type: "Organization"}) {
		t.Errorf("acme = %+v", account)
	}
	send(t, http.MethodGet, github.URL+"/users/mobius-second[bot]", "", "", &account)
	if account != (accountJSON{Login: "mobius-second[bot]", ID: botUserID, Type: "Bot"}) {
		t.Errorf("bot = %+v", account)
	}
	if response := send(t, http.MethodGet, github.URL+"/users/stranger", "", "", nil); response.StatusCode != http.StatusNotFound {
		t.Errorf("status = %d", response.StatusCode)
	}
}

func TestARepositoryEndpointRefusesARequestWithNoValidToken(t *testing.T) {
	github := NewFakeGitHub(t)

	for _, token := range []string{"", "ghs_unknown"} {
		if response := send(t, http.MethodGet, github.URL+"/repos/owner/shop/issues", token, "", nil); response.StatusCode != http.StatusUnauthorized {
			t.Errorf("status with %q = %d", token, response.StatusCode)
		}
	}
}

func issueNumbers(issues []issueJSON) []int64 {
	numbers := []int64{}
	for _, issue := range issues {
		numbers = append(numbers, issue.Number)
	}
	return numbers
}

func TestTheIssueListFiltersByLabelAndTimeAndGivesNotModifiedForTheSameETag(t *testing.T) {
	github := NewFakeGitHub(t)
	github.AddIssue("owner/shop", 12, "Integrate loyalty plans")
	github.AddIssue("owner/shop", 13, "Plant roses")
	github.AddIssue("owner/garden", 1, "Water")
	github.AddLabel("owner/shop", 12, "mobius:workstream", "owner")
	token := installationToken(t, github)
	var issues []issueJSON

	send(t, http.MethodGet, github.URL+"/repos/owner/shop/issues", token, "", &issues)
	if numbers := issueNumbers(issues); !reflect.DeepEqual(numbers, []int64{13, 12}) {
		t.Errorf("all = %v", numbers)
	}
	if issues[1].ID != issueID(github, "owner/shop", 12) || issues[1].User.Login != "owner" || !reflect.DeepEqual(issues[1].Labels, []nameJSON{{"mobius:workstream"}}) {
		t.Errorf("issue = %+v", issues[1])
	}
	send(t, http.MethodGet, github.URL+"/repos/owner/shop/issues?labels=mobius:workstream", token, "", &issues)
	if numbers := issueNumbers(issues); !reflect.DeepEqual(numbers, []int64{12}) {
		t.Errorf("labeled = %v", numbers)
	}
	send(t, http.MethodGet, github.URL+"/repos/owner/shop/issues?since="+issues[0].UpdatedAt, token, "", &issues)
	if numbers := issueNumbers(issues); !reflect.DeepEqual(numbers, []int64{12}) {
		t.Errorf("since = %v", numbers)
	}

	first := send(t, http.MethodGet, github.URL+"/repos/owner/shop/issues", token, "", nil)
	request, err := http.NewRequest(http.MethodGet, github.URL+"/repos/owner/shop/issues", nil)
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer "+token)
	request.Header.Set("If-None-Match", first.Header.Get("ETag"))
	second, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	_ = second.Body.Close()
	github.AddLabel("owner/shop", 13, "mobius:ready", "owner")
	third, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	_ = third.Body.Close()

	if second.StatusCode != http.StatusNotModified || third.StatusCode != http.StatusOK || github.NotModifiedCount() != 1 {
		t.Errorf("statuses = %d, %d, not modified = %d", second.StatusCode, third.StatusCode, github.NotModifiedCount())
	}

	github.HideFromIssueList("owner/shop", 12)
	send(t, http.MethodGet, github.URL+"/repos/owner/shop/issues", token, "", &issues)
	if numbers := issueNumbers(issues); !reflect.DeepEqual(numbers, []int64{13}) {
		t.Errorf("hidden = %v", numbers)
	}
}

func TestALabelWriteRecordsAnEventWithTheTokenOwner(t *testing.T) {
	github := NewFakeGitHub(t)
	github.AddIssue("owner/shop", 12, "Integrate loyalty plans")
	github.AddUserCode(AppID, "user-code", "owner")
	user := exchange(t, github, fmt.Sprintf(`{"client_id": %q, "client_secret": %q, "code": "user-code"}`, AppClientID, AppClientSecret)).AccessToken
	installation := installationToken(t, github)
	issue := github.URL + "/repos/owner/shop/issues/12"
	var labels []nameJSON

	send(t, http.MethodPost, issue+"/labels", installation, `{"labels": ["mobius:working", "mobius:working"]}`, &labels)
	if !reflect.DeepEqual(labels, []nameJSON{{"mobius:working"}}) {
		t.Errorf("labels = %+v", labels)
	}
	send(t, http.MethodDelete, issue+"/labels/mobius:working", user, "", &labels)
	if len(labels) != 0 || len(github.Labels("owner/shop", 12)) != 0 {
		t.Errorf("labels = %+v", labels)
	}
	if response := send(t, http.MethodDelete, issue+"/labels/mobius:working", user, "", nil); response.StatusCode != http.StatusNotFound {
		t.Errorf("status = %d", response.StatusCode)
	}

	var events []eventJSON
	send(t, http.MethodGet, issue+"/events", installation, "", &events)
	var got []string
	for _, event := range events {
		got = append(got, event.Event+" "+event.Label.Name+" by "+event.Actor.Login)
	}
	want := []string{"labeled mobius:working by mobius-test[bot]", "unlabeled mobius:working by owner"}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("events = %q", got)
	}
}

func issueID(github *FakeGitHub, repository string, number int64) int64 {
	github.mu.Lock()
	defer github.mu.Unlock()
	return github.issues[issueKey{repository, number}].id
}

func TestTwoIssuesWithTheSameNumberInTwoRepositoriesHaveDifferentIds(t *testing.T) {
	github := NewFakeGitHub(t)
	github.AddIssue("o/a", 5, "Issue")
	github.AddIssue("o/b", 5, "Issue")
	token := installationToken(t, github)
	var first, second issueJSON

	send(t, http.MethodGet, github.URL+"/repos/o/a/issues/5", token, "", &first)
	send(t, http.MethodGet, github.URL+"/repos/o/b/issues/5", token, "", &second)

	if first.ID == second.ID {
		t.Errorf("both issues have the id %d", first.ID)
	}
}

func TestASubIssueAndABlockerCanBeInAnotherRepositoryOfTheOwner(t *testing.T) {
	github := NewFakeGitHub(t)
	github.AddIssue("o/a", 5, "Workstream")
	github.AddIssue("o/b", 5, "Task")
	github.AddIssue("other/c", 5, "Foreign task")
	token := installationToken(t, github)
	task := issueID(github, "o/b", 5)
	var parent issueJSON
	var children, blockers []issueJSON

	added := send(t, http.MethodPost, github.URL+"/repos/o/a/issues/5/sub_issues", token, fmt.Sprintf(`{"sub_issue_id": %d}`, task), nil)
	blocked := send(t, http.MethodPost, github.URL+"/repos/o/a/issues/5/dependencies/blocked_by", token, fmt.Sprintf(`{"issue_id": %d}`, task), nil)
	send(t, http.MethodGet, github.URL+"/repos/o/b/issues/5/parent", token, "", &parent)
	send(t, http.MethodGet, github.URL+"/repos/o/a/issues/5/sub_issues", token, "", &children)
	send(t, http.MethodGet, github.URL+"/repos/o/a/issues/5/dependencies/blocked_by", token, "", &blockers)

	if added.StatusCode != http.StatusCreated || blocked.StatusCode != http.StatusCreated {
		t.Errorf("status = %d, %d", added.StatusCode, blocked.StatusCode)
	}
	if parent.Title != "Workstream" || parent.RepositoryURL != "https://api.github.com/repos/o/a" || parent.HTMLURL != "https://github.com/o/a/issues/5" {
		t.Errorf("parent = %+v", parent)
	}
	if len(children) != 1 || children[0].RepositoryURL != "https://api.github.com/repos/o/b" {
		t.Errorf("sub-issues = %+v", children)
	}
	if len(blockers) != 1 || blockers[0].RepositoryURL != "https://api.github.com/repos/o/b" {
		t.Errorf("blockers = %+v", blockers)
	}
	foreign := fmt.Sprintf(`{"sub_issue_id": %d}`, issueID(github, "other/c", 5))
	if response := send(t, http.MethodPost, github.URL+"/repos/o/a/issues/5/sub_issues", token, foreign, nil); response.StatusCode != http.StatusUnprocessableEntity {
		t.Errorf("status of a child of another owner = %d", response.StatusCode)
	}
}

func TestASubIssueWithAParentInAnotherRepositoryMovesToANewParentWithReplaceParent(t *testing.T) {
	github := NewFakeGitHub(t)
	github.AddIssue("o/a", 1, "Old parent")
	github.AddIssue("o/a", 2, "New parent")
	github.AddIssue("o/b", 1, "Task")
	github.AddForeignSubIssue("o/a", 1, "o/b", 1)
	token := installationToken(t, github)
	request := fmt.Sprintf(`{"sub_issue_id": %d}`, issueID(github, "o/b", 1))
	replacing := fmt.Sprintf(`{"sub_issue_id": %d, "replace_parent": true}`, issueID(github, "o/b", 1))

	refused := send(t, http.MethodPost, github.URL+"/repos/o/a/issues/2/sub_issues", token, request, nil)
	moved := send(t, http.MethodPost, github.URL+"/repos/o/a/issues/2/sub_issues", token, replacing, nil)

	var parent issueJSON
	send(t, http.MethodGet, github.URL+"/repos/o/b/issues/1/parent", token, "", &parent)
	if refused.StatusCode != http.StatusUnprocessableEntity || moved.StatusCode != http.StatusCreated {
		t.Errorf("status = %d, %d", refused.StatusCode, moved.StatusCode)
	}
	if parent.Number != 2 || len(github.SubIssueNumbers("o/a", 1)) != 0 || !reflect.DeepEqual(github.SubIssueNumbers("o/a", 2), []int64{1}) {
		t.Errorf("parent = #%d", parent.Number)
	}
	github.RemoveForeignSubIssue("o/a", 2, "o/b", 1)
	if len(github.SubIssueNumbers("o/a", 2)) != 0 {
		t.Errorf("sub-issues = %v", github.SubIssueNumbers("o/a", 2))
	}
}

func TestACreatedIssueGetsTheNextNumberAndHasSubIssuesAndComments(t *testing.T) {
	github := NewFakeGitHub(t)
	github.AddIssue("owner/shop", 12, "Integrate loyalty plans")
	github.AddIssue("owner/shop", 41, "Add plan model")
	token := installationToken(t, github)
	var created issueJSON

	send(t, http.MethodPost, github.URL+"/repos/owner/shop/issues", token, `{"title": "Seeds", "body": "Sell seeds."}`, &created)
	github.AddSubIssue("owner/shop", 12, 41)
	id := github.AddComment("owner/shop", 12, "owner", "Start with the model.")

	if created.Number != 42 || created.Title != "Seeds" || created.Body != "Sell seeds." || created.User.Login != "mobius-test[bot]" || created.State != "open" {
		t.Errorf("created = %+v", created)
	}
	var children []issueJSON
	send(t, http.MethodGet, github.URL+"/repos/owner/shop/issues/12/sub_issues", token, "", &children)
	if numbers := issueNumbers(children); !reflect.DeepEqual(numbers, []int64{41}) {
		t.Errorf("sub-issues = %v", numbers)
	}
	var comments []commentJSON
	send(t, http.MethodGet, github.URL+"/repos/owner/shop/issues/12/comments", token, "", &comments)
	if len(comments) != 1 || comments[0].ID != id || comments[0].User.Login != "owner" || comments[0].Body != "Start with the model." {
		t.Errorf("comments = %+v", comments)
	}
	if response := send(t, http.MethodGet, github.URL+"/repos/owner/shop/issues/7", token, "", nil); response.StatusCode != http.StatusNotFound {
		t.Errorf("status = %d", response.StatusCode)
	}
}

func TestACreatedIssueHasTheLabelsOfTheRequestAndTheSearchGivesTheIssuesWithTheirCloseReason(t *testing.T) {
	github := NewFakeGitHub(t)
	github.AddIssue("owner/shop", 41, "Flaky test")
	github.CloseIssueAs("owner/shop", 41, "not_planned")
	github.AddIssue("owner/shop", 42, "Slow build")
	github.AddIssue("owner/other", 7, "Flaky test")
	github.AddPullRequest("owner/shop", 43, "Flaky pull request")
	token := installationToken(t, github)
	var created issueJSON

	send(t, http.MethodPost, github.URL+"/repos/owner/shop/issues", token, `{"title": "Flaky cache", "labels": ["mobius:triage"]}`, &created)
	var found struct {
		Items []issueJSON `json:"items"`
	}
	send(t, http.MethodGet, github.URL+"/search/issues?q="+url.QueryEscape("repo:owner/shop is:issue FLAKY"), token, "", &found)

	if labels := github.Labels("owner/shop", created.Number); !reflect.DeepEqual(labels, []string{"mobius:triage"}) {
		t.Errorf("labels = %v", labels)
	}
	if numbers := issueNumbers(found.Items); !reflect.DeepEqual(numbers, []int64{41, 44}) {
		t.Errorf("found = %v", numbers)
	}
	if found.Items[0].State != "closed" || found.Items[0].StateReason != "not_planned" || found.Items[1].StateReason != "" {
		t.Errorf("found = %+v", found.Items)
	}
}

func TestTheCommentListOfARepositoryFiltersSortsAndPages(t *testing.T) {
	github := NewFakeGitHub(t)
	github.AddIssue("owner/shop", 12, "Integrate loyalty plans")
	github.AddIssue("owner/shop", 41, "Add plan model")
	github.AddIssue("owner/other", 7, "Other")
	first := github.AddComment("owner/shop", 12, "owner", "One.")
	github.AddComment("owner/shop", 41, "owner", "Two.")
	github.AddComment("owner/other", 7, "owner", "Three.")
	last := github.AddCommentInLastSecond("owner/shop", 41, "owner", "Four.")
	github.EditComment("owner/shop", first, "One, edited.")
	token := installationToken(t, github)
	list := github.URL + "/repos/owner/shop/issues/comments"
	ids := func(query string) []int64 {
		var comments []commentJSON
		send(t, http.MethodGet, list+query, token, "", &comments)
		var ids []int64
		for _, comment := range comments {
			ids = append(ids, comment.ID)
		}
		return ids
	}

	created := ids("")
	updated := ids("?sort=updated&direction=desc")
	since := ids("?sort=updated&since=" + timestamp(github.Now().Unix()))
	paged := ids("?per_page=1&page=2")

	if !reflect.DeepEqual(created, []int64{first, first + 1, last}) || !reflect.DeepEqual(updated, []int64{first, last, first + 1}) ||
		!reflect.DeepEqual(since, []int64{first}) || !reflect.DeepEqual(paged, []int64{first + 1}) {
		t.Errorf("created = %v, updated = %v, since = %v, paged = %v", created, updated, since, paged)
	}
	var comments []commentJSON
	send(t, http.MethodGet, list, token, "", &comments)
	if comments[0].IssueURL != "https://api.github.com/repos/owner/shop/issues/12" {
		t.Errorf("comment = %+v", comments[0])
	}
}

func TestRepositoryLabelsCompareTheNameWithNoRegardToCase(t *testing.T) {
	github := NewFakeGitHub(t)
	github.AddRepositoryLabel("owner/shop", "mobius:working", "ededed", "Custom description")
	github.AddRepositoryLabel("owner/shop", "bug", "d73a4a", "Something is wrong")
	token := installationToken(t, github)
	labels := github.URL + "/repos/owner/shop/labels"

	created := send(t, http.MethodPost, labels, token, `{"name": "mobius:ready", "color": "0E8A16", "description": "Ready"}`, nil)
	duplicate := send(t, http.MethodPost, labels, token, `{"name": "MOBIUS:READY", "color": "0E8A16", "description": "Ready"}`, nil)
	patched := send(t, http.MethodPatch, labels+"/Mobius:Working", token, `{"color": "FBCA04"}`, nil)
	missing := send(t, http.MethodPatch, labels+"/mobius:autopilot", token, `{"color": "1D76DB"}`, nil)

	if created.StatusCode != http.StatusCreated || duplicate.StatusCode != http.StatusUnprocessableEntity ||
		patched.StatusCode != http.StatusOK || missing.StatusCode != http.StatusNotFound {
		t.Errorf("statuses = %d, %d, %d, %d", created.StatusCode, duplicate.StatusCode, patched.StatusCode, missing.StatusCode)
	}
	want := []Label{
		{"bug", "d73a4a", "Something is wrong"},
		{"mobius:ready", "0E8A16", "Ready"},
		{"mobius:working", "FBCA04", "Custom description"},
	}
	if got := github.RepositoryLabels("owner/shop"); !reflect.DeepEqual(got, want) {
		t.Errorf("labels = %+v", got)
	}
	if got := github.LabelPatches("owner/shop"); !reflect.DeepEqual(got, []string{"Mobius:Working"}) {
		t.Errorf("patches = %q", got)
	}
}

func TestAListPageHasTheLinkOfTheNextPage(t *testing.T) {
	github := NewFakeGitHub(t)
	for _, name := range []string{"a", "b", "c"} {
		github.AddRepositoryLabel("owner/shop", name, "ededed", "")
	}
	token := installationToken(t, github)
	var labels []Label

	first := send(t, http.MethodGet, github.URL+"/repos/owner/shop/labels?per_page=2", token, "", &labels)
	if len(labels) != 2 || labels[1].Name != "b" {
		t.Errorf("first page = %+v", labels)
	}
	next := strings.TrimSuffix(strings.TrimPrefix(first.Header.Get("Link"), "<"), `>; rel="next"`)
	last := send(t, http.MethodGet, next, token, "", &labels)

	if len(labels) != 1 || labels[0].Name != "c" || last.Header.Get("Link") != "" {
		t.Errorf("last page = %+v, link %q", labels, last.Header.Get("Link"))
	}
}

// GitHub takes the labels as an array of names or as the field labels of an object.
func TestALabelAdditionTakesAnArrayOfNames(t *testing.T) {
	github := NewFakeGitHub(t)
	github.AddIssue("owner/shop", 12, "Integrate loyalty plans")
	var labels []nameJSON

	send(t, http.MethodPost, github.URL+"/repos/owner/shop/issues/12/labels", installationToken(t, github), `["bug", "mobius:ready"]`, &labels)

	if !reflect.DeepEqual(labels, []nameJSON{{"bug"}, {"mobius:ready"}}) {
		t.Errorf("labels = %+v", labels)
	}
}

func TestASubIssueMovesToItsNewParentAndTheSummaryCountsTheOpenBlockers(t *testing.T) {
	github := NewFakeGitHub(t)
	for number := range int64(4) {
		github.AddIssue("owner/shop", number+1, "Issue")
	}
	github.AddSubIssue("owner/shop", 1, 3)
	github.AddBlockedBy("owner/shop", 3, 4)
	github.CloseIssue("owner/shop", 4)
	token := installationToken(t, github)
	issue := github.URL + "/repos/owner/shop/issues/"

	added := send(t, http.MethodPost, issue+"2/sub_issues", token, fmt.Sprintf(`{"sub_issue_id": %d, "replace_parent": true}`, issueID(github, "owner/shop", 3)), nil)
	send(t, http.MethodPost, issue+"3/dependencies/blocked_by", token, fmt.Sprintf(`{"issue_id": %d}`, issueID(github, "owner/shop", 1)), nil)

	var parent, child issueJSON
	send(t, http.MethodGet, issue+"3/parent", token, "", &parent)
	send(t, http.MethodGet, issue+"3", token, "", &child)
	if added.StatusCode != http.StatusCreated || parent.Number != 2 || len(github.SubIssueNumbers("owner/shop", 1)) != 0 {
		t.Errorf("status = %d, parent = #%d", added.StatusCode, parent.Number)
	}
	if summary := child.IssueDependenciesSummary; summary == nil || summary.BlockedBy != 1 || summary.TotalBlockedBy != 2 {
		t.Errorf("summary = %+v", summary)
	}
	if response := send(t, http.MethodGet, issue+"1/parent", token, "", nil); response.StatusCode != http.StatusNotFound {
		t.Errorf("parent of #1: status %d", response.StatusCode)
	}
}

func TestABodyWithAnUnknownFieldIsRefused(t *testing.T) {
	github := NewFakeGitHub(t)
	github.AddIssue("owner/shop", 12, "Integrate loyalty plans")

	response := send(t, http.MethodPost, github.URL+"/repos/owner/shop/issues/12/labels", installationToken(t, github), `{"names": ["bug"]}`, nil)

	if response.StatusCode != http.StatusBadRequest {
		t.Errorf("status = %d", response.StatusCode)
	}
}

func TestTheNewAppPageSendsTheBrowserToTheRedirectURLWithANewCodeAndTheState(t *testing.T) {
	github := NewFakeGitHub(t)
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	manifest := url.Values{"manifest": {`{"redirect_url": "https://mobius.example.ts.net/api/github/manifest-callback"}`}}

	response, err := client.PostForm(github.URL+"/organizations/acme/settings/apps/new?state=abc", manifest)
	if err != nil {
		t.Fatal(err)
	}
	_ = response.Body.Close()

	want := "https://mobius.example.ts.net/api/github/manifest-callback?code=manifest-code-1&state=abc"
	if response.StatusCode != http.StatusFound || response.Header.Get("Location") != want {
		t.Errorf("status %d, location %q", response.StatusCode, response.Header.Get("Location"))
	}
	var app struct {
		ID int64 `json:"id"`
	}
	send(t, http.MethodPost, github.URL+"/app-manifests/manifest-code-1/conversions", "", "", &app)
	if app.ID != AppID {
		t.Errorf("app = %+v", app)
	}
}

func TestTheLatestReleaseOfMobiusNeedsNoToken(t *testing.T) {
	github := NewFakeGitHub(t)
	url := github.URL + "/repos/Mobius-Toolkit/Mobius/releases/latest"
	if got := send(t, http.MethodGet, url, "", "", nil); got.StatusCode != http.StatusNotFound {
		t.Errorf("status with no release = %d", got.StatusCode)
	}
	github.SetLatestRelease("v0.3.0", "mobius-x86_64-unknown-linux-gnu.tar.gz")

	var release releaseJSON
	got := send(t, http.MethodGet, url, "", "", &release)

	want := releaseJSON{TagName: "v0.3.0", Assets: []assetJSON{{1, "mobius-x86_64-unknown-linux-gnu.tar.gz"}}}
	if got.StatusCode != http.StatusOK || !reflect.DeepEqual(release, want) {
		t.Errorf("release = %d %+v", got.StatusCode, release)
	}
}

func TestAMergeAddsOneSquashCommitToTheBaseAndRefusesAWrongHeadAndAClosedPullRequest(t *testing.T) {
	github := NewFakeGitHub(t)
	github.AddRepository("owner/shop")
	github.PushCommit("owner/shop", "feature", "Add plans")
	number := github.OpenPullRequest("owner/shop", "Add plans", "feature")
	remote := github.Remote("owner/shop")
	head := Git(t, remote, "rev-parse", "feature")
	installation := installationToken(t, github)
	merge := fmt.Sprintf("%s/repos/owner/shop/pulls/%d/merge", github.URL, number)

	if response := send(t, http.MethodPut, merge, installation, `{"merge_method": "squash", "sha": "0000000000000000000000000000000000000000"}`, nil); response.StatusCode != http.StatusConflict {
		t.Errorf("status = %d", response.StatusCode)
	}
	if response := send(t, http.MethodPut, merge, installation, fmt.Sprintf(`{"merge_method": "squash", "sha": %q}`, head), nil); response.StatusCode != http.StatusOK {
		t.Errorf("status = %d", response.StatusCode)
	}
	if got, want := Git(t, remote, "rev-parse", "main^{tree}"), Git(t, remote, "rev-parse", head+"^{tree}"); got != want {
		t.Errorf("tree of main = %s, want %s", got, want)
	}
	if got := Git(t, remote, "log", "--format=%s", "main"); got != "Add plans\nStart" {
		t.Errorf("log = %q", got)
	}
	if response := send(t, http.MethodPut, merge, installation, fmt.Sprintf(`{"merge_method": "squash", "sha": %q}`, head), nil); response.StatusCode != http.StatusMethodNotAllowed {
		t.Errorf("status = %d", response.StatusCode)
	}
	if got := github.MergeCalls(); got != 3 {
		t.Errorf("merge calls = %d", got)
	}
}

func TestMergeBaseIntoHeadAddsAMergeCommitWithNoUpdateRequest(t *testing.T) {
	github := NewFakeGitHub(t)
	github.AddRepository("owner/shop")
	github.PushCommit("owner/shop", "feature", "Add plans")
	number := github.OpenPullRequest("owner/shop", "Add plans", "feature")
	remote := github.Remote("owner/shop")
	head := Git(t, remote, "rev-parse", "feature")
	github.CommitFile("owner/shop", "price.txt", "cents\n", "Add price")

	github.MergeBaseIntoHead("owner/shop", number)

	merged := Git(t, remote, "rev-parse", "feature")
	if parents := Git(t, remote, "rev-list", "--parents", "-n", "1", merged); parents != merged+" "+head+" "+Git(t, remote, "rev-parse", "main") {
		t.Errorf("parents = %s", parents)
	}
	if got := github.UpdateBranchCalls(); got != 0 {
		t.Errorf("update calls = %d, want 0", got)
	}
}

func TestAnUpdateOfTheBranchMergesTheBaseIntoTheHeadAndRefusesAWrongHeadAndAConflict(t *testing.T) {
	github := NewFakeGitHub(t)
	github.AddRepository("owner/shop")
	github.PushCommit("owner/shop", "feature", "Add plans")
	number := github.OpenPullRequest("owner/shop", "Add plans", "feature")
	remote := github.Remote("owner/shop")
	head := Git(t, remote, "rev-parse", "feature")
	installation := installationToken(t, github)
	update := fmt.Sprintf("%s/repos/owner/shop/pulls/%d/update-branch", github.URL, number)
	if response := send(t, http.MethodPut, update, installation, fmt.Sprintf(`{"expected_head_sha": %q}`, head), nil); response.StatusCode != http.StatusUnprocessableEntity {
		t.Errorf("status with each commit of the base in the head = %d", response.StatusCode)
	}
	work := t.TempDir()
	Git(t, work, "clone", "--branch=main", remote, ".")
	Git(t, work, "switch", "--create", "conflicting")
	if err := os.WriteFile(filepath.Join(work, "price.txt"), []byte("euros\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	Git(t, work, "add", "price.txt")
	Git(t, work, "commit", "--message", "Add price in euros")
	Git(t, work, "push", "origin", "conflicting")
	conflicting := github.OpenPullRequest("owner/shop", "Add price in euros", "conflicting")
	conflictingHead := Git(t, remote, "rev-parse", "conflicting")
	github.CommitFile("owner/shop", "price.txt", "cents\n", "Add price")

	conflictingUpdate := fmt.Sprintf("%s/repos/owner/shop/pulls/%d/update-branch", github.URL, conflicting)
	if response := send(t, http.MethodPut, conflictingUpdate, installation, fmt.Sprintf(`{"expected_head_sha": %q}`, conflictingHead), nil); response.StatusCode != http.StatusUnprocessableEntity {
		t.Errorf("status with a conflict = %d", response.StatusCode)
	}
	if got := Git(t, remote, "rev-parse", "conflicting"); got != conflictingHead {
		t.Errorf("head after the conflict = %s, want %s", got, conflictingHead)
	}

	if response := send(t, http.MethodPut, update, installation, `{"expected_head_sha": "0000000000000000000000000000000000000000"}`, nil); response.StatusCode != http.StatusUnprocessableEntity {
		t.Errorf("status with a wrong head = %d", response.StatusCode)
	}
	if response := send(t, http.MethodPut, update, installation, fmt.Sprintf(`{"expected_head_sha": %q}`, head), nil); response.StatusCode != http.StatusAccepted {
		t.Errorf("status = %d", response.StatusCode)
	}
	merged := Git(t, remote, "rev-parse", "feature")
	if parents := Git(t, remote, "rev-list", "--parents", "-n", "1", merged); parents != merged+" "+head+" "+Git(t, remote, "rev-parse", "main") {
		t.Errorf("parents = %s", parents)
	}
	if got := github.UpdateBranchCalls(); got != 4 {
		t.Errorf("update calls = %d", got)
	}
}

func TestAReactionGoesToAConversationCommentOrAReviewCommentOnceForEachContent(t *testing.T) {
	github := NewFakeGitHub(t)
	github.AddIssue("owner/shop", 12, "Integrate loyalty plans")
	github.AddIssue("owner/shop", 42, "Add plan model")
	conversation := github.AddComment("owner/shop", 12, "owner", "Start with the model.")
	review := github.AddReviewComment("owner/shop", 42, 0, "owner", "Rename plan to tier.")
	token := installationToken(t, github)
	base := github.URL + "/repos/owner/shop"

	first := send(t, http.MethodPost, fmt.Sprintf("%s/issues/comments/%d/reactions", base, conversation), token, `{"content": "eyes"}`, nil)
	second := send(t, http.MethodPost, fmt.Sprintf("%s/issues/comments/%d/reactions", base, conversation), token, `{"content": "eyes"}`, nil)
	send(t, http.MethodPost, fmt.Sprintf("%s/pulls/comments/%d/reactions", base, review), token, `{"content": "confused"}`, nil)
	wrongKind := send(t, http.MethodPost, fmt.Sprintf("%s/pulls/comments/%d/reactions", base, conversation), token, `{"content": "eyes"}`, nil)

	if first.StatusCode != http.StatusCreated || second.StatusCode != http.StatusOK || wrongKind.StatusCode != http.StatusNotFound {
		t.Errorf("statuses = %d, %d, %d", first.StatusCode, second.StatusCode, wrongKind.StatusCode)
	}
	if got := github.Reactions("owner/shop", conversation); !reflect.DeepEqual(got, []Reaction{{"mobius-test[bot]", "eyes"}}) {
		t.Errorf("reactions = %+v", got)
	}
	if got := github.Reactions("owner/shop", review); !reflect.DeepEqual(got, []Reaction{{"mobius-test[bot]", "confused"}}) {
		t.Errorf("reactions = %+v", got)
	}
}

func TestAFailedReactionContentGivesAServerErrorAndAddsNothing(t *testing.T) {
	github := NewFakeGitHub(t)
	github.AddIssue("owner/shop", 12, "Integrate loyalty plans")
	comment := github.AddComment("owner/shop", 12, "owner", "Start with the model.")
	token := installationToken(t, github)
	url := fmt.Sprintf("%s/repos/owner/shop/issues/comments/%d/reactions", github.URL, comment)
	github.FailReactions("rocket", true)

	failed := send(t, http.MethodPost, url, token, `{"content": "rocket"}`, nil)
	other := send(t, http.MethodPost, url, token, `{"content": "eyes"}`, nil)

	if failed.StatusCode != http.StatusInternalServerError || other.StatusCode != http.StatusCreated {
		t.Errorf("statuses = %d, %d", failed.StatusCode, other.StatusCode)
	}
	if got := github.Reactions("owner/shop", comment); !reflect.DeepEqual(got, []Reaction{{"mobius-test[bot]", "eyes"}}) {
		t.Errorf("reactions = %+v", got)
	}
}

func TestAReactionOfAConversationCommentOrAReviewCommentHasAnIdAndGoesWhenItsIdIsDeleted(t *testing.T) {
	github := NewFakeGitHub(t)
	github.AddIssue("owner/shop", 12, "Integrate loyalty plans")
	github.AddIssue("owner/shop", 42, "Add plan model")
	conversation := github.AddComment("owner/shop", 12, "owner", "Start with the model.")
	review := github.AddReviewComment("owner/shop", 42, 0, "owner", "Rename plan to tier.")
	github.AddReaction("owner/shop", conversation, "owner", "eyes")
	github.AddReaction("owner/shop", review, "owner", "eyes")
	token := installationToken(t, github)
	base := github.URL + "/repos/owner/shop"

	for _, kind := range []struct {
		path string
		id   int64
	}{{"issues", conversation}, {"pulls", review}} {
		url := fmt.Sprintf("%s/%s/comments/%d/reactions", base, kind.path, kind.id)
		send(t, http.MethodPost, url, token, `{"content": "rocket"}`, nil)
		var listed []struct {
			ID   int64 `json:"id"`
			User struct {
				Login string `json:"login"`
			} `json:"user"`
		}
		send(t, http.MethodGet, url+"?content=rocket", token, "", &listed)
		if len(listed) != 1 || listed[0].ID == 0 || listed[0].User.Login != "mobius-test[bot]" {
			t.Fatalf("listed %s reactions = %+v", kind.path, listed)
		}

		deleted := send(t, http.MethodDelete, fmt.Sprintf("%s/%d", url, listed[0].ID), token, "", nil)
		missing := send(t, http.MethodDelete, fmt.Sprintf("%s/%d", url, listed[0].ID), token, "", nil)

		if deleted.StatusCode != http.StatusNoContent || missing.StatusCode != http.StatusNotFound {
			t.Errorf("%s statuses = %d, %d", kind.path, deleted.StatusCode, missing.StatusCode)
		}
		if got := github.Reactions("owner/shop", kind.id); !reflect.DeepEqual(got, []Reaction{{"owner", "eyes"}}) {
			t.Errorf("%s reactions = %+v", kind.path, got)
		}
	}
}

func TestTheRequestLogShowsAnOKAnswerAndANotModifiedAnswerOfTheIssueList(t *testing.T) {
	github := NewFakeGitHub(t)
	github.AddIssue("owner/shop", 12, "Integrate loyalty plans")
	token := installationToken(t, github)
	start := len(github.Requests())
	url := github.URL + "/repos/owner/shop/issues?state=open"

	first := send(t, http.MethodGet, url, token, "", nil)
	request, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer "+token)
	request.Header.Set("If-None-Match", first.Header.Get("ETag"))
	second, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	_ = second.Body.Close()

	want := []Request{
		{Method: http.MethodGet, Path: "/repos/owner/shop/issues", Query: "state=open", UserAgent: "Go-http-client/1.1", Status: http.StatusOK},
		{Method: http.MethodGet, Path: "/repos/owner/shop/issues", Query: "state=open", UserAgent: "Go-http-client/1.1", Status: http.StatusNotModified},
	}
	if got := untimed(t, github.Requests()[start:]); !reflect.DeepEqual(got, want) {
		t.Errorf("requests = %+v, want %+v", got, want)
	}
}

func TestAHoldOfAPathKeepsTheHoldOfTheRouteForTheNextRequestOfAnotherPath(t *testing.T) {
	github := NewFakeGitHub(t)
	github.AddIssue("owner/shop", 12, "Integrate loyalty plans")
	token := installationToken(t, github)
	pattern := "GET /repos/{owner}/{repo}/issues/{number}/sub_issues"
	releaseRoute := github.HoldNext(pattern)
	releasePath := github.HoldNextOf(pattern, "/repos/owner/shop/issues/12/sub_issues")

	done := make(chan struct{})
	go func() {
		defer close(done)
		request, err := http.NewRequest(http.MethodGet, github.URL+"/repos/owner/shop/issues/12/sub_issues", nil)
		if err != nil {
			t.Error(err)
			return
		}
		request.Header.Set("Authorization", "Bearer "+token)
		reply, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Error(err)
			return
		}
		_ = reply.Body.Close()
	}()
	WaitFor(t, func() bool {
		github.mu.Lock()
		defer github.mu.Unlock()
		return github.routeHolds[pattern+" /repos/owner/shop/issues/12/sub_issues"] == nil
	})
	releasePath()
	<-done

	github.mu.Lock()
	kept := github.routeHolds[pattern] != nil
	github.mu.Unlock()
	if !kept {
		t.Error("the request of the path used the hold of the route")
	}
	releaseRoute()
}

// untimed checks that each request has a time, and gives the requests with no time.
func untimed(t *testing.T, requests []Request) []Request {
	t.Helper()
	for i := range requests {
		if requests[i].Time.IsZero() {
			t.Errorf("request %+v has no time", requests[i])
		}
		requests[i].Time = time.Time{}
	}
	return requests
}

func TestTheRequestLogShowsTheStatusOfARequestThatGetsNotFound(t *testing.T) {
	github := NewFakeGitHub(t)
	token := installationToken(t, github)
	start := len(github.Requests())

	reply := send(t, http.MethodGet, github.URL+"/repos/owner/shop/issues/99", token, "", nil)

	want := []Request{{Method: http.MethodGet, Path: "/repos/owner/shop/issues/99", UserAgent: "Go-http-client/1.1", Status: http.StatusNotFound}}
	if got := untimed(t, github.Requests()[start:]); reply.StatusCode != http.StatusNotFound || !reflect.DeepEqual(got, want) {
		t.Errorf("status = %d, requests = %+v, want %+v", reply.StatusCode, got, want)
	}
}

func TestAGetRouteGivesNotModifiedForTheETagOfItsLastAnswerAndOKAfterAChange(t *testing.T) {
	github := NewFakeGitHub(t)
	github.AddIssue("owner/shop", 12, "Integrate loyalty plans")
	token := installationToken(t, github)
	start := len(github.Requests())
	url := github.URL + "/repos/owner/shop/issues/12"
	get := func(etag string) (int, string) {
		request, err := http.NewRequest(http.MethodGet, url, nil)
		if err != nil {
			t.Fatal(err)
		}
		request.Header.Set("Authorization", "Bearer "+token)
		if etag != "" {
			request.Header.Set("If-None-Match", etag)
		}
		reply, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		_ = reply.Body.Close()
		return reply.StatusCode, reply.Header.Get("ETag")
	}

	firstStatus, etag := get("")
	secondStatus, _ := get(etag)
	github.AddLabel("owner/shop", 12, "mobius:ready", "owner")
	thirdStatus, _ := get(etag)

	if etag == "" || secondStatus != http.StatusNotModified || thirdStatus != http.StatusOK {
		t.Errorf("statuses = %d, %d, %d, etag = %q", firstStatus, secondStatus, thirdStatus, etag)
	}
	if got := github.Requests()[start+1].Status; got != http.StatusNotModified {
		t.Errorf("logged status = %d", got)
	}
}

func TestReadingAPullRequestWritesNoObjectFilesToTheRemote(t *testing.T) {
	github := NewFakeGitHub(t)
	github.AddRepository("owner/shop")
	github.CommitFileOnBranch("owner/shop", "feature", "feature.txt", "feature\n", "Add feature")
	clean := github.OpenPullRequest("owner/shop", "Add feature", "feature")
	github.CommitFileOnBranch("owner/shop", "conflict", "main.txt", "from branch\n", "Change main.txt")
	conflicting := github.OpenPullRequest("owner/shop", "Change main.txt", "conflict")
	github.CommitFile("owner/shop", "main.txt", "from main\n", "Add main.txt")

	objectFiles := func(remote string) []string {
		var files []string
		err := filepath.WalkDir(filepath.Join(remote, "objects"), func(path string, entry os.DirEntry, err error) error {
			if err != nil || entry.IsDir() {
				return err
			}
			rel, _ := filepath.Rel(remote, path)
			files = append(files, rel)
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
		return files
	}
	remote := github.Remote("owner/shop")
	before := objectFiles(remote)

	token := installationToken(t, github)
	readPull := func(number int64) bool {
		var pull struct {
			Mergeable *bool `json:"mergeable"`
		}
		reply := send(t, http.MethodGet, fmt.Sprintf("%s/repos/owner/shop/pulls/%d", github.URL, number), token, "", &pull)
		if reply.StatusCode != http.StatusOK || pull.Mergeable == nil {
			t.Fatalf("pull %d status = %d, mergeable = %v", number, reply.StatusCode, pull.Mergeable)
		}
		return *pull.Mergeable
	}

	if !readPull(clean) {
		t.Errorf("clean pull %d mergeable = false, want true", clean)
	}
	if readPull(conflicting) {
		t.Errorf("conflicting pull %d mergeable = true, want false", conflicting)
	}
	if after := objectFiles(remote); !reflect.DeepEqual(after, before) {
		t.Errorf("remote objects changed after read: before=%v after=%v", before, after)
	}
}

func TestFakeRemotesDisableReceiveAutogc(t *testing.T) {
	github := NewFakeGitHub(t)
	github.AddRepository("owner/shop")
	github.AddEmptyRepository("owner/empty")

	for _, fullName := range []string{"owner/shop", "owner/empty"} {
		out, err := gitCommand(github.Remote(fullName), "config", "--get", "receive.autogc").Output()
		if err != nil {
			t.Fatalf("%s git config receive.autogc: %v", fullName, err)
		}
		if got := strings.TrimSpace(string(out)); got != "false" {
			t.Errorf("%s receive.autogc = %q, want %q", fullName, got, "false")
		}
	}
}

func TestAnOpenHoldReleasesAtCleanup(t *testing.T) {
	startRequest := func(t *testing.T, done chan struct{}, method, url, token, body string) {
		t.Helper()
		go func() {
			defer close(done)
			var payload io.Reader
			if body != "" {
				payload = strings.NewReader(body)
			}
			request, err := http.NewRequest(method, url, payload)
			if err != nil {
				t.Error(err)
				return
			}
			request.Header.Set("Authorization", "Bearer "+token)
			reply, err := http.DefaultClient.Do(request)
			if err != nil {
				t.Error(err)
				return
			}
			_ = reply.Body.Close()
		}()
	}

	t.Run("HoldComment", func(t *testing.T) {
		github := NewFakeGitHub(t)
		github.AddIssue("owner/shop", 12, "Integrate loyalty plans")
		token := installationToken(t, github)
		done := make(chan struct{})
		var release func()
		t.Cleanup(func() {
			defer release()
			WaitFor(t, func() bool {
				select {
				case <-done:
					return true
				default:
					return false
				}
			})
		})
		reached, rel := github.HoldComment("owner/shop", 12)
		release = rel
		startRequest(t, done, http.MethodPost, github.URL+"/repos/owner/shop/issues/12/comments", token, `{"body":"Hello"}`)
		<-reached
	})

	t.Run("HoldNext", func(t *testing.T) {
		github := NewFakeGitHub(t)
		github.AddIssue("owner/shop", 12, "Integrate loyalty plans")
		token := installationToken(t, github)
		done := make(chan struct{})
		var release func()
		t.Cleanup(func() {
			defer release()
			WaitFor(t, func() bool {
				select {
				case <-done:
					return true
				default:
					return false
				}
			})
		})
		release = github.HoldNext("GET /repos/{owner}/{repo}/issues/{number}")
		startRequest(t, done, http.MethodGet, github.URL+"/repos/owner/shop/issues/12", token, "")
		WaitFor(t, func() bool {
			github.mu.Lock()
			defer github.mu.Unlock()
			return github.routeHolds["GET /repos/{owner}/{repo}/issues/{number}"] == nil
		})
	})
}
