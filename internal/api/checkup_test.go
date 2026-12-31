package api_test

import (
	"io"
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit/testserver"
)

const shop = "owner/shop"

type labelCheck struct {
	Name   string `json:"name"`
	Color  string `json:"color"`
	Status string `json:"status"`
	Found  string `json:"found"`
}

type permissionCheck struct {
	Name   string `json:"name"`
	Level  string `json:"level"`
	Status string `json:"status"`
	URL    string `json:"url"`
}

type checkup struct {
	Repositories []struct {
		Repository string       `json:"repository"`
		Labels     []labelCheck `json:"labels"`
	} `json:"repositories"`
	Permissions                []permissionCheck `json:"permissions"`
	PermissionsError           string            `json:"permissionsError"`
	LabelFix                   string            `json:"labelFix"`
	IssueRepository            string            `json:"issueRepository"`
	IssueRepositoryError       string            `json:"issueRepositoryError"`
	IssueRepositorySource      string            `json:"issueRepositorySource"`
	MaintenanceWorkstream      int64             `json:"maintenanceWorkstream"`
	SkillRepository            string            `json:"skillRepository"`
	SkillsWorkstreamRepository string            `json:"skillsWorkstreamRepository"`
	SkillsWorkstream           int64             `json:"skillsWorkstream"`
}

func getCheckup(t *testing.T, server *testserver.Server, organization string) checkup {
	t.Helper()
	var body struct {
		Data checkup `json:"data"`
	}
	if reply := call(t, server.Client, http.MethodGet, server.URL+"/api/checkup?organization="+organization, "", &body); reply.StatusCode != http.StatusOK {
		t.Fatalf("checkup: status %d", reply.StatusCode)
	}
	return body.Data
}

func fixLabels(t *testing.T, server *testserver.Server, organization string) {
	t.Helper()
	var body struct {
		Record string `json:"record"`
	}
	if reply := call(t, server.Client, http.MethodPost, server.URL+"/api/checkup/fix", `{"organization": "`+organization+`"}`, &body); reply.StatusCode != http.StatusOK {
		t.Fatalf("fix: status %d", reply.StatusCode)
	}
	if want := "You fixed the Mobius labels of " + organization + "."; body.Record != want {
		t.Errorf("fix: record = %q, want %q", body.Record, want)
	}
}

func mobiusLabels(t *testing.T, server *testserver.Server) []engine.Label {
	t.Helper()
	labels, err := server.Engine.Labels(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	return labels
}

// startWithApp starts a server with an App that is installed on owner/shop, and waits for the first poll of owner/shop.
func startWithApp(t *testing.T, github *testkit.FakeGitHub, accountType string) *testserver.Server {
	t.Helper()
	github.AddAccount("owner", accountType)
	github.AddRepository(shop)
	server := testserver.Start(t, t.TempDir(), github.URL)
	createApp(t, server, "owner")
	labels := mobiusLabels(t, server)
	testkit.WaitFor(t, func() bool { return len(github.RepositoryLabels(shop)) == len(labels) })
	return server
}

const skills = "owner/mobius-skills"

// startWithSkillRepository starts a server with an App that is installed on owner/shop and owner/mobius-skills. The
// config names owner/shop as the issue repository.
func startWithSkillRepository(t *testing.T, github *testkit.FakeGitHub) *testserver.Server {
	t.Helper()
	github.AddAccount("owner", "User")
	github.AddRepository(shop)
	github.AddRepository(skills)
	cfg := testserver.Config(t, t.TempDir())
	cfg.Organizations = map[string]config.Organization{"owner": {IssueRepository: shop}}
	server := testserver.StartWith(t, cfg, github.URL)
	createApp(t, server, "owner")
	labels := mobiusLabels(t, server)
	testkit.WaitFor(t, func() bool {
		return len(github.RepositoryLabels(shop)) == len(labels) && len(github.RepositoryLabels(skills)) == len(labels)
	})
	return server
}

// waitForFirstPollOfEmptyRepository waits for the end of the first poll of repository that has no issue. The first
// poll stores the issues cursor with no time then, so WaitForFirstPoll does not end. A test that changes an issue
// before this end races with the first poll, which can read the issue before the change and miss the event.
func waitForFirstPollOfEmptyRepository(t *testing.T, server *testserver.Server, repository string) {
	t.Helper()
	testkit.WaitFor(t, func() bool {
		var rows int
		if err := server.DB.QueryRow("SELECT count(*) FROM sync_cursors WHERE repository = ? AND endpoint = 'issues'", repository).Scan(&rows); err != nil {
			t.Fatal(err)
		}
		return rows == 1
	})
}

func status(found checkup, name string) labelCheck {
	i := slices.IndexFunc(found.Repositories[0].Labels, func(label labelCheck) bool { return label.Name == name })
	return found.Repositories[0].Labels[i]
}

func TestTheCheckupShowsTheLabelStatusAndTheFixFixesTheFixableLabels(t *testing.T) {
	github := testkit.NewFakeGitHub(t)
	server := startWithApp(t, github, "User")

	if found := getCheckup(t, server, "stranger"); len(found.Repositories) != 0 || len(found.Permissions) != 0 || found.LabelFix != "none" {
		t.Errorf("checkup of another organization = %+v", found)
	}

	// The first poll created the labels, and it fixes them one time in a run of the server.
	wantLabels := mobiusLabels(t, server)
	for _, label := range wantLabels {
		github.DeleteRepositoryLabel(shop, label.Name)
	}
	found := getCheckup(t, server, "owner")
	if len(found.Repositories) != 1 || found.Repositories[0].Repository != shop || len(found.Repositories[0].Labels) != len(wantLabels) {
		t.Fatalf("repositories = %+v", found.Repositories)
	}
	for _, label := range found.Repositories[0].Labels {
		if label.Status != "missing" {
			t.Errorf("label %+v", label)
		}
	}
	if found.LabelFix != "create" {
		t.Errorf("label fix = %q, want create", found.LabelFix)
	}

	fixLabels(t, server, "owner")

	for _, want := range wantLabels {
		if !slices.Contains(github.RepositoryLabels(shop), testkit.Label(want)) {
			t.Errorf("label %+v is not on GitHub", want)
		}
	}
	if patches := github.LabelPatches(shop); len(patches) != 0 {
		t.Errorf("patches = %v", patches)
	}

	github.DeleteRepositoryLabel(shop, "mobius:ready")
	github.AddRepositoryLabel(shop, "mobius:working", "ededed", "Custom description")
	found = getCheckup(t, server, "owner")
	if got := status(found, "mobius:ready"); got.Status != "missing" {
		t.Errorf("mobius:ready = %+v", got)
	}
	if got := status(found, "mobius:working"); got.Status != "wrong-color" || got.Found != "ededed" {
		t.Errorf("mobius:working = %+v", got)
	}
	if found.LabelFix != "fix" {
		t.Errorf("label fix = %q, want fix", found.LabelFix)
	}

	fixLabels(t, server, "owner")

	labels := github.RepositoryLabels(shop)
	if !slices.Contains(labels, testkit.Label{Name: "mobius:ready", Color: "0E8A16", Description: "Mobius can dispatch this task"}) ||
		!slices.Contains(labels, testkit.Label{Name: "mobius:working", Color: "FBCA04", Description: "Custom description"}) {
		t.Errorf("labels = %+v", labels)
	}
	if patches := github.LabelPatches(shop); !slices.Equal(patches, []string{"mobius:working"}) {
		t.Errorf("patches = %v", patches)
	}
	found = getCheckup(t, server, "owner")
	for _, label := range found.Repositories[0].Labels {
		if label.Status != "present" {
			t.Errorf("label %+v", label)
		}
	}
	if found.LabelFix != "none" {
		t.Errorf("label fix = %q, want none", found.LabelFix)
	}

	// A label in a different case shows its own status, and alone it needs no fix.
	github.AddRepositoryLabel(shop, "Mobius:Autopilot", "1D76DB", "Autopilot")
	found = getCheckup(t, server, "owner")
	if got := status(found, "mobius:autopilot"); got.Status != "wrong-case" || got.Found != "Mobius:Autopilot" {
		t.Errorf("mobius:autopilot = %+v", got)
	}
	if found.LabelFix != "none" {
		t.Errorf("label fix = %q, want none", found.LabelFix)
	}

	fixLabels(t, server, "owner")

	if !slices.ContainsFunc(github.RepositoryLabels(shop), func(label testkit.Label) bool { return label.Name == "Mobius:Autopilot" }) {
		t.Error("the fix changed the label in a different case")
	}
	if patches := github.LabelPatches(shop); !slices.Equal(patches, []string{"mobius:working"}) {
		t.Errorf("patches = %v", patches)
	}
}

func TestTheCheckupShowsTheOpenMaintenanceWorkstreamWithTheLowestNumber(t *testing.T) {
	github := testkit.NewFakeGitHub(t)
	server := startWithApp(t, github, "User")

	if got := getCheckup(t, server, "owner").MaintenanceWorkstream; got != 0 {
		t.Errorf("maintenance Workstream = %d, want 0", got)
	}
	waitForFirstPollOfEmptyRepository(t, server, shop)

	for _, number := range []int64{30, 20, 10} {
		github.AddIssue(shop, number, "Maintenance")
		github.AddLabel(shop, number, "mobius:workstream", "owner")
		github.AddLabel(shop, number, "mobius:maintenance", "owner")
	}
	github.CloseIssue(shop, 10)

	testkit.WaitFor(t, func() bool { return getCheckup(t, server, "owner").MaintenanceWorkstream == 20 })
}

func TestTheCheckupShowsTheIssueRepositoryAndNoMaintenanceWorkstreamOfAnotherRepository(t *testing.T) {
	github := testkit.NewFakeGitHub(t)
	server := startWithSkillRepository(t, github)
	waitForFirstPollOfEmptyRepository(t, server, shop)
	waitForFirstPollOfEmptyRepository(t, server, skills)
	github.AddIssue(skills, 5, "Maintenance")
	github.AddLabel(skills, 5, "mobius:workstream", "owner")
	github.AddLabel(skills, 5, "mobius:maintenance", "owner")
	github.AddIssue(shop, 7, "Maintenance")
	github.AddLabel(shop, 7, "mobius:workstream", "owner")
	github.AddLabel(shop, 7, "mobius:maintenance", "owner")

	found := testkit.WaitForValue(t, func() (checkup, bool) {
		found := getCheckup(t, server, "owner")
		return found, found.MaintenanceWorkstream != 0
	})

	if found.IssueRepository != shop || found.IssueRepositoryError != "" || found.IssueRepositorySource != "config" || found.MaintenanceWorkstream != 7 {
		t.Errorf("issue repository = %q, error = %q, source = %q, maintenance Workstream = %d", found.IssueRepository, found.IssueRepositoryError, found.IssueRepositorySource, found.MaintenanceWorkstream)
	}
}

func TestTheCheckupShowsAnErrorInPlaceOfTheIssueRepositoryOfAnOrganizationWithManyRepositoriesAndNoConfig(t *testing.T) {
	github := testkit.NewFakeGitHub(t)
	github.AddAccount("owner", "User")
	github.AddRepository(shop)
	github.AddRepository(skills)
	server := testserver.Start(t, t.TempDir(), github.URL)
	createApp(t, server, "owner")
	labels := mobiusLabels(t, server)
	testkit.WaitFor(t, func() bool { return len(github.RepositoryLabels(skills)) == len(labels) })

	found := getCheckup(t, server, "owner")

	const refusal = "Mobius needs the issue repository of owner. Select it on the Checkup page \"Workstreams\", or set organizations.owner.issue_repository in config.toml."
	if found.IssueRepository != "" || found.MaintenanceWorkstream != 0 || found.IssueRepositoryError != refusal || found.IssueRepositorySource != "none" {
		t.Errorf("issue repository = %q, error = %q, source = %q, maintenance Workstream = %d", found.IssueRepository, found.IssueRepositoryError, found.IssueRepositorySource, found.MaintenanceWorkstream)
	}
}

func TestTheCheckupShowsTheOneRepositoryOfTheAppAsTheDefaultIssueRepository(t *testing.T) {
	github := testkit.NewFakeGitHub(t)
	server := startWithApp(t, github, "User")

	found := getCheckup(t, server, "owner")

	if found.IssueRepository != shop || found.IssueRepositoryError != "" || found.IssueRepositorySource != "default" {
		t.Errorf("issue repository = %q, error = %q, source = %q", found.IssueRepository, found.IssueRepositoryError, found.IssueRepositorySource)
	}
}

func putIssueRepository(t *testing.T, server *testserver.Server, repository string) (int, string) {
	t.Helper()
	return putJSON(t, server, http.MethodPut, "/api/checkup/issue-repository", `{"organization": "owner", "repository": "`+repository+`"}`)
}

func TestTheOwnerChoosesTheIssueRepositoryAndAnotherChoiceReplacesIt(t *testing.T) {
	github := testkit.NewFakeGitHub(t)
	github.AddAccount("owner", "User")
	github.AddRepository(shop)
	github.AddRepository(skills)
	server := testserver.Start(t, t.TempDir(), github.URL)
	createApp(t, server, "owner")
	labels := mobiusLabels(t, server)
	testkit.WaitFor(t, func() bool { return len(github.RepositoryLabels(skills)) == len(labels) })

	if status, text := putIssueRepository(t, server, skills); status != http.StatusOK || text != `{"data":{"organization":"owner","repository":"`+skills+`"},"record":"You set the issue repository of owner to `+skills+`."}` {
		t.Fatalf("status = %d: %s", status, text)
	}
	if found := getCheckup(t, server, "owner"); found.IssueRepository != skills || found.IssueRepositoryError != "" || found.IssueRepositorySource != "choice" {
		t.Errorf("issue repository = %q, error = %q, source = %q", found.IssueRepository, found.IssueRepositoryError, found.IssueRepositorySource)
	}

	if status, text := putIssueRepository(t, server, shop); status != http.StatusOK {
		t.Fatalf("status = %d: %s", status, text)
	}
	if found := getCheckup(t, server, "owner"); found.IssueRepository != shop || found.IssueRepositorySource != "choice" {
		t.Errorf("issue repository = %q, source = %q", found.IssueRepository, found.IssueRepositorySource)
	}
}

func TestTheChoiceOfTheIssueRepositoryRefusesAnOrganizationWithTheConfigKey(t *testing.T) {
	github := testkit.NewFakeGitHub(t)
	server := startWithSkillRepository(t, github)

	status, text := putIssueRepository(t, server, skills)

	if status != http.StatusConflict || !strings.Contains(text, "organizations.owner.issue_repository") {
		t.Errorf("status = %d: %s", status, text)
	}
	if found := getCheckup(t, server, "owner"); found.IssueRepository != shop || found.IssueRepositorySource != "config" {
		t.Errorf("issue repository = %q, source = %q", found.IssueRepository, found.IssueRepositorySource)
	}
}

func TestTheChoiceOfTheIssueRepositoryRefusesARepositoryOfAnotherOrganization(t *testing.T) {
	github := testkit.NewFakeGitHub(t)
	github.AddAccount("other", "User")
	github.AddRepository("other/thing")
	server := startWithApp(t, github, "User")

	status, text := putIssueRepository(t, server, "other/thing")

	if status != http.StatusUnprocessableEntity || !strings.Contains(text, "other/thing") {
		t.Errorf("status = %d: %s", status, text)
	}
	if found := getCheckup(t, server, "owner"); found.IssueRepositorySource != "default" {
		t.Errorf("source = %q", found.IssueRepositorySource)
	}
}

func TestTheCheckupShowsTheSkillRepositoryAndItsSkillsWorkstream(t *testing.T) {
	github := testkit.NewFakeGitHub(t)
	server := startWithSkillRepository(t, github)

	found := getCheckup(t, server, "owner")
	if found.SkillRepository != skills || found.SkillsWorkstreamRepository != "" || found.SkillsWorkstream != 0 {
		t.Errorf("skill repository = %q, Skills Workstream = %q#%d", found.SkillRepository, found.SkillsWorkstreamRepository, found.SkillsWorkstream)
	}
	waitForFirstPollOfEmptyRepository(t, server, shop)

	github.AddIssue(shop, 5, "Skills")
	github.AddLabel(shop, 5, "mobius:workstream", "owner")
	github.AddLabel(shop, 5, "mobius:skills", "owner")

	found = testkit.WaitForValue(t, func() (checkup, bool) {
		found := getCheckup(t, server, "owner")
		return found, found.SkillsWorkstream != 0
	})
	if found.SkillsWorkstreamRepository != shop || found.SkillsWorkstream != 5 {
		t.Errorf("Skills Workstream = %q#%d", found.SkillsWorkstreamRepository, found.SkillsWorkstream)
	}
}

func TestTheCheckupGivesNoSkillRepositoryToAnOrganizationWithoutOne(t *testing.T) {
	github := testkit.NewFakeGitHub(t)
	server := startWithApp(t, github, "User")

	found := getCheckup(t, server, "owner")

	if found.SkillRepository != "" || found.SkillsWorkstreamRepository != "" || found.SkillsWorkstream != 0 {
		t.Errorf("skill repository = %q, Skills Workstream = %q#%d", found.SkillRepository, found.SkillsWorkstreamRepository, found.SkillsWorkstream)
	}
}

func permissionStatus(t *testing.T, server *testserver.Server, name string) permissionCheck {
	t.Helper()
	permissions := getCheckup(t, server, "owner").Permissions
	return permissions[slices.IndexFunc(permissions, func(p permissionCheck) bool { return p.Name == name })]
}

func TestTheCheckupShowsTheStatusOfEachAppPermissionWithThePageThatFixesIt(t *testing.T) {
	github := testkit.NewFakeGitHub(t)
	server := startWithApp(t, github, "Organization")

	var names []string
	for _, permission := range getCheckup(t, server, "owner").Permissions {
		names = append(names, permission.Name)
	}
	if want := []string{"issues", "pull_requests", "contents", "checks", "workflows", "actions", "metadata"}; !slices.Equal(names, want) {
		t.Errorf("names = %v", names)
	}
	if got := permissionStatus(t, server, "issues"); got.Status != "present" || got.URL != "" {
		t.Errorf("issues = %+v", got)
	}

	// The App has no workflows permission.
	want := permissionCheck{"workflows", "write", "missing", github.URL + "/organizations/owner/settings/apps/" + testkit.AppSlug + "/permissions"}
	if got := permissionStatus(t, server, "workflows"); got != want {
		t.Errorf("workflows = %+v, want %+v", got, want)
	}

	// The App has the permission, and the installation does not.
	permissions := map[string]string{
		"issues":        "write",
		"pull_requests": "write",
		"contents":      "write",
		"checks":        "write",
		"metadata":      "read",
		"workflows":     "write",
		"actions":       "write",
	}
	github.SetAppPermissions(testkit.AppID, permissions)
	want = permissionCheck{"workflows", "write", "not-accepted", github.URL + "/organizations/owner/settings/installations/1"}
	if got := permissionStatus(t, server, "workflows"); got != want {
		t.Errorf("workflows = %+v, want %+v", got, want)
	}

	// A lower level in the installation is not sufficient.
	github.SetInstallationPermissions(testkit.AppID, map[string]string{"workflows": "read"})
	for _, name := range []string{"workflows", "issues"} {
		if got := permissionStatus(t, server, name); got.Status != "not-accepted" {
			t.Errorf("%s = %+v", name, got)
		}
	}

	// The installation has each permission, and a higher level counts.
	permissions["workflows"] = "admin"
	github.SetInstallationPermissions(testkit.AppID, permissions)
	for _, permission := range getCheckup(t, server, "owner").Permissions {
		if permission.Status != "present" {
			t.Errorf("permission %+v", permission)
		}
	}
}

func TestTheCheckupShowsTheMissingActionsWritePermission(t *testing.T) {
	github := testkit.NewFakeGitHub(t)
	server := startWithApp(t, github, "Organization")

	want := permissionCheck{"actions", "write", "missing", github.URL + "/organizations/owner/settings/apps/" + testkit.AppSlug + "/permissions"}
	if got := permissionStatus(t, server, "actions"); got != want {
		t.Errorf("actions = %+v, want %+v", got, want)
	}
}

func TestTheCheckupShowsTheLabelsWhenTheCheckOfTheAppPermissionsFails(t *testing.T) {
	github := testkit.NewFakeGitHub(t)
	server := startWithApp(t, github, "Organization")
	github.FailInstallations(testkit.AppID, true)

	found := getCheckup(t, server, "owner")

	if found.PermissionsError == "" || len(found.Permissions) != 0 {
		t.Errorf("permissions = %+v, error %q", found.Permissions, found.PermissionsError)
	}
	if len(found.Repositories) != 1 || len(found.Repositories[0].Labels) == 0 {
		t.Errorf("repositories = %+v", found.Repositories)
	}
}

func TestTheCheckupNeedsAnOrganization(t *testing.T) {
	server := testserver.Start(t, t.TempDir(), testkit.NewFakeGitHub(t).URL)

	for _, reply := range []result{
		call(t, server.Client, http.MethodGet, server.URL+"/api/checkup", "", nil),
		call(t, server.Client, http.MethodPost, server.URL+"/api/checkup/fix", `{}`, nil),
	} {
		if reply.StatusCode != http.StatusBadRequest {
			t.Errorf("status = %d", reply.StatusCode)
		}
	}
}

func TestTheToolsCheckGivesEachProgramWithItsStatus(t *testing.T) {
	t.Setenv("CLAUDE_CODE_EXECUTABLE", "")
	server := testserver.Start(t, t.TempDir(), testkit.NewFakeGitHub(t).URL)

	var body struct {
		Data []struct {
			Name   string `json:"name"`
			Status string `json:"status"`
		} `json:"data"`
	}
	if reply := call(t, server.Client, http.MethodGet, server.URL+"/api/checkup/tools", "", &body); reply.StatusCode != http.StatusOK {
		t.Fatalf("tools: status %d", reply.StatusCode)
	}

	var names []string
	for _, tool := range body.Data {
		names = append(names, tool.Name)
	}
	if want := []string{"claude-agent-acp", "Claude Code CLI", "agy_acp_server", "devin", "dsh", "codex-acp", "git"}; !slices.Equal(names, want) {
		t.Fatalf("names = %v, want %v", names, want)
	}
	// The test PATH has no Harness command.
	if got := body.Data[0].Status; got != "not-found" {
		t.Errorf("claude-agent-acp status = %q", got)
	}
	if got := body.Data[1].Status; got != "no-version" {
		t.Errorf("Claude Code CLI status = %q", got)
	}
}

func TestTheUpgradeOfAPackageThatNoRowHasGivesAConflict(t *testing.T) {
	t.Setenv("CLAUDE_CODE_EXECUTABLE", "")
	server := testserver.Start(t, t.TempDir(), testkit.NewFakeGitHub(t).URL)

	var body struct {
		Error string `json:"error"`
	}
	reply := call(t, server.Client, http.MethodPost, server.URL+"/api/checkup/tools/upgrade", `{"package": "@example/none"}`, &body)
	if reply.StatusCode != http.StatusConflict || body.Error == "" {
		t.Errorf("status = %d, error = %q", reply.StatusCode, body.Error)
	}
}

func TestTheAutoUpgradeOfAPackageThatNoRowHasGivesAConflict(t *testing.T) {
	t.Setenv("CLAUDE_CODE_EXECUTABLE", "")
	server := testserver.Start(t, t.TempDir(), testkit.NewFakeGitHub(t).URL)

	var body struct {
		Error string `json:"error"`
	}
	reply := call(t, server.Client, http.MethodPut, server.URL+"/api/checkup/tools/auto-upgrade", `{"package": "@example/none", "on": true}`, &body)
	if reply.StatusCode != http.StatusConflict || body.Error == "" {
		t.Errorf("status = %d, error = %q", reply.StatusCode, body.Error)
	}
}

func TestTheAutoUpgradeNeedsTheOnField(t *testing.T) {
	t.Setenv("CLAUDE_CODE_EXECUTABLE", "")
	server := testserver.Start(t, t.TempDir(), testkit.NewFakeGitHub(t).URL)

	reply := call(t, server.Client, http.MethodPut, server.URL+"/api/checkup/tools/auto-upgrade", `{"package": "@example/none"}`, nil)
	if reply.StatusCode != http.StatusBadRequest {
		t.Errorf("status = %d", reply.StatusCode)
	}
}

func putJSON(t *testing.T, server *testserver.Server, method, path, body string) (int, string) {
	t.Helper()
	request, err := http.NewRequestWithContext(t.Context(), method, server.URL+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Content-Type", "application/json")
	reply, err := server.Client.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = reply.Body.Close() }()
	text, err := io.ReadAll(reply.Body)
	if err != nil {
		t.Fatal(err)
	}
	return reply.StatusCode, string(text)
}
