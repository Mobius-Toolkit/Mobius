package engine_test

import (
	"testing"
	"time"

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
	if len(memory.Maxes) != 10 || len(memory.Writing) != 0 || len(memory.Kept) != 0 {
		t.Errorf("memory = %+v, want 10 maxes and no writing chat and no kept session", memory)
	}
}

func TestAgentsMemoryGivesTheKeptSessionWithItsCloseTime(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := keptServer(t, fake, commits, noChange)
	before := time.Now()
	first := firstRound(t, server, fake)
	waitForKept(t, server, 41)

	memory := testkit.WaitForValue(t, func() (engine.AgentsMemory, bool) {
		memory, err := server.Engine.AgentsMemory(t.Context())
		return memory, err == nil && len(memory.Kept) == 1
	})

	if memory.Kept[0].Session != first.ID || memory.Kept[0].Until.Before(before.Add(60*time.Minute)) {
		t.Errorf("kept = %+v, want the session %d with a close time 60 minutes after the round", memory.Kept, first.ID)
	}
}
