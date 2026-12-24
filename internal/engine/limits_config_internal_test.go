package engine

import (
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
)

func limits(t *testing.T) *config.Config {
	t.Helper()
	cfg, err := config.Parse([]byte(`
access_password = "correct horse"
trusted_users = ["owner"]

[roles]
lead        = { harness = "claude-code", model = "opus",    effort = "high" }
coordinator = { harness = "claude-code", model = "sonnet",  effort = "medium" }
triager     = { harness = "claude-code", model = "sonnet",  effort = "medium" }
implementer = { harness = "devin",       model = "swe-1.5", effort = "high" }
researcher  = { harness = "antigravity", model = "gemini-3-pro" }
reviewer    = { harness = "claude-code", model = "opus",    effort = "high" }
judge       = { harness = "claude-code", model = "haiku",   effort = "low" }
curator     = { harness = "claude-code", model = "sonnet",  effort = "medium" }
diagnoser   = { harness = "claude-code", model = "sonnet",  effort = "low" }
operator    = { harness = "claude-code", model = "sonnet",  effort = "medium" }
`))
	if err != nil {
		t.Fatal(err)
	}
	return cfg
}
