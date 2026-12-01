package api

import (
	"context"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"strconv"
)

// deviceHeader holds the id of the device login of the request. bunProxy sets it, and the Bun server program trusts it.
const deviceHeader = "X-Mobius-Device"

// bunProxy sends each request to the Bun server program on the Unix socket. It drops the header deviceHeader of the
// request and sets it to the device login that guard found. It answers 502 when the program does not answer.
func bunProxy(socket string) http.Handler {
	return &httputil.ReverseProxy{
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
}
