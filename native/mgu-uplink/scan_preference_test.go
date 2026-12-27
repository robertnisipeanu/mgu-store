package main

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestScanPreferenceSnapshot(t *testing.T) {
	scanTimes(t)
	fakeUSBSysfs(t)
	u := testScanUplink(t, defaults())
	u.setPreferred("phone")
	order := u.order()
	u.setPreferred("usb")
	if got := u.candidatesBy(order); len(got) < 2 || got[0].kind != kindRNDIS {
		t.Fatal("the pending scan lost the phone preference")
	}
	if got := u.candidates(); len(got) < 2 || got[0].kind != kindECM {
		t.Fatal("the next scan missed the USB preference")
	}
}

func TestPreferenceChangesDuringOpen(t *testing.T) {
	scanTimes(t)
	fakeUSBSysfs(t)
	u := testScanUplink(t, defaults())
	u.setPreferred("usb")
	openCDC = func(usbDeviceInfo, netFunction) (Link, error) {
		u.setPreferred("phone")
		return newFakeLink(), nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	l, err := u.Open(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	select {
	case <-l.Done():
		var pe *preferredError
		if !errors.As(l.Err(), &pe) || pe.c.kind != kindRNDIS {
			t.Fatalf("handoff: %v", l.Err())
		}
	case <-ctx.Done():
		t.Fatal("no handoff without a further change or uevent")
	}
}
