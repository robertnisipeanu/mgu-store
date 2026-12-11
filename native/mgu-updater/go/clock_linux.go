package main

import (
	"syscall"
	"unsafe"
)

// monoSeconds: CLOCK_MONOTONIC, in seconds: the time since boot the unit
// was awake (it stands still while the unit sleeps).
func monoSeconds() float64 {
	var ts syscall.Timespec
	if _, _, e := syscall.Syscall(syscall.SYS_CLOCK_GETTIME, 1, uintptr(unsafe.Pointer(&ts)), 0); e != 0 {
		return 0
	}
	return float64(ts.Sec) + float64(ts.Nsec)/1e9
}
