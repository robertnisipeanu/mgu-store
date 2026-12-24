//go:build !linux

package main

import "time"

var processStart = time.Now()

// monoSeconds: the time since this process started (the head unit's clock is Linux's).
func monoSeconds() float64 { return time.Since(processStart).Seconds() }
