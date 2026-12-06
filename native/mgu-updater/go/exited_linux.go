package main

import (
	"syscall"
	"unsafe"
)

// untilExited: true once pid has exited, left unreaped: until it is waited
// for, its pid and process group stay its own.
func untilExited(pid int) bool {
	const pPid, wExited, wNowait = 1, 4, 0x1000000
	var info [128]byte
	for {
		_, _, e := syscall.Syscall6(syscall.SYS_WAITID, pPid, uintptr(pid), uintptr(unsafe.Pointer(&info[0])), wExited|wNowait, 0, 0)
		if e != syscall.EINTR {
			return e == 0
		}
	}
}
