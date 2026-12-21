package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestSharedRecorder(t *testing.T) {
	root := t.TempDir()
	u := testUpdater(t, map[string]string{"oap_root": root, "mainapp_uid": "12201", "deploy_tool": "mgu-deploy"})
	u.mu.Lock()
	defer u.mu.Unlock()
	u.unit = O{"hmi": "ID8"}
	u.stored = []O{{"id": "s", "type": "github", "repo": "IterioDev/car-apps"}}
	u.src = map[string]*runtime{"s": {def: u.stored[0], components: []O{
		{"id": recorderID, "kind": "app", "title": "Drive Recorder", "version": "2.5.4"},
		{"id": "consumer", "kind": "app", "title": "Consumer", "version": "1.0.0", "requires": O{recorderID: "1.0.0"}},
	}}}
	u.origins[recorderID] = O{"source": "s"}
	u.adopted["imported"] = []any{recorderID}
	u.busy = O{"id": "other", "op": "install"}
	write := func(file string, v O) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte(asJSON(v)), 0600); err != nil {
			t.Fatal(err)
		}
	}
	entry := filepath.Join(registryDir(u.conf), recorderID+".json")
	pkg := filepath.Join(root, "oap_13001", "source", "package.json")
	write(entry, O{"userId": 13001, "installationSource": "BACKEND"})
	write(pkg, O{"name": recorderID, "version": "1.93.0"})
	row := func() O {
		t.Helper()
		var found O
		for _, raw := range arr(u.state()["components"]) {
			c := obj(raw)
			if c["installAs"] == recorderID {
				if found != nil {
					t.Fatalf("duplicate rows: %v %v", found, c)
				}
				found = c
			}
		}
		if found == nil {
			t.Fatal("no recorder listing")
		}
		return found
	}
	if r := row(); !truthy(r["blocked"]) || r["status"] != "available" || u.request(str(r, "id"), false) == nil {
		t.Fatalf("old deploy without ownership support: %v", r)
	}
	u.recorder = "backend"
	u.nextStart = map[string]string{recorderID: "install"}
	u.pending = []string{recorderID}
	r := row()
	key := str(r, "id")
	if r["status"] != "available" || truthy(r["blocked"]) || truthy(r["installed"]) || truthy(r["uninstallable"]) ||
		truthy(r["pendingReboot"]) || truthy(r["nextStart"]) || key == recorderID || u.requirementMet(recorderID, "1.0.0") {
		t.Fatalf("BMW offered as local: %v", r)
	}
	u.nextStart, u.pending = nil, nil
	if u.request(recorderID, false) == nil || u.request(key, true) == nil || u.requestUninstall(key, nil) == nil {
		t.Fatal("accepted a stale Update all, automatic install or BMW removal")
	}
	u.request("consumer", false)
	if len(u.queue) != 0 || u.errors["consumer"] == "" {
		t.Fatalf("dependency queued: %v", u.queue)
	}
	if got := u.request(key, false); got != nil || len(u.queue) != 1 || u.queue[0]["unit"] != recorderID ||
		u.queue[0]["listed"] != recorderID || u.queue[0]["recorderInstall"] != true {
		t.Fatalf("explicit request: %v %v", got, u.queue)
	}
	u.queue = nil
	write(entry, O{"userId": 13001, "installationSource": "PREINSTALLED"})
	write(pkg, O{"name": recorderID, "version": "2.5.3", "author": "IterioDev", "mguLocalOnly": true})
	u.recorder = "local"
	if r := row(); r["status"] != "update" || r["id"] != recorderID || !truthy(r["uninstallable"]) ||
		!u.requirementMet(recorderID, "2.5.3") {
		t.Fatalf("local update: %v", r)
	}
	if got := u.request(recorderID, false); got != nil || len(u.queue) != 1 || truthy(u.queue[0]["recorderInstall"]) {
		t.Fatalf("ordinary update: %v %v", got, u.queue)
	}
	u.stored = append(u.stored, O{"id": "second", "type": "github", "repo": "another/source"})
	u.src["second"] = &runtime{def: u.stored[1], components: []O{
		{"id": recorderID, "kind": "app", "title": "Drive Recorder", "version": "2.5.4", "path": "apps/" + recorderID},
	}}
	u.aliases["second:"+recorderID] = recorderID + "2"
	all := u.resolveNow()
	other, ok := all.get(recorderID + "@second")
	if !ok || !truthy(other.entry["blocked"]) || unitOr(other.entry) != recorderID || all.has(recorderID+"2") {
		t.Fatalf("alternate source can rename Drive Recorder: %v", all.keys)
	}
	u.stored = u.stored[:1]
	write(entry, O{"userId": 13001, "installationSource": "BACKEND"})
	if r := row(); truthy(r["installed"]) || r["status"] == "update" {
		t.Fatalf("stale local status: %v", r)
	}
	u.unit = O{"hmi": "ID7"}
	if r := row(); r["status"] != "update" || r["id"] != recorderID {
		t.Fatalf("iDrive 7: %v", r)
	}
}

func TestRecorderHandover(t *testing.T) {
	u := testUpdater(t, map[string]string{})
	u.mu.Lock()
	u.unit = O{"hmi": "ID8"}
	u.recorder = "backend"
	ran := make(chan string, 4)
	u.stub.install = func(item O) bool { ran <- str(item, "id"); return false }
	u.queue = []O{
		{"op": "install", "id": recorderID, "source": "s"},
		{"op": "install", "id": recorderID + "@s", "unit": recorderID, "source": "s", "listed": recorderID},
		{"op": "install", "id": recorderID + "2", "source": "s", "listed": recorderID},
		{"op": "install", "id": "other", "source": "s"},
	}
	u.next()
	u.mu.Unlock()
	select {
	case got := <-ran:
		if got != "other" {
			t.Fatalf("inherited install ran for %s", got)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("unrelated update did not run")
	}
}

func TestRecorderTrialBeforeFirstRefresh(t *testing.T) {
	for _, hmi := range []string{"ID7", "ID8"} {
		t.Run(hmi, func(t *testing.T) {
			dir := t.TempDir()
			deploy := filepath.Join(dir, "deploy")
			u := testUpdater(t, map[string]string{"deploy": deploy, "tool_root": dir, "state_dir": dir})
			item := O{"op": "install", "id": recorderID, "source": "s"}
			if hmi == "ID8" {
				assign(item, O{"id": recorderID + "@s", "listed": recorderID, "unit": recorderID, "recorderInstall": true})
			}
			writeFiles(t, dir, map[string]string{
				self + "/trial-local": "",
				"queue.json":          asJSON([]O{item, {"op": "install", "id": "other", "source": "s"}}),
				"deploy":              "#!/bin/sh\necho '" + asJSON(O{"unit": O{"hmi": hmi}, "recorder": "backend"}) + "'\n",
			})
			if err := os.Chmod(deploy, 0700); err != nil {
				t.Fatal(err)
			}
			ran := make(chan string, 2)
			u.stub.install = func(it O) bool { ran <- str(it, "id"); return false }
			u.mu.Lock()
			u.commitTrial(filepath.Join(dir, self, "trial"))
			u.mu.Unlock()
			select {
			case got := <-ran:
				if got != item["id"] {
					t.Fatalf("skipped a valid request after handover, ran %s", got)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("queue did not resume")
			}
		})
	}
}
