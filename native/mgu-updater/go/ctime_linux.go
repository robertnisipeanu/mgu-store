package main

import (
	"syscall"
	"time"
)

// ctimeOf: a stat's change time in ms, as Node gives it.
func ctimeOf(s *syscall.Stat_t) int64 { return fileMs(time.Unix(s.Ctim.Sec, s.Ctim.Nsec)) }
