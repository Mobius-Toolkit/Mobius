package engine

import (
	"context"
	"database/sql"
	_ "embed"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

//go:embed prompts/curator.md
var curatorPrompt string

// maintenanceIssues is the maximum number of task issues that a Curator session creates.
const maintenanceIssues = 3

type tellCuratorInput struct {
	Repository string `json:"repository"`
	Text       string `json:"text"`
}

type editMemoryInput struct {
	File   string `json:"file"`
	Old    string `json:"old"`
	New    string `json:"new"`
	Reason string `json:"reason"`
}

// maintenanceWorkstream gives the number of the maintenance Workstream of repository: the open Workstream with
// the maintenance setting and the lowest number. It gives 0 when repository has none.
func (e *Engine) maintenanceWorkstream(ctx context.Context, repository github.Repository) (int64, error) {
	number, err := e.queries.GetMaintenanceWorkstream(ctx, repository.FullName)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	return number, err
}

// organizationMaintenance gives the maintenance Workstream of the organization: the issue repository, and the number of
// its maintenance Workstream, or 0 when it has none. It gives a refusal when Mobius has no issue repository for the
// organization.
func (e *Engine) organizationMaintenance(ctx context.Context, organization string) (issueAt, error) {
	repository, err := e.workstreamRepository(ctx, organization)
	if err != nil {
		return issueAt{}, err
	}
	number, err := e.maintenanceWorkstream(ctx, repository)
	return issueAt{repository, number}, err
}

func (e *Engine) checkTellCurator(c caller, input tellCuratorInput) error {
	if empty(input.Text) {
		return refuse("text must not be empty.")
	}
	_, err := e.organizationRepository(c.organization, input.Repository)
	return err
}

// tellCurator saves the request of the Owner and gives it to a Curator of the repository of the input. While a Curator
// of the repository runs, the request waits for the next Curator. The result goes to the Coordinator chat.
func (e *Engine) tellCurator(ctx context.Context, c caller, _ github.Repository, input tellCuratorInput) (string, error) {
	if err := e.checkTellCurator(c, input); err != nil {
		return "", err
	}
	id, err := e.queries.AddCuratorRequest(ctx, store.AddCuratorRequestParams{Repository: input.Repository, Text: input.Text})
	if err != nil {
		return "", err
	}
	if err := e.startCurator(ctx, input.Repository); err != nil {
		return "", errors.Join(err, e.queries.DeleteCuratorRequest(ctx, id))
	}
	return "Sent the request to the Curator. The result arrives later.", nil
}

// editMemory replaces the one occurrence of input.Old in input.File of the repository of c with input.New. An empty
// input.Old adds input.New at the end of the file. It saves input.Reason in the version.
func (e *Engine) editMemory(ctx context.Context, c caller, _ github.Repository, input editMemoryInput) (string, error) {
	if slices.Contains(c.agent.memoryEdits, input) {
		return "", refuse("Mobius already saved this edit. Do not call edit_memory again for it.")
	}
	answer, err := e.curatorEditMemory(ctx, c.repository, input.File, input.Old, input.New, input.Reason)
	if err != nil {
		return "", err
	}
	c.agent.memoryEdits = append(c.agent.memoryEdits, input)
	return answer, nil
}

// curatorRolesSection writes the role files for each role of memoryRoleFiles to a directory below scratch/
// and gives the prompt section for them.
func (e *Engine) curatorRolesSection(a *Agent) (string, error) {
	rolesDir := filepath.Join(curatorScratch(e.config.DataDir, a.id), "roles")
	if err := os.MkdirAll(rolesDir, 0o750); err != nil {
		return "", err
	}
	var section strings.Builder
	section.WriteString("# Mobius roles\n\n")
	for _, role := range memoryRoleFiles {
		callerRole := role
		if role == "lead" {
			callerRole = LeadRole
		}
		c := caller{role: callerRole, skills: true, maintenance: issueAt{number: 1}}
		tools := e.tools(c)
		if slices.Contains(backgroundRoles, c.role) {
			tools = append(tools, toolDef{
				Name:        "background_state",
				Description: "Tell Mobius if a background task of this session still runs. Call it with running before you end a turn while a task still runs, and call it when Mobius asks. Mobius continues to wait while you give the state running.",
			})
		}
		slices.SortFunc(tools, func(t1, t2 toolDef) int {
			return strings.Compare(t1.Name, t2.Name)
		})
		names := make([]string, len(tools))
		for i, t := range tools {
			names[i] = t.Name
		}
		path := filepath.Join(rolesDir, role+".md")
		fmt.Fprintf(&section, "- %s: %s\n", path, strings.Join(names, ", "))

		var content strings.Builder
		content.WriteString(rolePrompts[role])
		if !strings.HasSuffix(content.String(), "\n") {
			content.WriteString("\n")
		}
		content.WriteString("\n# Tools\n\n")
		for _, t := range tools {
			fmt.Fprintf(&content, "- `%s`: %s\n", t.Name, t.Description)
		}
		if err := os.WriteFile(path, []byte(content.String()), 0o600); err != nil {
			return "", err
		}
	}
	section.WriteString("\n")
	return section.String(), nil
}

var rolePrompts = map[string]string{
	"lead":        leadPrompt,
	"implementer": implementerPrompt,
	"reviewer":    reviewerPrompt,
	"judge":       judgePrompt,
	"researcher":  researcherPrompt,
	"diagnoser":   diagnoserPrompt,
	"curator":     curatorPrompt,
}

type reportGapInput struct {
	Text string `json:"text"`
}

func (e *Engine) reportGap(ctx context.Context, c caller, _ github.Repository, input reportGapInput) (string, error) {
	if empty(input.Text) {
		return "", refuse("text must not be empty.")
	}
	if slices.Contains(c.agent.reportedGaps, input.Text) {
		return "", refuse("Mobius already posted this gap report. Do not call report_gap again for it.")
	}
	message := fmt.Sprintf("Gap of Mobius from the Curator %d of %s:\n\n%s", c.session, c.repository, input.Text)
	if err := e.postChat(ctx, ChatKey{Organization: c.organization}, curatorAuthor, "", message, nil, nil, nil, false, 0); err != nil {
		return "", err
	}
	c.agent.reportedGaps = append(c.agent.reportedGaps, input.Text)
	return "Posted the gap report in the Coordinator chat.", nil
}
