package engine

import "testing"

func TestTheDrainCountComesFromTheTable(t *testing.T) {
	t.Parallel()
	e := researchEngine(t)
	if !e.tryTrack(JudgeRole) || !e.track(chatRole) {
		t.Fatal("a session was refused")
	}
	if n, err := e.queries.CountDrainSessions(t.Context()); err != nil || n != 2 {
		t.Fatalf("rows = %d, error = %v", n, err)
	}
	if got := e.Draining().Waiting; got != 2 {
		t.Errorf("waiting = %d, want 2", got)
	}

	e.untrack()

	if n, err := e.queries.CountDrainSessions(t.Context()); err != nil || n != 1 {
		t.Errorf("rows after untrack = %d, error = %v", n, err)
	}
	if got := e.Draining().Waiting; got != 1 {
		t.Errorf("waiting after untrack = %d, want 1", got)
	}
}
