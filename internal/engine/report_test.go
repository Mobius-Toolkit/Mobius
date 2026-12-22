package engine_test

import (
	"strings"
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
)

const (
	firstReport  = "Cause: plans had no unit.\nTests: pass."
	secondReport = "Cause: plans had no unit.\nTests: pass.\nUpgrade: none."
	// commitsWithReport is an Implementer that commits plan.txt and gives firstReport.
	commitsWithReport  = "[[prompts]]\n" + commitCents + "call = { tool = \"submit_report\", arguments = { report = \"Cause: plans had no unit.\\nTests: pass.\" } }\n\n"
	screenshotsSection = "<!-- screenshots -->\n### UI screenshots\n\nThe screenshots are pending.\n<!-- /screenshots -->"
)

// reportSectionOf gives the section of the description with report, as Mobius writes it.
func reportSectionOf(report string) string {
	return "<!-- report -->\n### Report\n\n" + report + "\n\n— Implementer of #41\n<!-- /report -->"
}

// roundWithReport is an Implementer that gives firstReport in its first turn and runs fix in the round with the findings of
// the Lead.
func roundWithReport(fix string) string {
	return "[[prompts]]\nwhen = \"Remove the lines out of scope.\"\nshell = \"echo cents per month > plan.txt && git commit -q -am 'Fix the plan'\"\n" + fix + "\n" + commitsWithReport
}

func TestTheDescriptionOfTheNewPullRequestHasTheReportAndTheReviewerGetsIt(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectTask(t, fake, leadStarts, commitsWithReport, withUIURL)

	fake.AddLabel(shop, 41, "mobius:ready", "owner")

	approvalCheckRuns(t, server, fake)
	want := "Workstream:\n- #12\n\nIssue:\n- #41\n\nCloses #41\n\n" + chatLink + "\n\n" + reportSectionOf(firstReport)
	if body := fake.PullRequests(shop)[0].Body; body != want {
		t.Errorf("body = %q", body)
	}
	if task := liveTask(t, server, 41); task.Report != firstReport {
		t.Errorf("report = %q", task.Report)
	}
	reviewer := endedReviewers(t, server, 1)[0]
	if prompt := promptTexts(t, server, reviewer.ID)[0]; !strings.Contains(prompt, "# Report\n\n"+firstReport+"\n\n# Commits") {
		t.Errorf("prompt = %s", prompt)
	}
}

func TestTheReviewerPromptSaysThatTheImplementerGaveNoReport(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectTask(t, fake, leadStarts, commits, noChange)

	fake.AddLabel(shop, 41, "mobius:ready", "owner")

	approvalCheckRuns(t, server, fake)
	reviewer := endedReviewers(t, server, 1)[0]
	if prompt := promptTexts(t, server, reviewer.ID)[0]; !strings.Contains(prompt, "# Report\n\nThe Implementer gave no report.\n\n# Commits") {
		t.Errorf("prompt = %s", prompt)
	}
	if body := fake.PullRequests(shop)[0].Body; strings.Contains(body, "<!-- report -->") {
		t.Errorf("body = %q", body)
	}
}

func TestAFixRoundGetsTheReportAndReplacesTheSectionBeforeTheScreenshots(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fix := "call = { tool = \"submit_report\", arguments = { report = \"Cause: plans had no unit.\\nTests: pass.\\nUpgrade: none.\" } }\n"
	server, _ := connectTask(t, fake, noFinding+leadFindings+leadStarts, roundWithReport(fix), noChange)
	fake.AddLabel(shop, 41, "mobius:ready", "owner")
	testkit.WaitFor(t, func() bool { return taskState(t, server) == "approval" })
	opening := fake.PullRequests(shop)[0].Body
	fake.SetBody(shop, 42, opening+"\n\n"+screenshotsSection)

	sendChat(t, server, leadChat, "Send the findings to #41")

	testkit.WaitFor(t, func() bool { return strings.Contains(fake.PullRequests(shop)[0].Body, "Upgrade: none.") })
	text, _, _ := strings.Cut(opening, "<!-- report -->")
	want := text + reportSectionOf(secondReport) + "\n\n" + screenshotsSection
	if body := fake.PullRequests(shop)[0].Body; body != want {
		t.Errorf("body = %q", body)
	}
	round := roundPrompt(t, server)
	if want := "# Open items\n\nFindings of the Lead:\nRemove the lines out of scope.\n\nIf your change makes your report wrong, call `submit_report` with the full new report."; !strings.Contains(round, want) {
		t.Errorf("prompt = %s", round)
	}
	if task := liveTask(t, server, 41); task.Report != secondReport {
		t.Errorf("report = %q", task.Report)
	}
}

func TestSubmitReportRefusesAReportOfMoreThan20000CharactersAndKeepsTheReport(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	long := strings.Repeat("a", 20_001)
	fix := "call = { tool = \"submit_report\", arguments = { report = \"" + long + "\" } }\n"
	server, _ := connectTask(t, fake, noFinding+leadFindings+leadStarts, roundWithReport(fix), noChange)
	fake.AddLabel(shop, 41, "mobius:ready", "owner")
	testkit.WaitFor(t, func() bool { return taskState(t, server) == "approval" })

	sendChat(t, server, leadChat, "Send the findings to #41")

	replies := testkit.WaitForValue(t, func() ([]string, bool) {
		var replies []string
		for _, session := range roleSessions(t, server, engine.ImplementerRole) {
			replies = append(replies, reply(t, server, session.ID))
		}
		return replies, len(replies) == 2 && strings.Contains(replies[1], "error:")
	})
	if want := "error: The report has 20001 characters. The limit is 20000. Shorten the report and call `submit_report` again."; !strings.Contains(replies[1], want) {
		t.Errorf("reply = %q", replies[1])
	}
	if task := liveTask(t, server, 41); task.Report != firstReport {
		t.Errorf("report = %q", task.Report)
	}
}

func TestSubmitReportRefusesAReportThatContainsAMarkerAndKeepsTheReport(t *testing.T) {
	t.Parallel()
	for _, marker := range []string{"<!-- /report -->", "<!-- todos -->"} {
		t.Run(marker, func(t *testing.T) {
			t.Parallel()
			fake := testkit.NewFakeGitHub(t)
			fix := "call = { tool = \"submit_report\", arguments = { report = \"The section `" + marker + "` is the end.\" } }\n"
			server, _ := connectTask(t, fake, noFinding+leadFindings+leadStarts, roundWithReport(fix), noChange)
			fake.AddLabel(shop, 41, "mobius:ready", "owner")
			testkit.WaitFor(t, func() bool { return taskState(t, server) == "approval" })

			sendChat(t, server, leadChat, "Send the findings to #41")

			replies := testkit.WaitForValue(t, func() ([]string, bool) {
				var replies []string
				for _, session := range roleSessions(t, server, engine.ImplementerRole) {
					replies = append(replies, reply(t, server, session.ID))
				}
				return replies, len(replies) == 2 && strings.Contains(replies[1], "error:")
			})
			if want := "error: The report contains the marker `" + marker + "`."; !strings.Contains(replies[1], want) {
				t.Errorf("reply = %q", replies[1])
			}
			if task := liveTask(t, server, 41); task.Report != firstReport {
				t.Errorf("report = %q", task.Report)
			}
		})
	}
}

func TestSubmitReportReplacementsChangeOnePartAndKeepTheOtherText(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fix := "call = { tool = \"submit_report\", arguments = { replacements = [{ old = \"Tests: pass.\", new = \"Tests: pass.\\nUpgrade: none.\" }] } }\n"
	server, _ := connectTask(t, fake, noFinding+leadFindings+leadStarts, roundWithReport(fix), noChange)
	fake.AddLabel(shop, 41, "mobius:ready", "owner")
	testkit.WaitFor(t, func() bool { return taskState(t, server) == "approval" })

	sendChat(t, server, leadChat, "Send the findings to #41")

	testkit.WaitFor(t, func() bool { return strings.Contains(fake.PullRequests(shop)[0].Body, "Upgrade: none.") })
	if body := fake.PullRequests(shop)[0].Body; !strings.Contains(body, reportSectionOf(secondReport)) {
		t.Errorf("body = %q", body)
	}
	if task := liveTask(t, server, 41); task.Report != secondReport {
		t.Errorf("report = %q", task.Report)
	}
}

func TestSubmitReportRefusesACallAndKeepsTheReport(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name, arguments, want string
	}{
		{"old text 0 times", `replacements = [{ old = "Missing", new = "x" }]`, "error: The old text \"Missing\" of replacement 1 occurs 0 times in the report. It must occur one time."},
		{"old text 2 times", `replacements = [{ old = "Cause", new = "x" }, { old = "a", new = "b" }]`, "of replacement 2 occurs"},
		{"empty old text", `replacements = [{ old = "", new = "x" }]`, "error: The old text of replacement 1 is empty."},
		{"report and replacements", `report = "New", replacements = [{ old = "Cause", new = "x" }]`, "error: Give exactly one of report and replacements."},
		{"none", ``, "error: Give exactly one of report and replacements."},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			fake := testkit.NewFakeGitHub(t)
			fix := "call = { tool = \"submit_report\", arguments = { " + tt.arguments + " } }\n"
			server, _ := connectTask(t, fake, noFinding+leadFindings+leadStarts, roundWithReport(fix), noChange)
			fake.AddLabel(shop, 41, "mobius:ready", "owner")
			testkit.WaitFor(t, func() bool { return taskState(t, server) == "approval" })

			sendChat(t, server, leadChat, "Send the findings to #41")

			replies := testkit.WaitForValue(t, func() ([]string, bool) {
				var replies []string
				for _, session := range roleSessions(t, server, engine.ImplementerRole) {
					replies = append(replies, reply(t, server, session.ID))
				}
				return replies, len(replies) == 2 && strings.Contains(replies[1], "error:")
			})
			if !strings.Contains(replies[1], tt.want) {
				t.Errorf("reply = %q", replies[1])
			}
			if task := liveTask(t, server, 41); task.Report != firstReport {
				t.Errorf("report = %q", task.Report)
			}
		})
	}
}

func TestSubmitReportRefusesReplacementsOnATaskWithNoReport(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fix := "call = { tool = \"submit_report\", arguments = { replacements = [{ old = \"a\", new = \"b\" }] } }\n"
	noReport := "[[prompts]]\n" + commitCents + "\n"
	round := "[[prompts]]\nwhen = \"Remove the lines out of scope.\"\nshell = \"echo cents per month > plan.txt && git commit -q -am 'Fix the plan'\"\n" + fix + "\n" + noReport
	server, _ := connectTask(t, fake, noFinding+leadFindings+leadStarts, round, noChange)
	fake.AddLabel(shop, 41, "mobius:ready", "owner")
	testkit.WaitFor(t, func() bool { return taskState(t, server) == "approval" })

	sendChat(t, server, leadChat, "Send the findings to #41")

	replies := testkit.WaitForValue(t, func() ([]string, bool) {
		var replies []string
		for _, session := range roleSessions(t, server, engine.ImplementerRole) {
			replies = append(replies, reply(t, server, session.ID))
		}
		return replies, len(replies) == 2 && strings.Contains(replies[1], "error:")
	})
	if want := "error: The task has no report yet. Call `submit_report` with the full report."; !strings.Contains(replies[1], want) {
		t.Errorf("reply = %q", replies[1])
	}
}
