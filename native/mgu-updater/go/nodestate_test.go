package main

// The state the updater on Node leaves behind: testdata/node-0.8.67 holds
// the files mgu-updater 0.8.67 (Node) wrote. Each is read with every field
// meaning what it meant there, and written back holding the same.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

// nodeUnit: the files of testdata/node-0.8.67 in a fresh folder, root's own as on the unit.
func nodeUnit(t *testing.T) (string, map[string]string) {
	t.Helper()
	dir := t.TempDir()
	src := filepath.Join("testdata", "node-0.8.67")
	err := filepath.Walk(src, func(p string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(src, p)
		to := filepath.Join(dir, rel)
		if info.IsDir() {
			return os.MkdirAll(to, 0o700)
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		return os.WriteFile(to, b, 0o600)
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "boot_id"), []byte("boot-7\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	conf := map[string]string{"state_dir": filepath.Join(dir, "state"), "credentials_dir": filepath.Join(dir, "credentials"),
		"sources": filepath.Join(dir, "sources.json"), "tool_root": filepath.Join(dir, "opt"), "oap_root": filepath.Join(dir, "oap"),
		"mainapp_uid": "12201", "boot_id": filepath.Join(dir, "boot_id"), "lease": filepath.Join(dir, "lease.json"),
		"default_sources": "cauliflowermossgrape/idrive7-apps:branch", "store_app": "robertn_store", "deploy_tool": "mgu-deploy",
		"uplink_tool": "mgu-uplink", "stats_url": "https://stats.example/v1/ping", "builtin_repo": "robertnisipeanu/mgu-store"}
	return dir, conf
}

func jsonOf(t *testing.T, file string) any {
	t.Helper()
	b, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	var v any
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatalf("%s: %v", file, err)
	}
	return v
}

func textJSON(t *testing.T, text string) any {
	t.Helper()
	var v any
	if err := json.Unmarshal([]byte(text), &v); err != nil {
		t.Fatalf("%q: %v", text, err)
	}
	return v
}

func TestNodeState(t *testing.T) {
	dir, conf := nodeUnit(t)
	fixture := func(rel string) any { return jsonOf(t, filepath.Join("testdata", "node-0.8.67", rel)) }
	state := func(name string) string { return filepath.Join(conf["state_dir"], name) }
	u := newUpdater(conf)
	t.Cleanup(func() { u.mu.Lock(); u.disarmStoreTrial(); u.mu.Unlock() })
	u.mu.Lock()
	defer u.mu.Unlock()

	// read: each field as the updater on Node meant it
	same := func(what string, got, want any) {
		t.Helper()
		g, w := textJSON(t, toJSON(got)), textJSON(t, toJSON(want))
		if !reflect.DeepEqual(g, w) {
			t.Errorf("%s: read %s, wrote %s", what, toJSON(got), toJSON(want))
		}
	}
	same("origins.json", u.origins, fixture("state/origins.json"))
	same("aliases.json", u.aliases, fixture("state/aliases.json"))
	same("boot.json", u.boot, fixture("state/boot.json"))
	same("appmanager.json", u.adopted, fixture("state/appmanager.json"))
	same("apply-seen.json", u.applySeen, fixture("state/apply-seen.json"))
	same("icon-failures.json", u.iconFailures(), fixture("state/icon-failures.json"))
	if u.storeTrial == nil || u.storeTrial.version != "0.9.52" || !u.storeTrial.auto || u.storeTrial.tileBefore {
		t.Errorf("store-trial.json: %+v", u.storeTrial)
	}
	if !u.webEnabled {
		t.Error("web.json: the phone page on")
	}
	if got := u.rebootTimes(1764500100000 + 1000); len(got) != 2 || got[0] != 1764500000000 || got[1] != 1764500100000 {
		t.Errorf("reboots.json: %v", got)
	}
	same("sources.json", O{"schema": 1.0, "sources": u.stored}, fixture("sources.json"))
	same("default-sources.json", jsonOf(t, state("default-sources.json")), fixture("state/default-sources.json"))
	tokens := fixture("credentials/tokens.json").([]any)
	// a field the file leaves out reads as null
	var read []any
	tokenList := u.tokens.read()
	for _, x := range tokenList {
		o := O{}
		for k, v := range x {
			if v != nil {
				o[k] = v
			}
		}
		read = append(read, o)
	}
	same("tokens.json", read, tokens)
	for _, x := range tokens {
		id := str(obj(x), "id")
		want, _ := os.ReadFile(filepath.Join("testdata", "node-0.8.67", "credentials", "token-"+id))
		if u.tokens.text(id)+"\n" != string(want) {
			t.Errorf("token-%s: %q", id, u.tokens.text(id))
		}
	}
	same("codes.json", O{"shop": u.codes.of("shop")}, fixture("credentials/codes.json"))
	if d := u.stats.d; !d.On || d.Day != "2026-12-01" || d.Month != "2026-12" || toJSON(d.Known) != `["robertnisipeanu/mgu-store"]` {
		t.Errorf("stats.json: %+v", d)
	}
	// a failure carries its reason: the failed codes Node kept are not read
	stats := fixture("state/stats.json")
	obj(obj(stats)["events"])["failed"] = []any{}
	same("stats.json", u.stats.d, stats)
	u.takeQueue()
	same("queue.json", u.queue, fixture("state/queue.json"))

	// written back: the same, through the updater's own writers
	outputs := []string{"state/apply-seen.json", "state/appmanager.json", "state/origins.json", "state/aliases.json", "state/boot.json", "state/icon-failures.json",
		"state/store-trial.json", "credentials/tokens.json", "credentials/codes.json", "sources.json"}
	for _, rel := range outputs {
		if err := os.Remove(filepath.Join(dir, rel)); err != nil {
			t.Fatal(err)
		}
	}
	u.saveQueue()
	u.saveApplySeen()
	u.saveAdopted()
	u.saveOrigins()
	u.saveAliases()
	u.saveBoot()
	u.saveIconFailures()
	u.startStoreTrial("0.9.52", true)
	if err := u.tokens.save(tokenList); err != nil {
		t.Fatal(err)
	}
	if err := u.codes.save(u.codes.list); err != nil {
		t.Fatal(err)
	}
	u.stats.written = ""
	u.stats.save()
	if err := u.saveSources(u.stored); err != nil {
		t.Fatal(err)
	}
	same("state/queue.json written", jsonOf(t, state("queue.json")), fixture("state/queue.json"))
	for _, rel := range outputs {
		same(rel+" written", jsonOf(t, filepath.Join(dir, rel)), fixture(rel))
	}
	same("state/stats.json written", jsonOf(t, filepath.Join(dir, "state/stats.json")), stats)
}

// TestNodeUids: the service uids an updater on Node picked stay in use, those it had none for picked beside them.
func TestNodeUids(t *testing.T) {
	dir, _ := nodeUnit(t)
	p := func(rel string) string { return filepath.Join(dir, "unit", rel) }
	writeFiles(t, p(""), map[string]string{"etc/passwd": "root:x:0:0::/root:/bin/sh\n", "etc/group": "root:x:0:\ntm_oap_app:x:12202:\n",
		"mainapp/config/base.json": `{"usableUidsAndGids":{"min":12203,"max":12450},"mainAppUids":[12201]}`})
	for _, d := range []string{"proc", "oap/oap_12201/data/apps"} {
		if err := os.MkdirAll(p(d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	conf := map[string]string{"state_dir": filepath.Join(dir, "state"), "tool_root": p("opt"), "oap_root": p("oap"), "mainapp_uid": "12201",
		"uplink_tool": "mgu-uplink", "socket_group": "tm_oap_app", "etc_dir": p("etc"), "proc_dir": p("proc"),
		"mainapp_config": p("mainapp/config/base.json")}
	// written again from what uids.json keeps
	if err := os.Remove(filepath.Join(dir, "state", "internet-uids")); err != nil {
		t.Fatal(err)
	}
	uids := newServiceUids(conf, func(string) {})
	changed := uids.ensure()
	conf = uids.conf
	if len(changed) != 0 || conf["build_uid"] != "12451" || conf["fetch_uid"] != "12452" || conf["web_uid"] != "12453" {
		t.Errorf("uids.json: %v %v", changed, conf)
	}
	b, _ := os.ReadFile(filepath.Join(dir, "state", "internet-uids"))
	want, _ := os.ReadFile(filepath.Join("testdata", "node-0.8.67", "state", "internet-uids"))
	got := jsonOf(t, filepath.Join(dir, "state", "uids.json"))
	kept := obj(jsonOf(t, filepath.Join("testdata", "node-0.8.67", "state", "uids.json")))
	kept["build2"], kept["build3"] = 12454.0, 12455.0
	if string(b) != string(want) || !reflect.DeepEqual(obj(got), kept) {
		t.Errorf("uids.json and internet-uids written back: %v %q", got, b)
	}
}
