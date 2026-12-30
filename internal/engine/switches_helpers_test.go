package engine_test

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/testkit/testserver"
)

type heldWork struct {
	Kind                 string `json:"kind"`
	Repository           string `json:"repository"`
	Issue                int64  `json:"issue"`
	Title                string `json:"title"`
	WorkstreamRepository string `json:"workstreamRepository"`
	Workstream           int64  `json:"workstream"`
	WorkstreamTitle      string `json:"workstreamTitle"`
	HeldAt               string `json:"heldAt"`
}

type switchesState struct {
	Start   bool       `json:"start"`
	Merge   bool       `json:"merge"`
	Repairs bool       `json:"repairs"`
	Held    []heldWork `json:"held"`
}

func getSwitches(t *testing.T, server *testserver.Server) switchesState {
	t.Helper()
	response, err := server.Client.Get(server.URL + "/api/switches")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/switches: status %d", response.StatusCode)
	}
	var body struct {
		Data switchesState `json:"data"`
	}
	if err := json.NewDecoder(response.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	return body.Data
}

// putSwitch sets the switch kind and gives the status of the answer.
func putSwitch(t *testing.T, server *testserver.Server, kind string, on bool) int {
	t.Helper()
	body := `{"on": false}`
	if on {
		body = `{"on": true}`
	}
	request, err := http.NewRequestWithContext(t.Context(), http.MethodPut, server.URL+"/api/switches/"+kind, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := server.Client.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = response.Body.Close() }()
	_, _ = io.Copy(io.Discard, response.Body)
	return response.StatusCode
}
