package main

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func TestDiskFallback(t *testing.T) {
	dir := t.TempDir()
	conf := map[string]string{"state_dir": dir}
	s := new(scratch)
	s.confV.Store(&conf)
	free := freeBytes(dir)
	if free < 4*diskReserve+(64<<20) {
		t.Skip("too little room for a successful disk reservation")
	}
	if _, err := s.take(otherWork, 0, free, 1); err == nil {
		t.Fatal("reserved all available blocks")
	}
	var stat syscall.Statfs_t
	if err := syscall.Statfs(dir, &stat); err != nil {
		t.Fatal(err)
	}
	if stat.Files > 0 {
		if _, err := s.take(otherWork, 0, 1, int64(stat.Ffree)); err == nil {
			t.Fatal("reserved all free inodes")
		}
	}
	first, err := s.take(otherWork, 0, free*3/4, 1)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.take(otherWork, 0, free/2, 1); err == nil {
		t.Fatal("concurrent reservations exceeded the available space")
	}
	copyTo := first.handoff(nil, func(size int64) (string, error) {
		dst, err := s.take(otherWork, 0, size, 1)
		if err == nil {
			dst.release()
		}
		return dir, err
	})
	if _, err := copyTo(free / 2); err != nil {
		t.Fatal("completed writes still charged at handoff:", err)
	}
	first.release()
	next, err := s.take(otherWork, 0, free/2, 1)
	if err != nil {
		t.Fatal(err)
	}
	next.release()
	if s.diskBytes != 0 || s.diskFiles != 0 {
		t.Fatal("retiring a download left a reservation")
	}
}

// A repair goes in where an install keeps its reserve free.
func TestRepairSpace(t *testing.T) {
	dir := t.TempDir()
	conf := map[string]string{"state_dir": dir}
	s := new(scratch)
	s.confV.Store(&conf)
	free := freeBytes(dir)
	if free < diskReserve+(64<<20) {
		t.Skip("too little room")
	}
	size := free - diskReserve/2
	if s.diskRoom(dir, size, 1) == nil {
		t.Fatal("an install took its reserve")
	}
	if err := s.diskRoomLeaving(dir, size, 1, repairSpare); err != nil {
		t.Fatal(err)
	}
	if s.diskRoomLeaving(dir, free, 1, repairSpare) == nil {
		t.Fatal("a repair filled the disk")
	}
	r, err := s.takeLeaving(otherWork, 1<<62, size, 1, repairSpare)
	if err != nil || r.ram {
		t.Fatal("no room on disk for a repair:", err)
	}
	r.release()
}

func TestStorageCleanup(t *testing.T) {
	dir := t.TempDir()
	data := []byte("cache")
	id := gitBlobID(data)
	cache := newBatchCache(dir)
	for _, name := range []string{id, id + ".tmp", "other.tmp"} {
		if err := os.WriteFile(filepath.Join(dir, name), data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	s := newScratch(map[string]string{"state_dir": dir}, nil)
	s.cache = cache
	if _, err := s.take(otherWork, 0, freeBytes(dir)+(1<<30), 1); err == nil {
		t.Fatal("a request larger than the disk must fail even after trimming")
	}
	if left := listDir(dir); len(left) != 1 || left[0] != "other.tmp" {
		t.Fatalf("files left after recovering storage: %v", left)
	}
	target := filepath.Join(dir, "dir")
	if err := os.Mkdir(target, 0700); err != nil {
		t.Fatal(err)
	}
	if err := writePrivate(target, data, false); err == nil || exists(target+".tmp") || !exists(target) {
		t.Fatal("a failed cache replacement must clean up its own partial file")
	}
}

func TestCapacity(t *testing.T) {
	dir := t.TempDir()
	var st syscall.Statfs_t
	if err := syscall.Statfs(dir, &st); err != nil {
		t.Fatal(err)
	}
	got := capacity(dir, nil)
	total := got["available"].(uint64) + got["used"].(uint64) + got["reserved"].(uint64)
	if total != st.Blocks*uint64(st.Bsize) || got["uids"] != nil || (got["filesFree"] != nil) != (st.Files > 0) {
		t.Fatalf("capacity: %v", got)
	}
	uids := O{"min": 13000., "max": 13001., "free": 0., "held": []any{O{"id": "private", "uid": 13001.}}}
	got = capacity(filepath.Join(dir, "missing"), uids)
	system := obj(got["system"])
	if err := syscall.Statfs("/", &st); err != nil {
		t.Fatal(err)
	}
	if system["available"] == nil || system["lowSpace"] != (system["available"].(uint64) < 10<<20) ||
		system["available"].(uint64)+system["used"].(uint64)+system["reserved"].(uint64) != st.Blocks*uint64(st.Bsize) {
		t.Fatalf("system partition should remain available: %v", got)
	}
	if len(got) != 2 || toJSON(got["uids"]) != `{"free":0,"held":1,"held_ours":0,"size":2}` {
		t.Fatalf("failed measurement should preserve the system and app ID counts: %v", got)
	}
}
