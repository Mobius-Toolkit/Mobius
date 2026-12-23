package api

import (
	"context"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"strconv"

	"github.com/Mobius-Toolkit/Mobius/internal/engine"
)

// deviceHeader holds the id of the device login of the request. bunProxy sets it, and the Bun server program trusts it.
const deviceHeader = "X-Mobius-Device"

// BunProxy sends each request to the Bun server program on the Unix socket. It drops the header deviceHeader of the
// request and sets it to the device login that guard found. It answers 503 when engine.Release is set and the Bun
// program reported another release, and 502 when the program does not answer.
func BunProxy(socket string, bunRelease func() (string, bool)) http.Handler {
	proxy := &httputil.ReverseProxy{
		Rewrite: func(r *httputil.ProxyRequest) {
			r.Out.URL.Scheme = "http"
			r.Out.URL.Host = "bun"
			r.Out.Header.Del(deviceHeader)
			if device, ok := r.In.Context().Value(deviceKey{}).(int64); ok {
				r.Out.Header.Set(deviceHeader, strconv.FormatInt(device, 10))
			}
		},
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", socket)
			},
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, err error) {
			log.Printf("proxy to the Bun server program: %v", err)
			writeError(w, http.StatusBadGateway, "The Bun server program does not answer.")
		},
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if engine.Release != "" && bunRelease != nil {
			if release, ok := bunRelease(); ok && release != engine.Release {
				writeError(w, http.StatusServiceUnavailable, fmt.Sprintf(
					"mobius-bun has release %s, and mobius has release %s. Upgrade Mobius again, or install both programs of one release.",
					release, engine.Release,
				))
				return
			}
		}
		proxy.ServeHTTP(w, r)
	})
}

// AgentRoutes registers the routes of the Mobius MCP server, the gh token and the free ports on mux, proxied to the
// Bun server program on bunSocket with no device login guard.
func AgentRoutes(mux *http.ServeMux, bunSocket string, bunRelease func() (string, bool)) {
	proxy := BunProxy(bunSocket, bunRelease)
	mux.Handle("/mcp/{key}", proxy)
	mux.Handle("GET /gh-token/{key}", proxy)
	mux.Handle("POST /ports/{key}", proxy)
}
