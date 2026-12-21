package main

import (
	"fmt"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// Keep the lead-up to a slow screen. The full process and thread walks
// belong to Save logs. Between samples only the HMI task needs tracking.
type driveLoad struct {
	at, search time.Time
	cpu        []uint64
	task       string
	start      uint64
	prev       threadTimes
}

func hmiTask() string {
	for _, pid := range listDir(procRoot) {
		if _, err := strconv.Atoi(pid); err != nil {
			continue
		}
		dir := filepath.Join(procRoot, pid)
		if name := strings.TrimSpace(sysFile(filepath.Join(dir, "comm"))); name != "HmiMain3D" && name != "Hmi8" {
			continue
		}
		for _, tid := range listDir(filepath.Join(dir, "task")) {
			task := filepath.Join(dir, "task", tid)
			if strings.TrimSpace(sysFile(filepath.Join(task, "comm"))) == "tHMI_App" {
				return task
			}
		}
	}
	return ""
}

func (d *driveLoad) hmiDelta(now time.Time) string {
	if d.task == "" {
		if now.Before(d.search) {
			return ""
		}
		d.search = now.Add(30 * time.Second)
		d.task = hmiTask()
		if d.task == "" {
			return ""
		}
	}
	t, start, ok := readThread(d.task)
	if !ok || t.name != "tHMI_App" {
		d.task, d.prev = "", threadTimes{}
		return ""
	}
	prev, same := d.prev, start == d.start
	d.prev, d.start = t, start
	if !same || prev.name == "" || t.run < prev.run || t.wait < prev.wait {
		return ""
	}
	return fmt.Sprintf(" tHMI_App[%s] run %.1f ms wait %.1f ms", filepath.Base(d.task),
		float64(t.run-prev.run)/1e6, float64(t.wait-prev.wait)/1e6)
}

func (d *driveLoad) sample(h *history, now time.Time, wake bool) {
	cpu := readCPU()
	hmi := d.hmiDelta(now)
	if !wake && !d.at.IsZero() {
		h.add(now.UTC().Format(time.RFC3339) + " " + strings.TrimSpace(cpuLine(d.cpu, cpu, now.Sub(d.at).Seconds())) + hmi)
	}
	d.at, d.cpu = now, cpu
}
