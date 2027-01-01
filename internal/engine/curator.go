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
