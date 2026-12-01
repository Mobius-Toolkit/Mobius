package api

import (
	"context"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
)

// bunProxy sends each request to the Bun server program on the Unix socket. It answers 502 when the program does not
// answer.
func bunProxy(socket string) http.Handler {
	return &httputil.ReverseProxy{
		Rewrite: func(r *httputil.ProxyRequest) {
			r.Out.URL.Scheme = "http"
			r.Out.URL.Host = "bun"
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
}
