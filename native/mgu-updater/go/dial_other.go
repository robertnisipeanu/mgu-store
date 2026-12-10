//go:build !linux

package main

import "syscall"

// capSegment: off the unit (Linux) segments keep the system's size.
func capSegment(string, string, syscall.RawConn) error { return nil }
