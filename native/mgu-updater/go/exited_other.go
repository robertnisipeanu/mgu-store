//go:build !linux

package main

// untilExited: false: off the unit (Linux) the wait reaps at once.
func untilExited(int) bool { return false }
