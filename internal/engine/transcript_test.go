package engine_test

import (
	"bufio"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
)

const imageScript = `
[[prompts]]
updates = [
  '{"sessionUpdate":"tool_call_update","toolCallId":"1","content":[{"type":"content","content":{"type":"image","mimeType":"image/png","data":"AAAABBBBCCCC"}}]}',
  '{"sessionUpdate":"tool_call_update","toolCallId":"2","content":[{"type":"content","content":{"type":"text","text":"done"}}]}',
]
reply = ["Hello"]
`

func TestTheTranscriptStreamLinesHaveNoImageDataInRaw(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := connect(t, fake, imageScript)
	agent := start(t, server, leadSpec(t))
	listeners := server.Engine.Listeners()
	request, err := http.NewRequestWithContext(t.Context(), http.MethodGet, server.URL+"/api/agents/"+strconv.FormatInt(agent.ID(), 10)+"/transcript/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	response, err := server.Client.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = response.Body.Close() }()
	events := bufio.NewReader(response.Body)
	testkit.WaitFor(t, func() bool { return server.Engine.Listeners() > listeners })

	if err := agent.Prompt(t.Context(), "Read the screenshot", nil); err != nil {
		t.Fatal(err)
	}

	for {
		name, data := readEvent(t, events)
		if name == "ping" {
			continue
		}
		if name != "transcript" {
			t.Fatalf("event = %s %s", name, data)
		}
		var line lineEvent
		if err := json.Unmarshal([]byte(data), &line); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(line.Raw, `"toolCallId":"1"`) {
			continue
		}
		if strings.Contains(line.Raw, "AAAABBBBCCCC") || !strings.Contains(line.Raw, `"data":"<12 bytes>"`) {
			t.Errorf("raw of the image row = %s", line.Raw)
		}
		return
	}
}
