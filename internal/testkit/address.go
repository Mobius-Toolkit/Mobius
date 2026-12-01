package testkit

import (
	"net"
	"testing"
)

// FreeAddress gives a local address "127.0.0.1:<port>" that no program listens on now.
func FreeAddress(t testing.TB) string {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = listener.Close() }()
	return listener.Addr().String()
}
