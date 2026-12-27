package engine_test

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit/testserver"
)

const leadNote = "- Plans store the price in cents."

// curatorScript plays a Curator that makes no edit, and a Lead that greets.
const curatorScript = `
[[prompts]]
when = "You are a Curator"
reply = ["The memory file is up to date."]

[[prompts]]
when = "Plan the loyalty API"
reply = ["Hello"]

[[prompts]]
when = "Add the lesson"
call = { tool = "edit_memory", arguments = { file = "shared", old = "", new = "Run make fmt before each commit.\n", reason = "Add: Workstream 12 repeats the format failure." } }

[[prompts]]
when = "Edit a missing text"
call = { tool = "edit_memory", arguments = { file = "shared", old = "Absent.", new = "Present.\n", reason = "Change: issue 41." } }

[[prompts]]
when = "Edit a repeated text"
call = { tool = "edit_memory", arguments = { file = "shared", old = "Same.", new = "Different.", reason = "Change: issue 41." } }

[[prompts]]
when = "Add without a reason"
call = { tool = "edit_memory", arguments = { file = "shared", old = "", new = "No reason.\n", reason = " " } }

[[prompts]]
when = "Add a line"
call = { tool = "edit_memory", arguments = { file = "shared", old = "", new = "One more.\n", reason = "Add: issue 41." } }

[[prompts]]
when = "Save the shared file"
call = { tool = "edit_memory", arguments = { file = "shared", old = "", new = "Shared lesson.\n", reason = "Add: issue 41." } }

[[prompts]]
when = "Save the implementer file"
call = { tool = "edit_memory", arguments = { file = "implementer", old = "", new = "Implementer lesson.\n", reason = "Add: issue 41." } }

[[prompts]]
when = "Save an unknown file"
call = { tool = "edit_memory", arguments = { file = "other", old = "", new = "Lesson.\n", reason = "Add: issue 41." } }
`

func curatorSessions(t *testing.T, server *testserver.Server) []store.Session {
	t.Helper()
	rows, err := server.DB.Query("SELECT id FROM sessions WHERE role = 'curator' ORDER BY id")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	var sessions []store.Session
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			t.Fatal(err)
		}
		session, err := store.New(server.DB).GetSession(t.Context(), id)
		if err != nil {
			t.Fatal(err)
		}
		sessions = append(sessions, session)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return sessions
}

// endLeads starts and ends count Lead sessions of the Workstream #12.
func endLeads(t *testing.T, server *testserver.Server, count int) {
	t.Helper()
	for range count {
		end(t, start(t, server, leadSpec(t)), "done")
	}
}

func memoryReasons(t *testing.T, server *testserver.Server) (reasons []string) {
	t.Helper()
	rows, err := server.DB.Query("SELECT reason FROM memory_versions WHERE repository = ? ORDER BY id", shop)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var reason string
		if err := rows.Scan(&reason); err != nil {
			t.Fatal(err)
		}
		reasons = append(reasons, reason)
	}
	return reasons
}

func memoryVersions(t *testing.T, server *testserver.Server) (authors []string) {
	t.Helper()
	rows, err := server.DB.Query("SELECT author FROM memory_versions WHERE repository = ? ORDER BY id", shop)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var author string
		if err := rows.Scan(&author); err != nil {
			t.Fatal(err)
		}
		authors = append(authors, author)
	}
	return authors
}

// memoryFiles gives the file of each version of the memory of the repository, in the order of the versions.
func memoryFiles(t *testing.T, server *testserver.Server) (files []string) {
	t.Helper()
	rows, err := server.DB.Query("SELECT file FROM memory_versions WHERE repository = ? ORDER BY id", shop)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var file string
		if err := rows.Scan(&file); err != nil {
			t.Fatal(err)
		}
		files = append(files, file)
	}
	return files
}

func TestTheTenthEndedSessionStartsACurator(t *testing.T) {
	t.Parallel()
	server, _ := connect(t, testkit.NewFakeGitHub(t), curatorScript)

	endLeads(t, server, 9)
	if sessions := curatorSessions(t, server); len(sessions) != 0 {
		t.Fatalf("Curators after 9 sessions = %+v", sessions)
	}
	endLeads(t, server, 1)

	sessions := curatorSessions(t, server)
	if len(sessions) != 1 || sessions[0].Repository != shop {
		t.Fatalf("Curators after 10 sessions = %+v", sessions)
	}
	testkit.WaitFor(t, func() bool { return curatorSessions(t, server)[0].EndReason.String == "done" })
	endLeads(t, server, 9)
	if sessions := curatorSessions(t, server); len(sessions) != 1 {
		t.Errorf("Curators after 9 more sessions = %+v", sessions)
	}
}

func TestTheCloseOfAWorkstreamStartsACurator(t *testing.T) {
	for name, close := range map[string]func(*testing.T, *testserver.Server, *testkit.FakeGitHub){
		"completed": func(t *testing.T, server *testserver.Server, fake *testkit.FakeGitHub) {
			fake.AddIssue(shop, 41, "Add plan model")
			fake.AddSubIssue(shop, 12, 41)
			fake.CloseIssue(shop, 41)
			if _, err := server.Engine.CompleteWorkstream(t.Context(), shop, 12); err != nil {
				t.Fatal(err)
			}
		},
		"won't do": func(t *testing.T, server *testserver.Server, _ *testkit.FakeGitHub) {
			if _, err := server.Engine.CloseWorkstreamWontDo(t.Context(), shop, 12); err != nil {
				t.Fatal(err)
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			t.Setenv("HOME", t.TempDir())
			fake := testkit.NewFakeGitHub(t)
			server, dataDir := connect(t, fake, curatorScript)
			lead := filepath.Join(dataDir, "leads", "owner", "shop", "12")
			if err := os.MkdirAll(lead, 0o750); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(lead, "MEMORY.md"), []byte(leadNote+"\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := server.Engine.SaveMemory(t.Context(), shop, "shared", "owner", "", lesson+"\n"); err != nil {
				t.Fatal(err)
			}

			close(t, server, fake)

			session := testkit.WaitForValue(t, func() (store.Session, bool) {
				for _, session := range curatorSessions(t, server) {
					if session.EndedAt.Valid {
						return session, true
					}
				}
				return store.Session{}, false
			})
			prompts := promptTexts(t, server, session.ID)
			if session.EndReason.String != "done" || len(prompts) != 1 {
				t.Fatalf("session = %+v, prompts = %q", session, prompts)
			}
			for _, part := range []string{
				"You are a Curator",
				"a maximum of 200 lines",
				"# Memory\n\n" + lesson + "\n\n",
				"# Notes of the Lead of Workstream 12\n\n## " + filepath.Join(lead, "MEMORY.md") + "\n\n" + leadNote + "\n\n",
			} {
				if !strings.Contains(prompts[0], part) {
					t.Errorf("%q is not in %s", part, prompts[0])
				}
			}
			waitForPolls(t, fake)
			if sessions := curatorSessions(t, server); len(sessions) != 1 {
				t.Errorf("Curators after the close = %+v", sessions)
			}
		})
	}
}

func TestAnEditMemoryCallAddsAVersionOfTheCuratorAndTheNextAgentGetsTheText(t *testing.T) {
	t.Parallel()
	server, dataDir := connect(t, testkit.NewFakeGitHub(t), curatorScript)

	session := run(t, server, roleSpec(t, engine.CuratorRole), "Add the lesson")

	data, err := os.ReadFile(filepath.Clean(filepath.Join(dataDir, "memory", shop+".md")))
	if got := memoryVersions(t, server); err != nil || string(data) != lesson+"\n" || len(got) != 1 || got[0] != "curator" {
		t.Errorf("file = %q, %v, versions = %v", data, err, got)
	}
	if got := memoryReasons(t, server); len(got) != 1 || got[0] != "Add: Workstream 12 repeats the format failure." {
		t.Errorf("reasons = %q", got)
	}
	if calls := mcpCalls(t, server, session); len(calls) != 1 || calls[0]["result"] != "Saved the memory file shared. It has 1 of 200 lines and 33 of 16384 bytes, and 16351 bytes are free." {
		t.Errorf("calls = %v", calls)
	}
	sendChat(t, server, leadChat, "Plan the loyalty API")
	prompt := promptTexts(t, server, endedChatSession(t, server, 0).ID)[0]
	if !strings.Contains(prompt, "# Memory\n\n"+lesson+"\n\n") {
		t.Errorf("prompt = %s", prompt)
	}
}

func TestAnEditMemoryCallRefusesTheSameEditAgainInTheSameSession(t *testing.T) {
	t.Parallel()
	server, dataDir := connect(t, testkit.NewFakeGitHub(t), curatorScript)

	session := run(t, server, roleSpec(t, engine.CuratorRole), "Add the lesson", "Add the lesson")

	data, err := os.ReadFile(filepath.Clean(filepath.Join(dataDir, "memory", shop+".md")))
	if got := memoryVersions(t, server); err != nil || string(data) != lesson+"\n" || len(got) != 1 {
		t.Errorf("file = %q, %v, versions = %v", data, err, got)
	}
	calls := mcpCalls(t, server, session)
	if len(calls) != 2 || calls[1]["error"] != "Mobius already saved this edit. Do not call edit_memory again for it." {
		t.Errorf("calls = %v", calls)
	}
}

func TestAnEditMemoryCallRefusesAnOldTextThatDoesNotOccurOneTimeAndAResultOfMoreThan200Lines(t *testing.T) {
	t.Parallel()
	server, _ := connect(t, testkit.NewFakeGitHub(t), curatorScript)
	if err := server.Engine.SaveMemory(t.Context(), shop, "shared", "owner", "", "Same.\nSame.\n"+strings.Repeat("A lesson.\n", 198)); err != nil {
		t.Fatal(err)
	}

	session := run(t, server, roleSpec(t, engine.CuratorRole), "Edit a missing text", "Edit a repeated text", "Add without a reason", "Add a line")

	want := []string{
		"The old text does not occur in the memory file shared.",
		"The old text occurs 2 times in the memory file shared. Make it longer, so that it occurs one time.",
		"The reason is empty. Name the type of change and the evidence.",
		"the memory file is too long: the memory file shared has 201 lines and the maximum is 200",
	}
	calls := mcpCalls(t, server, session)
	if len(calls) != len(want) {
		t.Fatalf("calls = %v", calls)
	}
	for i, call := range calls {
		if call["error"] != want[i] {
			t.Errorf("error of call %d = %v, want %s", i, call["error"], want[i])
		}
	}
	if got := memoryVersions(t, server); len(got) != 1 || got[0] != "owner" {
		t.Errorf("versions = %v", got)
	}
}

func TestAnEditMemoryCallChangesOnlyTheSelectedFile(t *testing.T) {
	t.Parallel()
	server, dataDir := connect(t, testkit.NewFakeGitHub(t), curatorScript)

	sharedSession := run(t, server, roleSpec(t, engine.CuratorRole), "Save the shared file")
	roleSession := run(t, server, roleSpec(t, engine.CuratorRole), "Save the implementer file")

	shared, sharedErr := os.ReadFile(filepath.Clean(filepath.Join(dataDir, "memory", shop+".md")))
	role, roleErr := os.ReadFile(filepath.Clean(filepath.Join(dataDir, "memory", shop, "implementer.md")))
	if sharedErr != nil || roleErr != nil || string(shared) != "Shared lesson.\n" || string(role) != "Implementer lesson.\n" {
		t.Errorf("shared = %q, %v, implementer = %q, %v", shared, sharedErr, role, roleErr)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "memory", shop, "reviewer.md")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("reviewer file: %v", err)
	}
	if got := memoryFiles(t, server); !slices.Equal(got, []string{"shared", "implementer"}) {
		t.Errorf("files = %q", got)
	}
	for session, want := range map[int64]string{
		sharedSession: "Saved the memory file shared. It has 1 of 200 lines and 15 of 16384 bytes, and 16369 bytes are free.",
		roleSession:   "Saved the memory file implementer. It has 1 of 200 lines and 20 of 4096 bytes, and 4076 bytes are free.",
	} {
		if calls := mcpCalls(t, server, session); len(calls) != 1 || calls[0]["result"] != want {
			t.Errorf("calls = %v", calls)
		}
	}
}

func TestAnEditMemoryCallRefusesAnUnknownFile(t *testing.T) {
	t.Parallel()
	server, _ := connect(t, testkit.NewFakeGitHub(t), curatorScript)

	session := run(t, server, roleSpec(t, engine.CuratorRole), "Save an unknown file")

	calls := mcpCalls(t, server, session)
	if len(calls) != 1 || calls[0]["error"] != `There is no memory file named "other". Use shared or the name of a role.` {
		t.Errorf("calls = %v", calls)
	}
	if got := memoryFiles(t, server); len(got) != 0 {
		t.Errorf("files = %q", got)
	}
}

func TestAnEditMemoryCallRefusesATextAboveTheByteLimit(t *testing.T) {
	t.Parallel()
	longShared := strings.Repeat("A", 16385)
	longRole := strings.Repeat("B", 4097)
	script := fmt.Sprintf(`
[[prompts]]
when = "Make shared too long"
call = { tool = "edit_memory", arguments = { file = "shared", old = "", new = %q, reason = "Add: issue 41." } }

[[prompts]]
when = "Make role too long"
call = { tool = "edit_memory", arguments = { file = "implementer", old = "", new = %q, reason = "Add: issue 41." } }
`, longShared, longRole)
	server, dataDir := connect(t, testkit.NewFakeGitHub(t), script)

	session := run(t, server, roleSpec(t, engine.CuratorRole), "Make shared too long", "Make role too long")

	calls := mcpCalls(t, server, session)
	if len(calls) != 2 {
		t.Fatalf("calls = %v", calls)
	}
	wantShared := "the memory file is too long: the memory file shared would have 16385 bytes, and the limit is 16384. Remove at least 1 bytes. Remove or shorten a lesson. Do not make a line longer"
	if calls[0]["error"] != wantShared {
		t.Errorf("shared error = %v, want %s", calls[0]["error"], wantShared)
	}
	wantRole := "the memory file is too long: the memory file implementer would have 4097 bytes, and the limit is 4096. Remove at least 1 bytes. Remove or shorten a lesson. Do not make a line longer"
	if calls[1]["error"] != wantRole {
		t.Errorf("role error = %v, want %s", calls[1]["error"], wantRole)
	}
	if got := memoryVersions(t, server); len(got) != 0 {
		t.Errorf("versions = %v", got)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "memory", shop+".md")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("shared file exists: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "memory", shop, "implementer.md")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("implementer file exists: %v", err)
	}
}

func TestAnEditMemoryCallOfAFileAboveTheByteLimitAcceptsOnlyAShorterText(t *testing.T) {
	t.Parallel()
	script := `
[[prompts]]
when = "Make it shorter"
call = { tool = "edit_memory", arguments = { file = "shared", old = "REMOVE_ME_NOW\n", new = "", reason = "Remove: issue 41." } }

[[prompts]]
when = "Make it longer"
call = { tool = "edit_memory", arguments = { file = "shared", old = "", new = "ADD_EXTRA_BYTES\n", reason = "Add: issue 41." } }
`
	server, dataDir := connect(t, testkit.NewFakeGitHub(t), script)
	marker := "REMOVE_ME_NOW\n"
	initial := marker + strings.Repeat("A", 20000-len(marker))
	sharedPath := filepath.Join(dataDir, "memory", shop+".md")
	if err := os.MkdirAll(filepath.Dir(sharedPath), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sharedPath, []byte(initial), 0o600); err != nil {
		t.Fatal(err)
	}

	session := run(t, server, roleSpec(t, engine.CuratorRole), "Make it shorter", "Make it longer")

	calls := mcpCalls(t, server, session)
	if len(calls) != 2 {
		t.Fatalf("calls = %v", calls)
	}
	wantSaved := fmt.Sprintf("Saved the memory file shared. It has 1 of 200 lines and %d of 16384 bytes, and the file is %d bytes above the limit.", 20000-len(marker), 20000-len(marker)-16384)
	if calls[0]["result"] != wantSaved {
		t.Errorf("shorter result = %v, want %s", calls[0]["result"], wantSaved)
	}
	wantRefused := "the memory file is too long: the memory file shared would have 20003 bytes, and the limit is 16384. Remove at least 3619 bytes. Remove or shorten a lesson. Do not make a line longer"
	if calls[1]["error"] != wantRefused {
		t.Errorf("longer error = %v, want %s", calls[1]["error"], wantRefused)
	}
	data, err := os.ReadFile(filepath.Clean(sharedPath))
	if err != nil || len(data) != 20000-len(marker) {
		t.Errorf("file len = %d, err = %v", len(data), err)
	}
	if got := memoryVersions(t, server); len(got) != 1 || got[0] != "curator" {
		t.Errorf("versions = %v", got)
	}
}

func TestTheDescriptionOfEditMemoryNamesTheByteLimits(t *testing.T) {
	t.Parallel()
	server, _ := connect(t, testkit.NewFakeGitHub(t), "[[prompts]]\nlist_tools = true\n")
	session := run(t, server, roleSpec(t, engine.CuratorRole), "List tools")
	text := reply(t, server, session)
	var list struct {
		Tools []struct {
			Name        string `json:"name"`
			Description string `json:"description"`
		} `json:"tools"`
	}
	if err := json.Unmarshal([]byte(text), &list); err != nil {
		t.Fatal(err)
	}
	found := false
	for _, tool := range list.Tools {
		if tool.Name == "edit_memory" {
			found = true
			for _, part := range []string{"16,384 bytes", "4,096 bytes", "fewer bytes than the current text"} {
				if !strings.Contains(tool.Description, part) {
					t.Errorf("description %q does not contain %q", tool.Description, part)
				}
			}
		}
	}
	if !found {
		t.Error("edit_memory tool not found in list")
	}
}

func TestThePromptOfTheCuratorHasTheLastVersionsWithTheirAuthorAndReason(t *testing.T) {
	t.Parallel()
	server, _ := connect(t, testkit.NewFakeGitHub(t), curatorScript)
	if err := server.Engine.SaveMemory(t.Context(), shop, "shared", "owner", "", lesson+"\n"); err != nil {
		t.Fatal(err)
	}
	if err := server.Engine.SaveMemory(t.Context(), shop, "shared", "curator", "Add: issue 41.", lesson+"\nA second lesson.\n"); err != nil {
		t.Fatal(err)
	}

	endLeads(t, server, 10)

	session := testkit.WaitForValue(t, func() (store.Session, bool) {
		sessions := curatorSessions(t, server)
		return sessions[0], len(sessions) == 1 && sessions[0].EndedAt.Valid
	})
	prompt := promptTexts(t, server, session.ID)[0]
	_, versions, found := strings.Cut(prompt, "newest first.\n\n")
	versions, _, _ = strings.Cut(versions, "\n\n")
	lines := strings.Split(versions, "\n")
	if !found || len(lines) != 2 || !strings.HasSuffix(lines[0], ", curator, shared: Add: issue 41.") || !strings.HasSuffix(lines[1], ", owner, shared: ") {
		t.Errorf("versions = %q", versions)
	}
}

func TestTwoStartsDuringACuratorSessionGiveOneMoreCuratorSession(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectWith(t, fake, curatorScript, func(cfg *config.Config) { cfg.Roles.Curator.Max = 1 })
	holder := start(t, server, roleSpec(t, engine.CuratorRole))

	endLeads(t, server, 10)
	if sessions := curatorSessions(t, server); len(sessions) != 2 {
		t.Fatalf("Curators after 10 sessions = %+v", sessions)
	}
	endLeads(t, server, 12)
	if _, err := server.Engine.CloseWorkstreamWontDo(t.Context(), shop, 12); err != nil {
		t.Fatal(err)
	}
	if sessions := curatorSessions(t, server); len(sessions) != 2 {
		t.Fatalf("Curators during the first session = %+v", sessions)
	}
	waitForPolls(t, fake)
	end(t, holder, "done")

	testkit.WaitFor(t, func() bool {
		sessions := curatorSessions(t, server)
		return len(sessions) == 3 && sessions[2].EndedAt.Valid
	})
	waitForPolls(t, fake)
	if sessions := curatorSessions(t, server); len(sessions) != 3 {
		t.Errorf("Curators = %+v", sessions)
	}
}

func TestTheClaudeCodeMemoryOfALeadIsInTheDirectoryOfItsProject(t *testing.T) {
	t.Parallel()
	got := engine.ClaudeMemoryDir("/Users/a", "/Users/a/.mobius/leads/O/R/230")
	if want := "/Users/a/.claude/projects/-Users-a--mobius-leads-O-R-230/memory"; got != want {
		t.Errorf("directory = %s, want %s", got, want)
	}
}

func TestTheClaudeCodeMemoryDirectoryReplacesEachCharacterThatIsNotALetterOrADigit(t *testing.T) {
	t.Parallel()
	got := engine.ClaudeMemoryDir("/home/john_doe", "/home/john_doe/my data/leads/O/my_repo/12")
	if want := "/home/john_doe/.claude/projects/-home-john-doe-my-data-leads-O-my-repo-12/memory"; got != want {
		t.Errorf("directory = %s, want %s", got, want)
	}
}

func writeNotes(t *testing.T, dir, name, text string) string {
	t.Helper()
	if err := os.MkdirAll(dir, 0o750); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestThePromptOfTheCuratorHasTheNotesOfTheLeadsThatChangedAfterTheLastDoneCurator(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	server, dataDir := connect(t, testkit.NewFakeGitHub(t), curatorScript)
	twelve := filepath.Join(dataDir, "leads", "owner", "shop", "12")
	thirteen := filepath.Join(dataDir, "leads", "owner", "shop", "13")
	index := writeNotes(t, twelve, "MEMORY.md", "- Index of twelve.")
	writeNotes(t, twelve, "ignored.txt", "- Not a note.")
	plans := writeNotes(t, engine.ClaudeMemoryDir(home, twelve), "plans.md", "- Plans use cents.")
	writeNotes(t, thirteen, "MEMORY.md", "- First of thirteen.")
	prompt := func(session store.Session) string {
		t.Helper()
		return promptTexts(t, server, session.ID)[0]
	}
	waitForEnd := func(count int) store.Session {
		t.Helper()
		return testkit.WaitForValue(t, func() (store.Session, bool) {
			sessions := curatorSessions(t, server)
			return sessions[count-1], len(sessions) == count && sessions[count-1].EndedAt.Valid
		})
	}

	endLeads(t, server, 10)

	first := prompt(waitForEnd(1))
	for _, part := range []string{
		"# Notes of the Lead of Workstream 12\n\n## " + index + "\n\n- Index of twelve.\n\n## " + plans + "\n\n- Plans use cents.\n\n",
		"# Notes of the Lead of Workstream 13\n\n## " + filepath.Join(thirteen, "MEMORY.md") + "\n\n- First of thirteen.\n\n",
	} {
		if !strings.Contains(first, part) {
			t.Errorf("%q is not in %s", part, first)
		}
	}
	if strings.Contains(first, "Not a note.") {
		t.Errorf("a file that is not .md is in %s", first)
	}

	writeNotes(t, thirteen, "MEMORY.md", "- Second of thirteen.")
	end(t, start(t, server, roleSpec(t, engine.CuratorRole)), "failed")
	endLeads(t, server, 9)
	if sessions := curatorSessions(t, server); len(sessions) != 2 {
		t.Fatalf("Curators after a failed Curator and 9 sessions = %+v", sessions)
	}
	endLeads(t, server, 1)

	second := prompt(waitForEnd(3))
	if !strings.Contains(second, "# Notes of the Lead of Workstream 13\n\n## "+filepath.Join(thirteen, "MEMORY.md")+"\n\n- Second of thirteen.\n\n") {
		t.Errorf("the changed notes are not in %s", second)
	}
	if strings.Contains(second, "Workstream 12") {
		t.Errorf("the notes of a Workstream with no change are in %s", second)
	}
}

func stamp(at time.Time) string {
	return at.UTC().Format(time.RFC3339Nano)
}

// addSession adds a session of role in the Workstream #12 that starts at startedAt. A session with a reason ends one
// second later. An issue of 0 is no issue.
func addSession(t *testing.T, server *testserver.Server, role string, issue int64, startedAt time.Time, reason string) int64 {
	t.Helper()
	var endedAt, endReason sql.NullString
	if reason != "" {
		endedAt = sql.NullString{String: stamp(startedAt.Add(time.Second)), Valid: true}
		endReason = sql.NullString{String: reason, Valid: true}
	}
	result, err := server.DB.Exec(
		"INSERT INTO sessions (role, harness, model, organization, repository, workstream_repository, workstream, issue, started_at, ended_at, end_reason) VALUES (?, 'fake', 'fake', 'owner', ?, ?, 12, ?, ?, ?, ?)",
		role, shop, shop, sql.NullInt64{Int64: issue, Valid: issue != 0}, stamp(startedAt), endedAt, endReason)
	if err != nil {
		t.Fatal(err)
	}
	id, err := result.LastInsertId()
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func addTranscript(t *testing.T, server *testserver.Server, session int64, at time.Time, kind string, row any) {
	t.Helper()
	data, err := json.Marshal(row)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := server.DB.Exec("INSERT INTO transcript (session, time, kind, json) VALUES (?, ?, ?, ?)", session, stamp(at), kind, string(data)); err != nil {
		t.Fatal(err)
	}
}

func addCall(t *testing.T, server *testserver.Server, session int64, at time.Time, tool string, arguments any) {
	t.Helper()
	addTranscript(t, server, session, at, "mcp_call", map[string]any{"tool": tool, "arguments": arguments, "result": "ok"})
}

func addChat(t *testing.T, server *testserver.Server, author, text string, at time.Time) {
	t.Helper()
	if _, err := server.DB.Exec("INSERT INTO chat_messages (organization, repository, workstream, author, time, text) VALUES ('owner', ?, 12, ?, ?, ?)", shop, author, stamp(at), text); err != nil {
		t.Fatal(err)
	}
}

// addProblems adds one item of each kind at the time at: an Owner message after a Lead reply, a cannot_do, a hung
// session with a retry prompt, a task with a fix round of the Lead and a review with findings. The texts have the marker.
func addProblems(t *testing.T, server *testserver.Server, marker string, at time.Time) {
	t.Helper()
	addChat(t, server, "Lead", "Lead reply "+marker, at)
	addChat(t, server, "Owner", "Owner correction "+marker, at.Add(time.Second))
	implementer := addSession(t, server, engine.ImplementerRole, 41, at, "hung")
	addCall(t, server, implementer, at, "cannot_do", map[string]string{"reason": "Cannot do " + marker})
	addTranscript(t, server, implementer, at, "prompt", map[string]string{"text": "You had no activity for 15 minutes. Tell Mobius your state.\n\nRetry " + marker})
	lead := addSession(t, server, engine.LeadRole, 0, at, "done")
	addCall(t, server, lead, at, "start_fix_round", map[string]any{"n": 41, "findings": "Fix round " + marker})
	reviewer := addSession(t, server, engine.ReviewerRole, 41, at, "done")
	addCall(t, server, reviewer, at, "submit_review", map[string]any{
		"body":     "Review summary " + marker,
		"comments": []map[string]any{{"path": "plan.go", "line": 7, "body": "Finding " + marker}},
	})
}

// nextCuratorPrompt ends 10 Lead sessions, waits for the count-th Curator session to end, and gives its first prompt.
func nextCuratorPrompt(t *testing.T, server *testserver.Server, count int) string {
	t.Helper()
	endLeads(t, server, 10)
	session := testkit.WaitForValue(t, func() (store.Session, bool) {
		sessions := curatorSessions(t, server)
		return sessions[count-1], len(sessions) >= count && sessions[count-1].EndedAt.Valid
	})
	return promptTexts(t, server, session.ID)[0]
}

func TestThePromptOfTheCuratorHasEachKindOfItemOfTheSessionsOfTheRepository(t *testing.T) {
	t.Parallel()
	server, _ := connect(t, testkit.NewFakeGitHub(t), curatorScript)
	addProblems(t, server, "alpha", time.Now().Add(-time.Hour))

	prompt := nextCuratorPrompt(t, server, 1)

	for _, part := range []string{
		"# Messages of the Owner in the Lead chats",
		"Lead:\nLead reply alpha\n\nOwner:\nOwner correction alpha",
		"# Results of cannot_do",
		"implementer, issue #41, ",
		"Cannot do alpha",
		"# Hung sessions",
		"Session ",
		"# Retry prompts after a hang",
		"Retry alpha",
		"# Fix rounds that repeat",
		"Issue #41, 2 fix rounds",
		"Findings of the Lead, ",
		"Fix round alpha",
		"Findings of the Reviewer, ",
		"# Review findings",
		"Review summary alpha\n- plan.go:7: Finding alpha",
	} {
		if !strings.Contains(prompt, part) {
			t.Errorf("%q is not in %s", part, prompt)
		}
	}
}

func TestThePromptOfTheCuratorHasNoCheckPromptInTheRetryPrompts(t *testing.T) {
	t.Parallel()
	server, _ := connect(t, testkit.NewFakeGitHub(t), curatorScript)
	at := time.Now().Add(-time.Hour)
	addProblems(t, server, "alpha", at)
	checked := addSession(t, server, engine.ImplementerRole, 42, at, "done")
	addTranscript(t, server, checked, at, "prompt", map[string]any{"text": "You had no activity for 15 minutes. Tell Mobius your state.\n\nCheck beta", "check": true})

	prompt := nextCuratorPrompt(t, server, 1)

	if !strings.Contains(prompt, "Retry alpha") || strings.Contains(prompt, "Check beta") {
		t.Errorf("prompt = %s", prompt)
	}
}

// requestScript plays a Coordinator that tells the Curator for a message of the Owner, and a Curator that adds a lesson
// for the request.
const requestScript = approvalSeen + `
[[prompts]]
when = "# Curator message"
reply = ["I told the Owner."]

[[prompts]]
when = "# Requests of the Owner"
call = { tool = "edit_memory", arguments = { file = "shared", old = "", new = "Run make fmt before each commit.\n", reason = "Add: request 1 of the Owner." } }
reply = ["Added the lesson."]

[[prompts]]
when = "Remember the format rule."
call = { tool = "tell_curator", arguments = { repository = "owner/shop", text = "Add the lesson: run make fmt before each commit." } }
`

func TestATellCuratorCallStartsACuratorWithTheRequestAndTheResultGoesToTheCoordinatorChat(t *testing.T) {
	t.Parallel()
	server, _ := connect(t, testkit.NewFakeGitHub(t), requestScript)

	sendChat(t, server, coordinatorChat, "Remember the format rule.")
	approveNext(t, server, 1)

	curator := testkit.WaitForValue(t, func() (store.Session, bool) {
		sessions := curatorSessions(t, server)
		if len(sessions) != 1 {
			return store.Session{}, false
		}
		return sessions[0], sessions[0].EndedAt.Valid
	})
	prompts := promptTexts(t, server, curator.ID)
	if curator.EndReason.String != "done" || len(prompts) != 1 {
		t.Fatalf("session = %+v, prompts = %q", curator, prompts)
	}
	inOrder(t, prompts[0],
		"You are a Curator",
		"# Requests of the Owner\n\n## Request 1\n\nAdd the lesson: run make fmt before each commit.\n\n",
	)
	if got := memoryReasons(t, server); len(got) != 1 || got[0] != "Add: request 1 of the Owner." {
		t.Errorf("reasons = %q", got)
	}
	result := fmt.Sprintf("# Curator message\n\nResult of the Curator %d on the requests of the Owner:\n\n"+
		"- Add the lesson: run make fmt before each commit.\n\n"+
		"The Curator changed the memory files. The reasons of the changes:\n\n"+
		"- shared: Add: request 1 of the Owner.\n\n"+
		"Reply of the Curator:\n\nAdded the lesson.Saved the memory file shared. It has 1 of 200 lines and 33 of 16384 bytes, and 16351 bytes are free.", curator.ID)
	testkit.WaitFor(t, func() bool {
		for _, session := range chatSessions(t, server, coordinatorChat, engine.CoordinatorRole) {
			if slices.ContainsFunc(promptTexts(t, server, session.ID), func(prompt string) bool { return strings.HasSuffix(prompt, result) }) {
				return true
			}
		}
		return false
	})
	waitForChat(t, server, coordinatorChat, "Coordinator", "I told the Owner.")
	for _, line := range chatLines(t, server, coordinatorChat) {
		if line.Author == "Curator" {
			t.Errorf("the chat shows the message %+v", line)
		}
	}
}

func TestTheLeadReplyBeforeAnOwnerMessageCanBeATellOwnerMessage(t *testing.T) {
	t.Parallel()
	server, _ := connect(t, testkit.NewFakeGitHub(t), curatorScript)
	at := time.Now().Add(-time.Hour)
	addChat(t, server, "Lead", "Old Lead reply", at)
	addChat(t, server, "tell_owner", "I will skip the tests of #12", at.Add(time.Second))
	addChat(t, server, "Owner", "No, never skip the tests", at.Add(2*time.Second))

	prompt := nextCuratorPrompt(t, server, 1)

	if !strings.Contains(prompt, "Lead:\nI will skip the tests of #12\n\nOwner:\nNo, never skip the tests") {
		t.Errorf("the tell_owner message is not before the Owner message in %s", prompt)
	}
}

func TestTheFixRoundsThatRepeatCanComeOnlyFromReviews(t *testing.T) {
	t.Parallel()
	server, _ := connect(t, testkit.NewFakeGitHub(t), curatorScript)
	at := time.Now().Add(-time.Hour)
	reviewer := addSession(t, server, engine.ReviewerRole, 52, at, "done")
	for round := 1; round <= 2; round++ {
		addCall(t, server, reviewer, at, "submit_review", map[string]any{
			"body":     fmt.Sprintf("Review %d", round),
			"comments": []map[string]any{{"path": "plan.go", "line": round, "body": fmt.Sprintf("Finding %d", round)}},
		})
	}
	other := addSession(t, server, engine.ReviewerRole, 53, at, "done")
	addCall(t, server, other, at, "submit_review", map[string]any{
		"body":     "Review of the other issue",
		"comments": []map[string]any{{"path": "plan.go", "line": 1, "body": "Other finding"}},
	})

	prompt := nextCuratorPrompt(t, server, 1)

	for _, part := range []string{"Issue #52, 2 fix rounds", "- plan.go:1: Finding 1", "- plan.go:2: Finding 2"} {
		if !strings.Contains(prompt, part) {
			t.Errorf("%q is not in %s", part, prompt)
		}
	}
	if strings.Contains(prompt, "Issue #53, ") {
		t.Errorf("a task with one fix round is in %s", prompt)
	}
}

func TestTheFixRoundsThatRepeatHaveTheNewestRoundsOnly(t *testing.T) {
	t.Parallel()
	server, _ := connect(t, testkit.NewFakeGitHub(t), curatorScript)
	at := time.Now().Add(-time.Hour)
	reviewer := addSession(t, server, engine.ReviewerRole, 52, at, "done")
	for round := 1; round <= 8; round++ {
		addCall(t, server, reviewer, at.Add(time.Duration(round)*time.Second), "submit_review", map[string]any{
			"body":     fmt.Sprintf("Review %d", round),
			"comments": []map[string]any{{"path": "plan.go", "line": round, "body": fmt.Sprintf("Finding %d", round)}},
		})
	}

	prompt := nextCuratorPrompt(t, server, 1)

	for _, part := range []string{"Issue #52, 8 fix rounds", "Mobius left out the 2 oldest rounds.", "- plan.go:3: Finding 3", "- plan.go:8: Finding 8"} {
		if !strings.Contains(prompt, part) {
			t.Errorf("%q is not in %s", part, prompt)
		}
	}
	_, rounds, _ := strings.Cut(prompt, "# Fix rounds that repeat")
	rounds, _, _ = strings.Cut(rounds, "# Review findings")
	for _, part := range []string{"- plan.go:1: Finding 1", "- plan.go:2: Finding 2"} {
		if strings.Contains(rounds, part) {
			t.Errorf("%q is in %s", part, rounds)
		}
	}
}

func TestThePromptOfTheCuratorHasNoItemOfASessionBeforeTheLastDoneCurator(t *testing.T) {
	t.Parallel()
	server, _ := connect(t, testkit.NewFakeGitHub(t), curatorScript)
	now := time.Now()
	addProblems(t, server, "stale", now.Add(-3*time.Hour))
	addSession(t, server, engine.CuratorRole, 0, now.Add(-2*time.Hour), "done")
	addProblems(t, server, "new", now.Add(-time.Hour))

	prompt := nextCuratorPrompt(t, server, 2)

	if !strings.Contains(prompt, "Owner correction new") {
		t.Errorf("the items after the Curator are not in %s", prompt)
	}
	if strings.Contains(prompt, "stale") {
		t.Errorf("an item before the Curator is in %s", prompt)
	}
}

func TestAFailedCuratorDoesNotHideTheItemsFromTheNextCurator(t *testing.T) {
	t.Parallel()
	server, _ := connect(t, testkit.NewFakeGitHub(t), curatorScript)
	now := time.Now()
	addProblems(t, server, "stale", now.Add(-5*time.Hour))
	addSession(t, server, engine.CuratorRole, 0, now.Add(-4*time.Hour), "done")
	addProblems(t, server, "between", now.Add(-3*time.Hour))
	addSession(t, server, engine.CuratorRole, 0, now.Add(-2*time.Hour), "failed")

	prompt := nextCuratorPrompt(t, server, 3)

	if !strings.Contains(prompt, "Owner correction between") {
		t.Errorf("the items between the done Curator and the failed Curator are not in %s", prompt)
	}
	if strings.Contains(prompt, "stale") {
		t.Errorf("an item before the done Curator is in %s", prompt)
	}
}

func TestThePromptOfTheCuratorCutsALongTextAndLeavesOutTheOldestItems(t *testing.T) {
	t.Parallel()
	server, _ := connect(t, testkit.NewFakeGitHub(t), curatorScript)
	now := time.Now().Add(-time.Hour)
	addChat(t, server, "Owner", strings.Repeat("a", 1000)+"b", now)
	implementer := addSession(t, server, engine.ImplementerRole, 41, now, "done")
	for i := range 21 {
		addCall(t, server, implementer, now.Add(time.Duration(i)*time.Second), "cannot_do", map[string]string{"reason": fmt.Sprintf("Reason %02d", i)})
	}

	prompt := nextCuratorPrompt(t, server, 1)

	if !strings.Contains(prompt, "Owner:\n"+strings.Repeat("a", 1000)+" (cut)\n") {
		t.Errorf("the long text is not cut in %s", prompt)
	}
	if !strings.Contains(prompt, "Mobius left out the 1 oldest items.") || strings.Contains(prompt, "Reason 00") || !strings.Contains(prompt, "Reason 20") {
		t.Errorf("the oldest item is not left out in %s", prompt)
	}
}

func TestTellCuratorRefusesABadInput(t *testing.T) {
	t.Parallel()
	server, _ := connect(t, testkit.NewFakeGitHub(t), approvalSeen+`
[[prompts]]
when = "1. "
call = { tool = "tell_curator", arguments = { repository = "owner/shop", text = "Add the lesson." } }

[[prompts]]
when = "2. "
call = { tool = "tell_curator", arguments = { repository = "owner/shop", text = " " } }

[[prompts]]
when = "3. "
call = { tool = "tell_curator", arguments = { repository = "owner/other", text = "Add the lesson." } }

[[prompts]]
when = "4. "
call = { tool = "tell_curator", arguments = { repository = "other/shop", text = "Add the lesson." } }
`)
	chat := engine.OpenRequest{Role: engine.CoordinatorRole, Organization: "owner", Dir: t.TempDir()}

	var got []string
	for _, prompt := range []string{"2. ", "3. ", "4. "} {
		got = append(got, reply(t, server, run(t, server, chat, prompt)))
	}

	want := []string{
		"error: text must not be empty.",
		"error: The Mobius App has no access to owner/other.",
		"error: The Mobius App has no access to other/shop.",
	}
	if !slices.Equal(got, want) {
		t.Errorf("errors = %q, want %q", got, want)
	}
	if actions := actionRows(t, server); len(actions) != 0 {
		t.Errorf("actions = %+v", actions)
	}
	if sessions := curatorSessions(t, server); len(sessions) != 0 {
		t.Errorf("Curators = %+v", sessions)
	}
}

func TestTwoRequestsDuringACuratorSessionGoToOneMoreCurator(t *testing.T) {
	t.Parallel()
	script := approvalSeen + `
[[prompts]]
when = "# Curator message"
reply = ["I told the Owner."]

[[prompts]]
when = "You are a Curator"
reply = ["The memory file is up to date."]
` +
		"[[prompts]]\nwhen = \"1. \"\ncall = { tool = \"tell_curator\", arguments = { repository = \"owner/shop\", text = \"First request.\" } }\n\n" +
		"[[prompts]]\nwhen = \"2. \"\ncall = { tool = \"tell_curator\", arguments = { repository = \"owner/shop\", text = \"Second request.\" } }\n\n" +
		"[[prompts]]\nwhen = \"3. \"\ncall = { tool = \"tell_curator\", arguments = { repository = \"owner/shop\", text = \"Third request.\" } }\n"
	server, _ := connectWith(t, testkit.NewFakeGitHub(t), script, func(cfg *config.Config) { cfg.Roles.Curator.Max = 1 })
	holder := start(t, server, roleSpec(t, engine.CuratorRole))
	chat := engine.OpenRequest{Role: engine.CoordinatorRole, Organization: "owner", Dir: t.TempDir()}

	for i, prompt := range []string{"1. ", "2. ", "3. "} {
		run(t, server, chat, prompt)
		approveNext(t, server, i+1)
	}

	end(t, holder, "done")
	sessions := testkit.WaitForValue(t, func() ([]store.Session, bool) {
		sessions := curatorSessions(t, server)
		return sessions, len(sessions) == 3 && sessions[2].EndedAt.Valid
	})
	first, second := promptTexts(t, server, sessions[1].ID)[0], promptTexts(t, server, sessions[2].ID)[0]
	if !strings.Contains(first, "## Request 1\n\nFirst request.\n\n") || strings.Contains(first, "Second request.") {
		t.Errorf("prompt of the first Curator = %s", first)
	}
	if !strings.Contains(second, "## Request 1\n\nSecond request.\n\n## Request 2\n\nThird request.\n\n") || strings.Contains(second, "First request.") {
		t.Errorf("prompt of the second Curator = %s", second)
	}
}

const requestReplies = `
[[prompts]]
when = "# Curator message"
reply = ["I told the Owner."]

[[prompts]]
when = "# Requests of the Owner"
reply = ["The memory file is up to date."]
`

func requestCount(t *testing.T, server *testserver.Server) int {
	t.Helper()
	var count int
	if err := server.DB.QueryRow("SELECT count(*) FROM curator_requests").Scan(&count); err != nil {
		t.Fatal(err)
	}
	return count
}

func TestARestartStartsACuratorForTheRequestsThatWaitAndTheResultGoesToTheCoordinatorChat(t *testing.T) {
	t.Parallel()
	server, _ := connectWith(t, testkit.NewFakeGitHub(t), requestReplies, func(cfg *config.Config) {
		seed(t, cfg.DataDir, `INSERT INTO curator_requests (repository, text) VALUES ('owner/shop', 'Add the lesson.')`)
	})

	curator := testkit.WaitForValue(t, func() (store.Session, bool) {
		sessions := curatorSessions(t, server)
		if len(sessions) != 1 {
			return store.Session{}, false
		}
		return sessions[0], sessions[0].EndedAt.Valid
	})
	prompts := promptTexts(t, server, curator.ID)
	if len(prompts) != 1 || !strings.Contains(prompts[0], "# Requests of the Owner\n\n## Request 1\n\nAdd the lesson.\n\n") {
		t.Errorf("prompts = %q", prompts)
	}
	waitForChat(t, server, coordinatorChat, "Coordinator", "I told the Owner.")
	if got := requestCount(t, server); got != 0 {
		t.Errorf("requests = %d", got)
	}
}

func TestACuratorThatFailsToGetASlotSendsTheFailureToTheCoordinatorChat(t *testing.T) {
	t.Parallel()
	server, _ := connectWith(t, testkit.NewFakeGitHub(t), approvalSeen+requestReplies+call("tell_curator", `{ repository = "owner/shop", text = "Add the lesson." }`), func(cfg *config.Config) {
		seed(t, cfg.DataDir, `CREATE TRIGGER no_start BEFORE UPDATE OF started_at ON sessions WHEN NEW.role = 'curator'
			BEGIN SELECT RAISE(ABORT, 'no start'); END`)
	})
	chat := engine.OpenRequest{Role: engine.CoordinatorRole, Organization: "owner", Dir: t.TempDir()}

	run(t, server, chat, "Remember the format rule.")
	approveNext(t, server, 1)

	testkit.WaitFor(t, func() bool {
		for _, session := range chatSessions(t, server, coordinatorChat, engine.CoordinatorRole) {
			if slices.ContainsFunc(promptTexts(t, server, session.ID), func(prompt string) bool {
				return strings.Contains(prompt, "- Add the lesson.\n\nThe Curator did not change the memory files.\n\nThe Curator failed:")
			}) {
				return true
			}
		}
		return false
	})
	if got := requestCount(t, server); got != 0 {
		t.Errorf("requests = %d", got)
	}
}

func TestTheCuratorGetsMobiusRoleFilesAndPromptSection(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	gate := filepath.Join(t.TempDir(), "gate")
	script := fmt.Sprintf(`
[[prompts]]
when = "You are a Curator"
shell = '''until [ -e %s ]; do sleep 0.01; done'''
reply = ["The memory file is up to date."]
`, gate) + curatorScript
	server, dataDir := connect(t, fake, script)
	endLeads(t, server, 10)

	curator := testkit.WaitForValue(t, func() (store.Session, bool) {
		sessions := curatorSessions(t, server)
		if len(sessions) == 1 {
			return sessions[0], true
		}
		return store.Session{}, false
	})

	scratchDir := filepath.Join(dataDir, "scratch", itoa(curator.ID))
	leadFile := filepath.Join(scratchDir, "roles", "lead.md")
	curatorFile := filepath.Join(scratchDir, "roles", "curator.md")

	prompts := testkit.WaitForValue(t, func() ([]string, bool) {
		p := promptTexts(t, server, curator.ID)
		return p, len(p) > 0
	})
	firstPrompt := prompts[0]

	leadData, err := os.ReadFile(filepath.Clean(leadFile))
	if err != nil {
		t.Fatal(err)
	}
	leadContent := string(leadData)

	leadPromptData, err := os.ReadFile(filepath.Clean(filepath.Join("prompts", "lead.md")))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(leadContent, string(leadPromptData)) {
		t.Errorf("lead.md does not contain lead.md text: %s", leadContent)
	}
	if !strings.Contains(leadContent, "update_blockers") || !strings.Contains(leadContent, "Set the open blockers of an existing issue") {
		t.Errorf("lead.md does not contain name and description of update_blockers: %s", leadContent)
	}

	curatorData, err := os.ReadFile(filepath.Clean(curatorFile))
	if err != nil {
		t.Fatal(err)
	}
	curatorContent := string(curatorData)
	if !strings.Contains(curatorContent, "search_issues") || !strings.Contains(curatorContent, "report_gap") {
		t.Errorf("curator.md does not contain search_issues and report_gap: %s", curatorContent)
	}

	if !strings.Contains(firstPrompt, "# Mobius roles\n\n") {
		t.Errorf("first prompt missing # Mobius roles section: %s", firstPrompt)
	}
	for _, role := range engine.MemoryRoleFiles {
		rolePath := filepath.Join(scratchDir, "roles", role+".md")
		if !strings.Contains(firstPrompt, rolePath) {
			t.Errorf("first prompt does not contain role path %s", rolePath)
		}
	}
	if !strings.Contains(firstPrompt, "update_blockers") {
		t.Errorf("first prompt does not contain update_blockers in tool names")
	}

	if err := os.WriteFile(gate, nil, 0o600); err != nil {
		t.Fatal(err)
	}

	testkit.WaitFor(t, func() bool {
		sessions := curatorSessions(t, server)
		return len(sessions) == 1 && sessions[0].EndReason.String == "done"
	})

	if _, err := os.Stat(scratchDir); !os.IsNotExist(err) {
		t.Errorf("scratch folder %s still exists after session: %v", scratchDir, err)
	}
}

func TestReportGapAddsCuratorMessageToCoordinatorChatAndRefusesRepeat(t *testing.T) {
	t.Parallel()
	gapText := "The Lead needs a tool to check widget prices."
	script := fmt.Sprintf(`
[[prompts]]
when = "Report first"
call = { tool = "report_gap", arguments = { text = %q } }

[[prompts]]
when = "Report second"
call = { tool = "report_gap", arguments = { text = %q } }
`, gapText, gapText)
	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, script)

	session := run(t, server, roleSpec(t, engine.CuratorRole), "Report first", "Report second")

	calls := mcpCalls(t, server, session)
	if len(calls) != 2 {
		t.Fatalf("calls = %v", calls)
	}
	if calls[0]["result"] != "Posted the gap report in the Coordinator chat." {
		t.Errorf("call 1 result = %v", calls[0]["result"])
	}
	if calls[1]["error"] != "Mobius already posted this gap report. Do not call report_gap again for it." {
		t.Errorf("call 2 error = %v", calls[1]["error"])
	}

	rows, err := server.DB.Query("SELECT text FROM chat_messages WHERE organization = 'owner' AND repository = '' AND workstream = 0 AND author = 'Curator' ORDER BY id")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	var messages []string
	for rows.Next() {
		var text string
		if err := rows.Scan(&text); err != nil {
			t.Fatal(err)
		}
		messages = append(messages, text)
	}
	want := fmt.Sprintf("Gap of Mobius from the Curator %d of %s:\n\n%s", session, shop, gapText)
	if len(messages) != 1 || messages[0] != want {
		t.Errorf("messages = %v, want [%q]", messages, want)
	}
}

func TestThePromptOfTheCuratorGivesTheSizesOfEachMemoryFile(t *testing.T) {
	t.Parallel()
	server, dataDir := connect(t, testkit.NewFakeGitHub(t), curatorScript)
	sharedPath := filepath.Join(dataDir, "memory", shop+".md")
	if err := os.MkdirAll(filepath.Dir(sharedPath), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sharedPath, []byte(strings.Repeat("A", 17000)), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := server.Engine.SaveMemory(t.Context(), shop, engine.ImplementerRole, "owner", "", strings.Repeat("B", 100)); err != nil {
		t.Fatal(err)
	}
	if err := server.Engine.SaveMemory(t.Context(), shop, engine.ReviewerRole, "owner", "", strings.Repeat("C", 4096)); err != nil {
		t.Fatal(err)
	}

	prompt := nextCuratorPrompt(t, server, 1)

	inOrder(t, prompt,
		"# Memory\n\n",
		"# Memory of the roles\n\n",
		"# Memory file sizes\n\n"+
			"- shared: 17000 of 16384 bytes, and the file is 616 bytes above the limit.\n"+
			"- lead: 0 of 4096 bytes, and 4096 bytes are free.\n"+
			"- implementer: 100 of 4096 bytes, and 3996 bytes are free.\n"+
			"- reviewer: 4096 of 4096 bytes, and 0 bytes are free.\n"+
			"- judge: 0 of 4096 bytes, and 4096 bytes are free.\n"+
			"- researcher: 0 of 4096 bytes, and 4096 bytes are free.\n"+
			"- diagnoser: 0 of 4096 bytes, and 4096 bytes are free.\n"+
			"- curator: 0 of 4096 bytes, and 4096 bytes are free.\n\n",
	)
}
