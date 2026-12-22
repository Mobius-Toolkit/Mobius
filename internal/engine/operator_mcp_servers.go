package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"

	"github.com/Mobius-Toolkit/Mobius/internal/runner"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

// McpPair is a header or an environment variable of an MCP server. Its value is a secret.
type McpPair struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

// McpServer is an MCP server that the Owner selected for a Workstream, with its secrets. An http server has URL and
// Headers. A stdio server has Command, Args and Env.
type McpServer struct {
	Name    string    `json:"name"`
	Kind    string    `json:"kind"`
	URL     string    `json:"url"`
	Headers []McpPair `json:"headers"`
	Command string    `json:"command"`
	Args    []string  `json:"args"`
	Env     []McpPair `json:"env"`
}

// workstreamMcpServerIDs gives the ids of the servers that the Owner selected for the Workstream, in name order of the
// servers.
func (e *Engine) workstreamMcpServerIDs(ctx context.Context, repository string, workstream int64) ([]int64, error) {
	rows, err := e.queries.ListWorkstreamMcpServers(ctx, store.ListWorkstreamMcpServersParams{Repository: repository, Workstream: workstream})
	if err != nil {
		return nil, err
	}
	ids := make([]int64, 0, len(rows))
	for _, row := range rows {
		ids = append(ids, row.ID)
	}
	return ids, nil
}

// operatorMcpServers asks the Bun server program for the servers that the Owner selected for the Workstream, with their
// secrets: first the http servers, then the stdio servers, each http server with a fresh OAuth token. The error of a
// server whose token fails names the server, and has no token.
func (e *Engine) operatorMcpServers(ctx context.Context, repository string, workstream int64) ([]runner.MCPServer, error) {
	socket := e.bunSocket.Load()
	if socket == nil {
		return nil, fmt.Errorf("the Bun server program has no socket")
	}
	request, err := json.Marshal(map[string]any{"repository": repository, "workstream": workstream})
	if err != nil {
		return nil, err
	}
	transport := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", *socket)
	}}
	defer transport.CloseIdleConnections()
	httpRequest, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://bun/internal/operator-mcp-servers", bytes.NewReader(request))
	if err != nil {
		return nil, err
	}
	httpRequest.Header.Set("Content-Type", "application/json")
	response, err := (&http.Client{Transport: transport}).Do(httpRequest)
	if err != nil {
		return nil, fmt.Errorf("ask the Bun server program for the MCP servers: %w", err)
	}
	defer func() { _ = response.Body.Close() }()
	switch response.StatusCode {
	case http.StatusOK:
		var answer struct {
			Servers []McpServer `json:"servers"`
		}
		if err := json.NewDecoder(response.Body).Decode(&answer); err != nil {
			return nil, err
		}
		return runnerMcpServers(answer.Servers), nil
	case http.StatusUnprocessableEntity:
		var failure struct {
			Error string `json:"error"`
		}
		if err := json.NewDecoder(io.LimitReader(response.Body, 1<<16)).Decode(&failure); err != nil || failure.Error == "" {
			return nil, fmt.Errorf("the Bun server program refused the MCP servers")
		}
		return nil, fmt.Errorf("%s", failure.Error)
	}
	return nil, fmt.Errorf("the Bun server program answered with status %d", response.StatusCode)
}

func runnerMcpServers(servers []McpServer) []runner.MCPServer {
	converted := make([]runner.MCPServer, 0, len(servers))
	for _, server := range servers {
		converted = append(converted, runner.MCPServer{
			Name: server.Name, URL: server.URL, Headers: runnerPairs(server.Headers),
			Command: server.Command, Args: server.Args, Env: runnerPairs(server.Env),
		})
	}
	return converted
}

func runnerPairs(pairs []McpPair) []runner.Pair {
	converted := make([]runner.Pair, 0, len(pairs))
	for _, pair := range pairs {
		converted = append(converted, runner.Pair{Name: pair.Name, Value: pair.Value})
	}
	return converted
}
