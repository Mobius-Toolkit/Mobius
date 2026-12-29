package engine_test

import (
	"os"
	"path/filepath"
	"strconv"
	"testing"
)

// agentStarts gives the number of session/new requests that the fake agents received.
func agentStarts(t *testing.T, dataDir string) int {
	t.Helper()
	text, err := os.ReadFile(filepath.Clean(filepath.Join(dataDir, "harnesses", "starts")))
	if err != nil {
		t.Fatal(err)
	}
	starts, err := strconv.Atoi(string(text))
	if err != nil {
		t.Fatal(err)
	}
	return starts
}

// releaseHarnessReads lets each start of the hold script continue.
func releaseHarnessReads(t *testing.T, dataDir string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dataDir, "harnesses", "session_new_release"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
}
