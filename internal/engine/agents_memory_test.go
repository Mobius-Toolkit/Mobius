package engine_test

import (
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
)

func TestAgentsMemoryGivesTheMaxOfEachRole(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connectWith(t, fake, "", func(cfg *config.Config) {
		cfg.Roles.Implementer.Max = 3
		cfg.Roles.Researcher.Max = 1
	})

	memory, err := server.Engine.AgentsMemory(t.Context())

	if err != nil {
		t.Fatal(err)
	}
	if got := []int{memory.Maxes[engine.LeadRole], memory.Maxes[engine.ImplementerRole], memory.Maxes[engine.ResearcherRole]}; got[0] != 8 || got[1] != 3 || got[2] != 1 {
		t.Errorf("maxes of the Lead, the Implementer and the Researcher = %v, want [8 3 1]", got)
	}
	if len(memory.Maxes) != 10 || len(memory.Writing) != 0 {
		t.Errorf("memory = %+v, want 10 maxes and no writing chat", memory)
	}
}
