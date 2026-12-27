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

// Keep the host's USB Ethernet adapters out of scans of the fake USB bus.
func testScanUplink(t *testing.T, c config) *scanUplink {
	t.Helper()
	u := newScanUplink(c)
	u.netRoot = t.TempDir()
	return u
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

// A busy scheduler can delay any one wakeup. Check each minimum and
// budget scheduling time across the whole retry sequence.
func (s *stamps) checkGaps(t *testing.T, wantMS ...int) {
	t.Helper()
	gaps := s.gaps()
	if len(gaps) != len(wantMS) {
		t.Fatalf("retry gaps %v, want %v ms", gaps, wantMS)
	}
	var late time.Duration
	for i, gap := range gaps {
		want := time.Duration(wantMS[i]) * time.Millisecond
		if gap < want-5*time.Millisecond {
			t.Fatalf("early retry: gaps %v, want %v ms", gaps, wantMS)
		}
		late += gap - want
	}
	if late > time.Duration(len(gaps))*60*time.Millisecond {
		t.Fatalf("late retries: gaps %v, want %v ms", gaps, wantMS)
	}
}

// A switch command that could not be sent goes again after switchRetry,
// doubling up to switchRepeat, without waiting for a uevent; once sent it
// is not sent again within switchRepeat.
func TestModeSwitchRetry(t *testing.T) {
	scanTimes(t)
	usbDev(t, "1-6", "12d1", "1f01", 3, nil)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var calls stamps
	switchStick = func(usbDeviceInfo) error {
		n := calls.add()
		if n <= 4 {
			return syscall.EBUSY
		}
		if n == 6 {
			cancel()
		}
		return nil
	}
	if _, err := testScanUplink(t, defaults()).Open(ctx); err == nil {
		t.Fatal("opened a link with no network device")
	}
	calls.checkGaps(t, 40, 80, 160, 320, 400)
}

// A stick switched before the unit slept that is back in CD-ROM mode
// after it woke (its power cut) is switched at once: the earlier command
// counts only while the stick stays in CD-ROM mode.
func TestModeSwitchAfterReturn(t *testing.T) {
	scanTimes(t)
	switchRepeat = time.Hour
	var calls stamps
	switchStick = func(usbDeviceInfo) error { calls.add(); return nil }
	u := testScanUplink(t, defaults())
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
	l, err := testScanUplink(t, defaults()).Open(ctx)
	if err != nil {
		t.Fatal(err)
	}
	<-listened
	<-listened // the link's watch for a preferred device has started
	l.Close()
	wantMS := []int{40, 80, 160, 200}
	calls.checkGaps(t, wantMS...)

	u := testScanUplink(t, defaults())
	for _, ms := range wantMS {
		if w := u.openFailed(candidate{kind: kindECM, key: "usbecm:1-5"}); w != time.Duration(ms)*time.Millisecond {
			t.Fatalf("USB adapter held back %v, want %d ms", w, ms)
		}
	}
	for range 3 {
		if w := u.openFailed(candidate{kind: kindIPhone, key: "iphone:1-3"}); w != retryFailed {
			t.Fatalf("iPhone held back %v, want %v", w, retryFailed)
		}
	}
}
