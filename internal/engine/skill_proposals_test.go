package engine_test

import (
	"database/sql"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
)

// addSkillsWorkstream adds the open Workstream number with mobius:skills.
func addSkillsWorkstream(fake *testkit.FakeGitHub, number int64) {
	fake.AddIssue(shop, number, "Skills")
	fake.AddLabel(shop, number, "mobius:workstream", "owner")
	fake.AddLabel(shop, number, "mobius:skills", "owner")
}

// callProposeSkill gives the prompt entry that calls propose_skill when the prompt has when. A file is a path and a
// content.
func callProposeSkill(when, name, reason string, files ...[2]string) string {
	var list []string
	for _, file := range files {
		list = append(list, fmt.Sprintf("{ path = %q, content = %q }", file[0], file[1]))
	}
	return fmt.Sprintf("[[prompts]]\nwhen = %q\ncall = { tool = \"propose_skill\", arguments = { name = %q, reason = %q, files = [%s] } }\n\n", when, name, reason, strings.Join(list, ", "))
}

func callProposeSkillIn(when, name, repository string) string {
	return fmt.Sprintf("[[prompts]]\nwhen = %q\ncall = { tool = \"propose_skill\", arguments = { name = %q, reason = \"Reason.\", repository = %q, files = [{ path = \"SKILL.md\", content = \"Text.\" }] } }\n\n", when, name, repository)
}

func skillProposals(events []leadEvent) []leadEvent {
	return slices.DeleteFunc(events, func(event leadEvent) bool { return event.Kind != "skill_proposal" })
}

// callRejectSkillProposal gives the prompt entry that calls reject_skill_proposal when the prompt has when.
func callRejectSkillProposal(when, name, reason string) string {
	return fmt.Sprintf("[[prompts]]\nwhen = %q\ncall = { tool = \"reject_skill_proposal\", arguments = { name = %q, reason = %q } }\n\n", when, name, reason)
}

// skillsLeadSpec gives the spec of the Lead of the Workstream "Skills" #20 in owner/shop.
func skillsLeadSpec(t *testing.T) engine.OpenRequest {
	t.Helper()
	spec := leadSpec(t)
	spec.Workstream = 20
	return spec
}

func TestTheCuratorOfTheOrganizationGetsTheRejectedSkillProposals(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddRepository(skills)
	addSkillsWorkstream(fake, 20)
	server, _ := connect(t, fake, callRejectSkillProposal("Reject the proposal.", "failed-tests", "The purpose repeats the skill read-the-ci-log.")+curatorScript)

	session := run(t, server, skillsLeadSpec(t), "Reject the proposal.")

	want := `Saved the rejection of the skill "failed-tests". The first prompt of each Curator session of owner now has it.`
	if got := reply(t, server, session); got != want {
		t.Errorf("reply = %q", got)
	}
	prompt := nextCuratorPrompt(t, server, 1)
	for _, part := range []string{
		"# Rejected skill proposals\n\nEach line has the name of the skill folder and the reason of the Lead of the Workstream \"Skills\" for the rejection.\n\n- failed-tests: The purpose repeats the skill read-the-ci-log.\n\n",
	} {
		if !strings.Contains(prompt, part) {
			t.Errorf("prompt %q does not have %q", prompt, part)
		}
	}
}

func TestTheCuratorOfAnotherOrganizationGetsNoRejectedSkillProposal(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddRepository(skills)
	fake.AddRepository("other/shop")
	fake.AddIssue("other/shop", 12, "Integrate loyalty plans")
	addSkillsWorkstream(fake, 20)
	server, _ := connect(t, fake, callRejectSkillProposal("Reject the proposal.", "failed-tests", "The purpose repeats the skill read-the-ci-log.")+curatorScript)
	server.WaitForFirstPoll(t, "other/shop")

	session := run(t, server, skillsLeadSpec(t), "Reject the proposal.")
	want := `Saved the rejection of the skill "failed-tests". The first prompt of each Curator session of owner now has it.`
	if got := reply(t, server, session); got != want {
		t.Errorf("reply = %q", got)
	}
	for range 10 {
		other := engine.OpenRequest{Role: engine.LeadRole, Organization: "other", Repository: "other/shop", Workstream: 12, Dir: t.TempDir()}
		run(t, server, other, "Plan the loyalty API")
	}

	curator := skillsCurators(t, server, "other/shop", 1)[0]
	prompt := promptTexts(t, server, curator.ID)[0]
	if strings.Contains(prompt, "# Rejected skill proposals") || strings.Contains(prompt, "failed-tests") {
		t.Errorf("prompt of the Curator of other/shop has the rejection: %s", prompt)
	}
}

func TestAnotherLeadCannotRejectASkillProposal(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddRepository(skills)
	addSkillsWorkstream(fake, 20)
	server, _ := connect(t, fake, callRejectSkillProposal("Reject the proposal.", "failed-tests", "The purpose repeats.")+seenScript)

	session := run(t, server, leadSpec(t), "Reject the proposal.")

	calls := mcpCalls(t, server, session)
	want := `Only the Lead of the Workstream "Skills" (#20) can reject a skill proposal.`
	if len(calls) != 1 || calls[0]["error"] != want {
		t.Errorf("calls = %v, want the error %q", calls, want)
	}
	var count int
	if err := server.DB.QueryRow("SELECT count(*) FROM skill_rejections").Scan(&count); err != nil || count != 0 {
		t.Errorf("rejections = %d, error = %v", count, err)
	}
}

func TestTheCoordinatorCreatesAWorkstreamWithTheLabelSkills(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, approvalSeen+callCreateWorkstream("Create.", "Skills", "Keep the skills.", "mobius:skills")+seenScript)
	run(t, server, coordinatorSpec(t), "Create.")
	action := waitForActions(t, server, 1)[0]

	done := decided(t, server, action.ID, "approve", "")

	if done.State != "done" || done.Result != "Created the Workstream #13." {
		t.Errorf("action = %+v", done)
	}
	testkit.WaitFor(t, func() bool {
		return slices.Equal(fake.Labels(shop, 13), []string{"mobius:workstream", "mobius:skills"})
	})
}

func TestAProposalOfASkillGoesToTheLeadOfTheWorkstreamSkills(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	addSkillsWorkstream(fake, 20)
	server, _ := connect(t, fake, callProposeSkill("Propose.", "failed-tests", "Find the failed tests in a CI log.",
		[2]string{"SKILL.md", "Run scripts/find.sh.\n```\nfind.sh log\n```\n"},
		[2]string{"scripts/find.sh", "grep -n FAIL \"$1\"\n"})+seenScript)
	spec := roleSpec(t, engine.ImplementerRole)
	spec.Issue = sql.NullInt64{Int64: 41, Valid: true}

	session := run(t, server, spec, "Propose.")

	want := `Sent the proposal to the Lead of the Workstream "Skills" (owner/shop#20). A change reaches the agents only after the Owner approves its pull request.`
	if got := reply(t, server, session); got != want {
		t.Errorf("reply = %q", got)
	}
	events := skillProposals(leadEvents(t, server))
	if len(events) != 1 || events[0].Workstream != 20 {
		t.Fatalf("events = %+v", events)
	}
	for _, part := range []string{
		`"failed-tests"`,
		"Reason: Find the failed tests in a CI log.",
		fmt.Sprintf("Session %d, role implementer, repository owner/shop, issue owner/shop#41.", session),
		"\n\nFolder: failed-tests/\n\n",
		"File SKILL.md:\n````\nRun scripts/find.sh.\n```\nfind.sh log\n```\n\n````",
		"File scripts/find.sh:\n```\ngrep -n FAIL \"$1\"\n\n```",
	} {
		if !strings.Contains(events[0].Payload, part) {
			t.Errorf("payload %q does not have %q", events[0].Payload, part)
		}
	}
}

func TestAProposalOfASkillIsRefusedAndAddsNoLeadEvent(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	addSkillsWorkstream(fake, 20)
	valid := [2]string{"SKILL.md", "Text."}
	cases := []struct {
		name, skill, reason string
		files               [][2]string
		want                string
	}{
		{"uppercase", "Failed", "Reason.", [][2]string{valid}, "name must match"},
		{"hyphen first", "-failed", "Reason.", [][2]string{valid}, "name must match"},
		{"empty name", "", "Reason.", [][2]string{valid}, "name must match"},
		{"empty reason", "failed", " ", [][2]string{valid}, "reason must not be empty."},
		{"no files", "failed", "Reason.", nil, "files must have SKILL.md."},
		{"no SKILL.md", "failed", "Reason.", [][2]string{{"scripts/find.sh", "x"}}, "files must have SKILL.md."},
		{"SKILL.md in a folder", "failed", "Reason.", [][2]string{{"docs/SKILL.md", "x"}}, "files must have SKILL.md."},
		{"absolute path", "failed", "Reason.", [][2]string{valid, {"/etc/passwd", "x"}}, `The path "/etc/passwd" must be relative`},
		{"parent path", "failed", "Reason.", [][2]string{valid, {"scripts/../../x", "x"}}, `The path "scripts/../../x" must be relative`},
		{"empty path", "failed", "Reason.", [][2]string{valid, {"", "x"}}, `The path "" must be relative`},
		{"equal paths", "failed", "Reason.", [][2]string{valid, {"a.sh", "x"}, {"a.sh", "y"}}, `The path "a.sh" occurs two times.`},
		{"too long", "failed", "Reason.", [][2]string{valid, {"big.txt", strings.Repeat("x", 50000)}}, "The maximum is 50000."},
	}
	var script strings.Builder
	for _, c := range cases {
		script.WriteString(callProposeSkill(c.name, c.skill, c.reason, c.files...))
	}
	server, _ := connect(t, fake, script.String()+seenScript)
	var prompts []string
	for _, c := range cases {
		prompts = append(prompts, c.name)
	}

	session := run(t, server, roleSpec(t, engine.ImplementerRole), prompts...)

	calls := mcpCalls(t, server, session)
	if len(calls) != len(cases) {
		t.Fatalf("calls = %v", calls)
	}
	for i, c := range cases {
		if got, _ := calls[i]["error"].(string); !strings.Contains(got, c.want) {
			t.Errorf("%s: error = %q, want %q", c.name, got, c.want)
		}
	}
	if events := skillProposals(leadEvents(t, server)); len(events) != 0 {
		t.Errorf("events = %+v", events)
	}
}

func TestAProposalOfASkillIsRefusedWhenTheOrganizationHasNoWorkstreamSkills(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddIssue(shop, 20, "Skills")
	fake.AddLabel(shop, 20, "mobius:skills", "owner")
	addMaintenanceWorkstream(fake, 21)
	server, _ := connect(t, fake, callProposeSkill("Propose.", "failed", "Reason.", [2]string{"SKILL.md", "Text."})+seenScript)

	session := run(t, server, roleSpec(t, engine.CuratorRole), "Propose.")

	calls := mcpCalls(t, server, session)
	if len(calls) != 1 || calls[0]["error"] != "owner has no open Workstream with the label mobius:skills." {
		t.Errorf("calls = %v", calls)
	}
	if events := skillProposals(leadEvents(t, server)); len(events) != 0 {
		t.Errorf("events = %+v", events)
	}
}

func TestAProposalOfASkillGoesToTheWorkstreamSkillsWithTheLowestNumberInTheOrganization(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddRepository("owner/cafe")
	addSkillsWorkstream(fake, 30)
	fake.AddIssue("owner/cafe", 20, "Skills")
	fake.AddLabel("owner/cafe", 20, "mobius:workstream", "owner")
	fake.AddLabel("owner/cafe", 20, "mobius:skills", "owner")
	server, _ := connect(t, fake, callProposeSkill("Propose.", "failed", "Reason.", [2]string{"SKILL.md", "Text."})+seenScript)
	server.WaitForFirstPoll(t, "owner/cafe")

	session := run(t, server, roleSpec(t, engine.ImplementerRole), "Propose.")

	want := `Sent the proposal to the Lead of the Workstream "Skills" (owner/cafe#20). A change reaches the agents only after the Owner approves its pull request.`
	if got := reply(t, server, session); got != want {
		t.Errorf("reply = %q", got)
	}
	var count int
	err := server.DB.QueryRow("SELECT count(*) FROM lead_events WHERE repository = 'owner/cafe' AND workstream = 20 AND kind = 'skill_proposal'").Scan(&count)
	if err != nil || count != 1 {
		t.Errorf("events of owner/cafe#20 = %d, error %v", count, err)
	}
	if events := skillProposals(leadEvents(t, server)); len(events) != 0 {
		t.Errorf("events of owner/shop = %+v", events)
	}
}

func TestAnImplementerSessionSendsAChangedProposalOfTheSameSkill(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	addSkillsWorkstream(fake, 20)
	server, _ := connect(t, fake, callProposeSkill("Propose the first text.", "failed-tests", "Reason.", [2]string{"SKILL.md", "First."})+
		callProposeSkill("Propose the changed text.", "failed-tests", "Reason.", [2]string{"SKILL.md", "Changed."}))

	session := run(t, server, roleSpec(t, engine.ImplementerRole), "Propose the first text.", "Propose the changed text.")

	calls := mcpCalls(t, server, session)
	if len(calls) != 2 || calls[1]["error"] != nil {
		t.Errorf("calls = %v", calls)
	}
	if events := skillProposals(leadEvents(t, server)); len(events) != 2 {
		t.Errorf("events = %+v", events)
	}
}

func TestALeadSessionSendsAChangedProposalOfTheSameSkill(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	addSkillsWorkstream(fake, 20)
	server, _ := connect(t, fake, callProposeSkill("Propose the first text.", "failed-tests", "Reason.", [2]string{"SKILL.md", "First."})+
		callProposeSkill("Propose the changed text.", "failed-tests", "Reason.", [2]string{"SKILL.md", "Changed."}))

	session := run(t, server, leadSpec(t), "Propose the first text.", "Propose the changed text.")

	calls := mcpCalls(t, server, session)
	if len(calls) != 2 || calls[1]["error"] != nil {
		t.Errorf("calls = %v", calls)
	}
	if events := skillProposals(leadEvents(t, server)); len(events) != 2 {
		t.Errorf("events = %+v", events)
	}
}

func TestAProposalOfASkillWithARepositoryNamesTheFolderOfTheRepository(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddRepository("owner/cafe")
	addSkillsWorkstream(fake, 20)
	server, _ := connect(t, fake, callProposeSkillIn("Propose.", "test-changes", "owner/cafe")+seenScript)

	run(t, server, roleSpec(t, engine.ImplementerRole), "Propose.")

	events := skillProposals(leadEvents(t, server))
	if len(events) != 1 || !strings.Contains(events[0].Payload, "\n\nFolder: repos/cafe/test-changes/\n\n") {
		t.Errorf("events = %+v", events)
	}
}

func TestAProposalOfASkillWithAForeignRepositoryIsRefusedAndAddsNoLeadEvent(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.AddRepository("other/shop")
	addSkillsWorkstream(fake, 20)
	server, _ := connect(t, fake, callProposeSkillIn("Other organization.", "failed", "other/shop")+callProposeSkillIn("Unreadable.", "failed", "owner/hidden")+seenScript)

	session := run(t, server, roleSpec(t, engine.ImplementerRole), "Other organization.", "Unreadable.")

	calls := mcpCalls(t, server, session)
	if len(calls) != 2 {
		t.Fatalf("calls = %v", calls)
	}
	for i, want := range []string{"other/shop is not in the organization owner.", "The Mobius App has no access to owner/hidden."} {
		if got, _ := calls[i]["error"].(string); got != want {
			t.Errorf("error %d = %q, want %q", i, got, want)
		}
	}
	if events := skillProposals(leadEvents(t, server)); len(events) != 0 {
		t.Errorf("events = %+v", events)
	}
}
