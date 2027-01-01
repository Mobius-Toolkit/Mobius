package engine

import (
	"context"
	_ "embed"
	"path/filepath"
	"slices"
	"strconv"

	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

//go:embed prompts/curator_skills.md
var curatorSkillsPrompt string

// startSkillsCuratorLocked starts the Curator of the skill repository of organization when curatorEvery sessions of the
// organization ended since the last Curator session of the skill repository. It does nothing when the organization has
// no skill repository or when start has it. The caller holds curatorsMu.
func (e *Engine) startSkillsCuratorLocked(ctx context.Context, organization string, start []string) error {
	skills, ok := e.github.SkillRepository(organization)
	if !ok || slices.Contains(start, skills.FullName) {
		return nil
	}
	ended, err := e.queries.CountOrganizationSessionsEndedSinceCurator(ctx, store.CountOrganizationSessionsEndedSinceCuratorParams{
		Organization:      organization,
		CuratorRepository: skills.FullName,
	})
	if err != nil || ended < curatorEvery {
		return err
	}
	return e.startCuratorLocked(ctx, skills.FullName)
}

// curatorScratch gives the directory of the files of the Curator session id.
func curatorScratch(dataDir string, id int64) string {
	return filepath.Join(dataDir, "scratch", strconv.FormatInt(id, 10))
}
