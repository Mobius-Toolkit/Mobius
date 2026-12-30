package engine_test

import (
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/config"

	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit/testserver"
)

const fact = "Screenshots come from a CI job."

// firstLeadPrompt commits each file of files, a path and a content, sends a message to the Lead of the Workstream
// #12, and gives the first prompt of the session.
func firstLeadPrompt(t *testing.T, fake *testkit.FakeGitHub, files ...[2]string) string {
	t.Helper()
	server, _ := connect(t, fake, "[[prompts]]\nreply = [\"Hello\"]\n")
	for _, file := range files {
		fake.CommitFile(shop, file[0], file[1], "Add "+file[0])
	}
	sendChat(t, server, leadChat, "Plan the loyalty API")
	return promptTexts(t, server, endedChatSession(t, server, 0).ID)[0]
}

func TestTheImplementerAndTheResearcherGetTheFactsAndOnlyTheirOwnInstructions(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	lead := "[[prompts]]\nwhen = \"" + question + "\"\ncall = { tool = \"start_researcher\", arguments = { repository = \"owner/shop\", question = \"" + question + "\" } }\n\n" + leadStarts
	server, dataDir := connectTask(t, fake, lead, commits, noChange)
	testkit.InstallFakeHarness(t, dataDir, "agy_acp_server", options+"[[prompts]]\nreply = [\"Plans store the price in cents.\"]\n")
	fake.CommitFile(shop, "AGENTS.md", fact, "Add the facts")
	fake.CommitFile(shop, ".mobius/roles/implementer.md", "Commit small steps.", "Add the role file")

	fake.AddLabel(shop, 41, "mobius:ready", "owner")
	sendChat(t, server, leadChat, question)

	for _, role := range []string{engine.ImplementerRole, engine.ResearcherRole} {
		prompt := testkit.WaitForValue(t, func() (string, bool) {
			sessions := roleSessions(t, server, role)
			if len(sessions) == 0 {
				return "", false
			}
			prompts := promptTexts(t, server, sessions[0].ID)
			return strings.Join(prompts, ""), len(prompts) > 0
		})
		if !strings.Contains(prompt, "# Repository facts\n\n"+fact+"\n\n") {
			t.Errorf("%s: %s", role, prompt)
		}
		if section := strings.Contains(prompt, "# Role instructions\n\nCommit small steps.\n\n"); section != (role == engine.ImplementerRole) || strings.Count(prompt, "# Role instructions") > 1 {
			t.Errorf("%s: %s", role, prompt)
		}
	}
}

// workerPrompts commits each file of files, a path and a content, to the default branch, runs the Implementer of #41
// with the shell implementer, the Reviewer, the Judge and the Researcher one time, and gives the first prompt of each
// Role.
func workerPrompts(t *testing.T, fake *testkit.FakeGitHub, implementer string, files ...[2]string) map[string]string {
	t.Helper()
	return workerPromptsAfter(t, fake, nil, implementer, files...)
}

// workerPromptsAfter is workerPrompts with before, which runs after the server starts and before a session starts.
func workerPromptsAfter(t *testing.T, fake *testkit.FakeGitHub, before func(*testserver.Server), implementer string, files ...[2]string) map[string]string {
	t.Helper()
	lead := "[[prompts]]\nwhen = \"" + question + "\"\ncall = { tool = \"start_researcher\", arguments = { repository = \"owner/shop\", question = \"" + question + "\" } }\n\n" + leadStarts
	server, dataDir := connectTask(t, fake, lead, "[[prompts]]\nshell = \""+implementer+"\"\n", func(cfg *config.Config) { cfg.ReviewQuietPeriod = 200 * time.Millisecond })
	testkit.InstallFakeHarness(t, dataDir, "agy_acp_server", options+"[[prompts]]\nreply = [\"Plans store the price in cents.\"]\n")
	for _, file := range files {
		fake.CommitFile(shop, file[0], file[1], "Add "+file[0])
	}
	if before != nil {
		before(server)
	}
	waitForApproval(t, server, fake)
	fake.AddReviewComment(shop, 42, 0, "owner", "Rename plan to tier.")
	sendChat(t, server, leadChat, question)
	prompts := map[string]string{}
	for _, role := range []string{engine.ImplementerRole, engine.ReviewerRole, engine.JudgeRole, engine.ResearcherRole} {
		prompts[role] = testkit.WaitForValue(t, func() (string, bool) {
			sessions := roleSessions(t, server, role)
			if len(sessions) == 0 {
				return "", false
			}
			prompts := promptTexts(t, server, sessions[0].ID)
			return strings.Join(prompts, ""), len(prompts) > 0
		})
	}
	return prompts
}

func TestALeadDoesNotStartWhenTheFetchFailsAndTheBareCloneHasNoDefaultBranch(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	fake.SetCloneURL(shop, t.TempDir()+"/missing")
	server, _ := connect(t, fake, "[[prompts]]\nreply = [\"Hello\"]\n")

	sendChat(t, server, leadChat, "Read the facts.")

	testkit.WaitFor(t, func() bool {
		messages := chatView(t, server, leadChat).Messages
		return len(messages) > 0 && messages[0].FailedAt.Valid
	})
	for _, session := range chatSessions(t, server, leadChat, engine.LeadRole) {
		if session.EndReason.String != "failed" || len(promptTexts(t, server, session.ID)) != 0 {
			t.Errorf("session = %+v", session)
		}
	}
}

// assertServerSection fails when prompt has no section for the operating system of the test, directly before after.
func assertServerSection(t *testing.T, name, prompt, after string) {
	t.Helper()
	const patternRule = "Put each pattern for a command in quotes, for example --include='*.go'. The shell can be zsh, and zsh does not run a command with an unquoted pattern that matches no file."
	want := []string{"# Server\n\nThe server runs " + runtime.GOOS + ".\n" + patternRule + "\n\n" + after}
	if runtime.GOOS == "darwin" {
		want = []string{
			"# Server\n\nThe server runs macOS.",
			"sed -i '' 's|old|new|' file\n",
			"The commands a, i and c of the BSD sed need a backslash and a new line before the text.\n" + patternRule + "\n\n" + after,
		}
	}
	for _, part := range want {
		if !strings.Contains(prompt, part) {
			t.Errorf("%s: %q is not in %s", name, part, prompt)
		}
	}
}

func TestEachRoleWithRepositorySectionsGetsTheServerSectionBeforeTheFacts(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	prompts := workerPrompts(t, fake, commitShell, [2]string{"AGENTS.md", fact})

	for role, prompt := range prompts {
		assertServerSection(t, role, prompt, "# Repository facts")
	}
}

func TestTheLeadGetsTheServerSectionBeforeTheFacts(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)

	prompt := firstLeadPrompt(t, fake, [2]string{"AGENTS.md", fact})

	assertServerSection(t, "lead", prompt, "# Repository facts")
}

func TestTheCoordinatorAndTheTriagerGetTheServerSectionAfterTheirRolePrompt(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectTriager(t, fake)
	sendChat(t, server, coordinatorChat, "Which Workstreams are open?")
	fake.AddIssue(shop, 50, "Add loyalty points")
	fake.SetBody(shop, 50, "Points for each order.")
	fake.AddLabel(shop, 50, "mobius:triage", "owner")

	coordinator := testkit.WaitForValue(t, func() (string, bool) {
		prompts := coordinatorPrompts(t, server)
		return strings.Join(prompts, ""), len(prompts) > 0
	})
	triager := waitForChatSession(t, server, issueTriagers, engine.TriagerRole, func(session store.Session) bool { return session.EndedAt.Valid })

	assertServerSection(t, "coordinator", coordinator, "# Open Workstreams")
	assertServerSection(t, "triager", promptTexts(t, server, triager.ID)[0], "# Open Workstreams")
}

func TestTheDiagnoserGetsTheServerSectionAfterItsRolePrompt(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := connectDiagnoser(t, fake, leadStarts, findsNothing)
	sha := approvalHead(t, server, fake)

	failActions(fake, sha)

	prompt := testkit.WaitForValue(t, func() (string, bool) {
		sessions := diagnoserSessions(t, server)
		if len(sessions) == 0 {
			return "", false
		}
		prompts := promptTexts(t, server, sessions[0].ID)
		return strings.Join(prompts, ""), len(prompts) > 0
	})
	assertServerSection(t, "diagnoser", prompt, "# Pull request")
}

func TestTheLeadNamesOnlyTheTasksThatEndedAfterItsPreviousReport(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)

	prompt := firstLeadPrompt(t, fake)

	for _, rule := range []string{
		"On the event end of a task, call `tell_owner` with the result. Name only the tasks that ended after your previous report.",
		"Your previous report is your last reply to an end event in the chat history.",
		"For the tasks that ended before it, write one short line with their count and no list",
		"Name each open task that blocks the Workstream, and the next step.",
		"When the Owner asks for the full list, give it.",
		"The message names the tasks that ended after your previous report, with their pull requests, and gives the count of the earlier tasks",
	} {
		if !strings.Contains(prompt, rule) {
			t.Errorf("prompt has no %q", rule)
		}
	}
	if strings.Contains(prompt, "The message lists the merged tasks with their pull requests.") {
		t.Errorf("prompt lists each merged task: %s", prompt)
	}
}

const sharedMemoryLesson = "Run make fmt before each commit."

// roleMemoryLesson gives a lesson that only the memory file of role has.
func roleMemoryLesson(role string) string {
	return "The " + role + " role lesson."
}

// saveAllMemoryFiles saves a text in the shared memory file and in each role memory file.
func saveAllMemoryFiles(t *testing.T, server *testserver.Server) {
	t.Helper()
	if err := server.Engine.SaveMemory(t.Context(), shop, engine.MemoryFileShared, "owner", "", sharedMemoryLesson+"\n"); err != nil {
		t.Fatal(err)
	}
	for _, role := range engine.MemoryRoleFiles {
		if err := server.Engine.SaveMemory(t.Context(), shop, role, "owner", "", roleMemoryLesson(role)+"\n"); err != nil {
			t.Fatal(err)
		}
	}
}

// assertRoleMemory fails when prompt has no shared memory section, no memory section of role, or a memory section of
// another role.
func assertRoleMemory(t *testing.T, role, prompt string) {
	t.Helper()
	if !strings.Contains(prompt, "# Memory\n\n"+sharedMemoryLesson+"\n\n") {
		t.Errorf("%s: no shared memory section: %s", role, prompt)
	}
	if !strings.Contains(prompt, "# Memory of the role\n\n"+roleMemoryLesson(role)+"\n\n") {
		t.Errorf("%s: no memory section of its role: %s", role, prompt)
	}
	if strings.Contains(prompt, "# Memory of the roles") {
		t.Errorf("%s: a roles section: %s", role, prompt)
	}
	for _, other := range engine.MemoryRoleFiles {
		if other != role && strings.Contains(prompt, roleMemoryLesson(other)) {
			t.Errorf("%s: the memory of %s: %s", role, other, prompt)
		}
	}
}

// assertCuratorMemory fails when prompt has no shared memory section, no roles section, or a role file that is not one
// time in the roles section.
func assertCuratorMemory(t *testing.T, prompt string) {
	t.Helper()
	if !strings.Contains(prompt, "# Memory\n\n"+sharedMemoryLesson+"\n\n") {
		t.Errorf("no shared memory section: %s", prompt)
	}
	if !strings.Contains(prompt, "# Memory of the roles\n\n") {
		t.Errorf("no roles section: %s", prompt)
	}
	if strings.Contains(prompt, "# Memory of the role\n\n") {
		t.Errorf("a section of one role: %s", prompt)
	}
	for _, role := range engine.MemoryRoleFiles {
		if got := strings.Count(prompt, "## "+role+"\n\n"+roleMemoryLesson(role)+"\n\n"); got != 1 {
			t.Errorf("the memory of %s is %d times in %s", role, got, prompt)
		}
	}
}
