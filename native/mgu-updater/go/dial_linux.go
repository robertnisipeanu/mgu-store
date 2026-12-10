package main

import (
	"strings"
	"syscall"
)

// capSegment sets a TCP socket's MSS to internetMSS before it connects.
func capSegment(network, _ string, rc syscall.RawConn) error {
	if !strings.HasPrefix(network, "tcp") {
		return nil
	}
	var err error
	if cerr := rc.Control(func(fd uintptr) {
		err = syscall.SetsockoptInt(int(fd), syscall.IPPROTO_TCP, syscall.TCP_MAXSEG, internetMSS)
	}); cerr != nil {
		return cerr
	}
	return err
}
