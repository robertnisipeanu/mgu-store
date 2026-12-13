package main

import "testing"

// The default route is of pathMTU, or of the link's MTU when that is
// smaller (a USB device with a small segment); the subnet route keeps the
// link's.
func TestWantRoutesMTU(t *testing.T) {
	l := &Lease{IP: "192.168.8.100", Prefix: 24, Router: "192.168.8.1"}
	for _, c := range []struct{ link, want int }{{1500, 1280}, {1280, 1280}, {1141, 1141}} {
		routes := wantRoutes(defaults(), 7, c.link, l)
		if len(routes) != 2 {
			t.Fatalf("link MTU %d: %d routes, want 2", c.link, len(routes))
		}
		if routes[0].MTU != 0 || routes[1].MTU != c.want {
			t.Errorf("link MTU %d: subnet route MTU %d, default route MTU %d, want 0 and %d", c.link, routes[0].MTU, routes[1].MTU, c.want)
		}
	}
}
