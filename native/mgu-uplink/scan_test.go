package main

import (
	"context"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"syscall"
	"testing"
	"time"
)

// usbDev puts a USB device under sysBusUSB.
func usbDev(t *testing.T, sys, vid, pid string, devnum int, desc []byte) {
	dir := filepath.Join(sysBusUSB, sys)
	for name, v := range map[string]string{"idVendor": vid, "idProduct": pid, "busnum": "1",
		"devnum": strconv.Itoa(devnum), "bConfigurationValue": "1"} {
		writeFile(t, filepath.Join(dir, name), v+"\n")
	}
	writeFile(t, filepath.Join(dir, "descriptors"), string(desc))
}

// scanTimes swaps in short waits and uevents that never come, so the
// scan's own timers are what bring each retry.
func scanTimes(t *testing.T) {
	sys, l, fb := sysBusUSB, listenUevent, scanFallback
	rf, rx, sr, sp := retryFirst, retryFailed, switchRetry, switchRepeat
	sw, op := switchStick, openCDC
	t.Cleanup(func() {
		sysBusUSB, listenUevent, scanFallback = sys, l, fb
		retryFirst, retryFailed, switchRetry, switchRepeat = rf, rx, sr, sp
		switchStick, openCDC = sw, op
	})
	sysBusUSB = t.TempDir()
	listenUevent = func() (*ueventMonitor, error) { return &ueventMonitor{C: make(chan struct{})}, nil }
	scanFallback = time.Hour
	retryFirst, retryFailed = 40*time.Millisecond, 200*time.Millisecond
	switchRetry, switchRepeat = 40*time.Millisecond, 400*time.Millisecond
}

// stamps records when each call came.
type stamps struct {
	mu sync.Mutex
	at []time.Time
}

func (s *stamps) add() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.at = append(s.at, time.Now())
	return len(s.at)
}

func (s *stamps) gaps() []time.Duration {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []time.Duration
	for i := 1; i < len(s.at); i++ {
		out = append(out, s.at[i].Sub(s.at[i-1]))
	}
	return out
}

// near reports whether got is want, give or take the scheduler.
func near(got, want time.Duration) bool {
	return got >= want-5*time.Millisecond && got < want+60*time.Millisecond
}

// A switch command that could not be sent goes again after switchRetry,
// doubling up to switchRepeat, without waiting for a uevent; once sent it
// is not sent again within switchRepeat.
func TestModeSwitchRetry(t *testing.T) {
	scanTimes(t)
	usbDev(t, "1-6", "12d1", "1f01", 3, nil)
	var calls stamps
	switchStick = func(usbDeviceInfo) error {
		if calls.add() <= 4 {
			return syscall.EBUSY
		}
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 1200*time.Millisecond)
	defer cancel()
	if _, err := newScanUplink(defaults()).Open(ctx); err == nil {
		t.Fatal("opened a link with no network device")
	}
	gaps := calls.gaps()
	want := []time.Duration{40, 80, 160, 320, 400} // ms: four failures, then the sent command's repeat
	if len(gaps) != len(want) {
		t.Fatalf("switch commands %d apart, want %v ms", gaps, want)
	}
	for i, g := range gaps {
		if !near(g, want[i]*time.Millisecond) {
			t.Fatalf("switch commands %v apart, want %v ms", gaps, want)
		}
	}
}

// A stick switched before the unit slept that is back in CD-ROM mode
// after it woke (its power cut) is switched at once: the earlier command
// counts only while the stick stays in CD-ROM mode.
func TestModeSwitchAfterReturn(t *testing.T) {
	scanTimes(t)
	switchRepeat = time.Hour
	var calls stamps
	switchStick = func(usbDeviceInfo) error { calls.add(); return nil }
	u := newScanUplink(defaults())
	usbDev(t, "1-6", "12d1", "1f01", 3, nil)
	u.candidates()
	u.modeSwitch(scanUSBDevices()[0])
	u.candidates()
	if rem := u.modeSwitch(scanUSBDevices()[0]); len(calls.gaps()) != 0 || rem <= 0 {
		t.Fatal("switch command sent again while the stick is still in CD-ROM mode")
	}
	os.RemoveAll(filepath.Join(sysBusUSB, "1-6"))
	usbDev(t, "1-6", "12d1", "14dc", 4, hilinkDesc())
	u.candidates()
	os.RemoveAll(filepath.Join(sysBusUSB, "1-6"))
	usbDev(t, "1-6", "12d1", "1f01", 5, nil)
	u.candidates()
	u.modeSwitch(scanUSBDevices()[0])
	if len(calls.gaps()) != 1 {
		t.Fatal("a stick back in CD-ROM mode was not switched")
	}
}

// A device that failed to open is tried again after retryFirst, doubling
// up to retryFailed; an iPhone after retryFailed each time.
func TestOpenRetry(t *testing.T) {
	scanTimes(t)
	usbDev(t, "1-5", "12d1", "14dc", 3, hilinkDesc())
	var calls stamps
	openCDC = func(usbDeviceInfo, netFunction) (Link, error) {
		if calls.add() <= 4 {
			return nil, syscall.EPROTO
		}
		return newFakeLink(), nil
	}
	listened := make(chan struct{}, 2)
	listenUevent = func() (*ueventMonitor, error) {
		listened <- struct{}{}
		return &ueventMonitor{C: make(chan struct{})}, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	l, err := newScanUplink(defaults()).Open(ctx)
	if err != nil {
		t.Fatal(err)
	}
	<-listened
	<-listened // the link's watch for a preferred device has started
	l.Close()
	gaps := calls.gaps()
	want := []time.Duration{40, 80, 160, 200} // ms
	if len(gaps) != len(want) {
		t.Fatalf("opens %v apart, want %v ms", gaps, want)
	}
	for i, g := range gaps {
		if !near(g, want[i]*time.Millisecond) {
			t.Fatalf("opens %v apart, want %v ms", gaps, want)
		}
	}

	u := newScanUplink(defaults())
	for range 3 {
		if w := u.openFailed(candidate{kind: kindIPhone, key: "iphone:1-3"}); w != retryFailed {
			t.Fatalf("iPhone held back %v, want %v", w, retryFailed)
		}
	}
}
