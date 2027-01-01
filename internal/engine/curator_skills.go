package engine

import (
	_ "embed"
	"path/filepath"
	"strconv"
)

//go:embed prompts/curator_skills.md
var curatorSkillsPrompt string

// curatorScratch gives the directory of the files of the Curator session id.
func curatorScratch(dataDir string, id int64) string {
	return filepath.Join(dataDir, "scratch", strconv.FormatInt(id, 10))
}
