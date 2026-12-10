package main

import "net"

// internetMSS: the largest TCP segment the updater's internet connections
// send, and ask servers to send. The uplink's interface says 1500 bytes,
// but the phone, stick or hotspot behind it may reach the internet over a
// smaller MTU without saying so, and a full-size segment is then lost on
// the way. The first full-size segment a connection sends is the TLS
// ClientHello with its post-quantum key share (about 1.5 KB). 1200 bytes
// fit every path of 1240 bytes and more.
const internetMSS = 1200

// internetDialer: the dialer of every TCP connection to the internet (and
// to the proxy).
func internetDialer() *net.Dialer { return &net.Dialer{Control: capSegment} }
