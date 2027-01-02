package main

// The ping's MainApp and app uid parts: what each is made of, what is left
// out, and the body's size cap.

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func testStats(t *testing.T) *stats {
	return newStats(filepath.Join(t.TempDir(), "stats.json"), func(string, string) error { return nil }, func(string) {})
}

func canonJSON(t *testing.T, v any) string {
	t.Helper()
	var x any
	if err := json.Unmarshal([]byte(toJSON(v)), &x); err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(x)
	return string(b)
}

func parsed(t *testing.T, text string) O {
	t.Helper()
	v, err := parseJSON([]byte(text))
	if err != nil {
		t.Fatal(err)
	}
	return obj(v)
}

const privacyCheckJSON = `{"version":"1.7.7","command":"check","state":"patched","mainapp":"8.3.2","mainappVersion":"8.3.2-x",
"fingerprint":"2e27c95456f542e6","files":[{"path":"/usr/lib/oap-mainapp/src/main.js"}],
"edits":[{"id":"crash-gate","result":"applied","anchor":"this.x"},{"id":"update-availability-sweep","result":"skipped-not-found"},
{"id":"package-source","result":"not-applied"},{"id":"helper:MainApp","result":"applied"},{"id":"untagged:this.appRegistry","result":"refused-ambiguous"},
{"id":"diag-entries","result":"refused-ambiguous"},{"id":"diag-entries","result":"applied"},{"id":"keychain-time","result":"new-result"}]}`

func TestStatsMainapp(t *testing.T) {
	m := mainappOf(parsed(t, privacyCheckJSON))
	want := `{"app_privacy":"1.7.7","edits":{"crash-gate":"applied","diag-entries":"refused","keychain-time":"other",` +
		`"package-source":"unapplied","update-availability-sweep":"skipped"},"fingerprint":"2e27c95456f542e6","release":"8.3.2","state":"patched"}`
	if got := canonJSON(t, m); got != want {
		t.Fatalf("mainapp:\n got %s\nwant %s", got, want)
	}

	// a mismatch names no release
	if got := canonJSON(t, mainappOf(parsed(t, `{"state":"mismatch","mainapp":null,"fingerprint":"0123456789abcdef","version":"1.7.7","edits":[]}`))); got !=
		`{"app_privacy":"1.7.7","fingerprint":"0123456789abcdef","release":null,"state":"mismatch"}` {
		t.Fatalf("mismatch: %s", got)
	}
	// an app-privacy before 1.7.0 gives no fingerprint or edits; before 1.6.0 no release: each is left out
	if got := canonJSON(t, mainappOf(parsed(t, `{"state":"unpatched","version":"1.5.0"}`))); got != `{"app_privacy":"1.5.0","state":"unpatched"}` {
		t.Fatalf("old app-privacy: %s", got)
	}
	// values outside the fixed forms are left out
	bad := `{"state":"patched","mainapp":"8.3.2 /home","fingerprint":"2E27C95456F542E6","version":"1.7.7-beta","edits":[{"id":"Crash Gate","result":"applied"},"x"]}`
	if got := canonJSON(t, mainappOf(parsed(t, bad))); got != `{"state":"patched"}` {
		t.Fatalf("invalid values: %s", got)
	}
	// no valid state: no mainapp at all
	for _, c := range []string{`{"state":"restart-needed","mainapp":"8.3.2"}`, `{"mainapp":"8.3.2"}`} {
		if m := mainappOf(parsed(t, c)); m != nil {
			t.Fatalf("%s: %v", c, m)
		}
	}
	if mainappOf(nil) != nil {
		t.Fatal("no app-privacy answer")
	}
	// at most statsMaxEdits edit ids
	var many []string
	for i := 0; i < statsMaxEdits+10; i++ {
		many = append(many, fmt.Sprintf(`{"id":"edit-%d","result":"applied"}`, i))
	}
	if m := mainappOf(parsed(t, `{"state":"patched","edits":[`+strings.Join(many, ",")+`]}`)); len(obj(m["edits"])) != statsMaxEdits {
		t.Fatalf("edits: %d", len(obj(m["edits"])))
	}
}

func TestStatsUIDs(t *testing.T) {
	pool := `{"min":13000,"max":13099,"free":7,"held":[{"uid":13001,"id":"a","ours":true,"reclaimable":true},{"uid":13002,"id":null,"ours":false}]}`
	if got := canonJSON(t, uidsOf(parsed(t, pool))); got != `{"free":7,"held":2,"held_ours":1,"size":100}` {
		t.Fatalf("uids: %s", got)
	}
	if got := canonJSON(t, uidsOf(parsed(t, `{"min":13000,"max":13099,"free":100}`))); got != `{"free":100,"size":100}` {
		t.Fatalf("uids without held: %s", got)
	}
	for _, c := range []string{`null`, `{"min":13000,"max":13099}`, `{"min":13100,"max":13000,"free":1}`, `{"min":0,"max":10,"free":1}`,
		`{"min":13000,"max":13099,"free":101}`, `{"min":13000,"max":13099,"free":1.5}`, `{"min":13000,"max":13099,"free":"7"}`, `{"min":1,"max":200000,"free":1}`} {
		var v any
		if c != "null" {
			v = parsed(t, c)
		}
		if u := uidsOf(v); u != nil {
			t.Fatalf("%s: %v", c, u)
		}
	}
	// more held than the pool's taken uids: the held counts are left out
	if got := canonJSON(t, uidsOf(parsed(t, `{"min":13000,"max":13001,"free":2,"held":[{"ours":true}]}`))); got != `{"free":2,"size":2}` {
		t.Fatalf("held over taken: %s", got)
	}
}

func TestStatsBodyParts(t *testing.T) {
	s := testStats(t)
	info := O{"hmi": "ID7", "mainapp": parsed(t, privacyCheckJSON), "uids": parsed(t, `{"min":13000,"max":13099,"free":0,"held":[{"ours":true}]}`)}
	b := s.body(info, 1.8e12)
	if obj(b["mainapp"])["release"] != "8.3.2" || canonJSON(t, b["uids"]) != `{"free":0,"held":1,"held_ours":1,"size":100}` {
		t.Fatalf("body: %s", toJSON(b))
	}
	// a deploy tool without app_uids and no app-privacy: neither part
	b = s.body(O{"hmi": "ID7"}, 1.8e12)
	if _, ok := b["mainapp"]; ok {
		t.Fatalf("mainapp without app-privacy: %s", toJSON(b))
	}
	if _, ok := b["uids"]; ok {
		t.Fatalf("uids without app_uids: %s", toJSON(b))
	}
}

// A body that the new parts would take over statsMaxBytes leaves out the
// edits first, then MainApp, then the uid pool; the rest is sent whole.
func TestStatsBodyCap(t *testing.T) {
	s := testStats(t)
	var edits []string
	for i := 0; i < statsMaxEdits; i++ {
		edits = append(edits, fmt.Sprintf(`{"id":"edit-with-a-long-name-%02d","result":"refused-ambiguous"}`, i))
	}
	priv := parsed(t, `{"state":"mismatch","mainapp":null,"fingerprint":"0123456789abcdef","version":"1.7.7","edits":[`+strings.Join(edits, ",")+`]}`)
	uids := parsed(t, `{"min":13000,"max":13099,"free":3}`)
	appsOf := func(n int) []any {
		var apps []any
		for i := 0; i < n; i++ {
			apps = append(apps, O{"id": fmt.Sprintf("app-%03d-%s", i, strings.Repeat("x", 40)), "v": "1.0.0", "src": "owner/some-public-repo"})
		}
		return apps
	}
	sizes := map[string]bool{}
	for n := 0; n <= statsMaxApps; n++ {
		b := s.body(O{"hmi": "ID7", "apps": appsOf(n), "mainapp": priv, "uids": uids}, 1.8e12)
		text := toJSON(b)
		if len(arr(b["apps"])) != n {
			t.Fatalf("%d apps: %d sent", n, len(arr(b["apps"])))
		}
		without := O{}
		for k, v := range b {
			if k != "mainapp" && k != "uids" {
				without[k] = v
			}
		}
		base := len(toJSON(without))
		if len(text) > statsMaxBytes && base <= statsMaxBytes {
			t.Fatalf("%d apps: %d bytes", n, len(text))
		}
		m := obj(b["mainapp"])
		switch {
		case m != nil && m["edits"] != nil:
			sizes["whole"] = true
		case m != nil:
			sizes["no edits"] = true
			if b["uids"] == nil {
				t.Fatalf("%d apps: uids left out before mainapp", n)
			}
		case b["uids"] != nil:
			sizes["no mainapp"] = true
		default:
			sizes["neither"] = true
		}
	}
	for _, k := range []string{"whole", "no edits", "no mainapp", "neither"} {
		if !sizes[k] {
			t.Fatalf("never %s: %v", k, sizes)
		}
	}
}

// A failure's reason: the message without the proxy's name, addresses, a
// URL's query or a VIN, cut to statsMaxReason bytes of printable ASCII.
func TestStatsReason(t *testing.T) {
	for _, c := range []struct{ in, want string }{
		{"0.8.72 not kept: it cannot fetch the catalog (robertnisipeanu/mgu-store: github.com: no connection in 15 s (5 tries)); 0.8.71 kept",
			"0.8.72 not kept: it cannot fetch the catalog (robertnisipeanu/mgu-store: github.com: no connection in 15 s (5 tries)); 0.8.71 kept"},
		{"proxy home.example.net:7890: connection refused", "proxy <proxy>: connection refused"},
		{"proxy [fd00::1]:1080: timed out", "proxy <proxy>: timed out"},
		{"connect ECONNREFUSED 192.168.8.1:443", "connect ECONNREFUSED <ip>"},
		{"connect [2001:db8::1]:443 timed out", "connect <ip> timed out"},
		{"from fe80:: and [::1]:443 and 2001:db8:: refused", "from <ip> and <ip> and <ip> refused"},
		{"dial tcp [fe80::1%eth0]:443: connect: network is unreachable", "dial tcp <ip>: connect: network is unreachable"},
		{"dial tcp fe80::1%eth0: i/o timeout", "dial tcp <ip>: i/o timeout"},
		{"dial tcp 2001:db8:11:22:33:44:55:66: timeout", "dial tcp <ip>: timeout"},
		{"1:2:3:4:5:6:7:8 at 2026-12-10 08:00:00 UTC", "<ip> at 2026-12-10 08:00:00 UTC"},
		{"main.c:12:34: error (foo):443: failed, AppManager::update", "main.c:12:34: error (foo):443: failed, AppManager::update"},
		{"x509: certificate signed by unknown authority", "x509: certificate signed by unknown authority"},
		{"HTTP 403 https://objects.example/x.tgz?sig=abc&exp=1 refused", "HTTP 403 https://objects.example/x.tgz refused"},
		{"phone 02:12:d1:01:02:01 gave no lease", "phone <mac> gave no lease"},
		{"car WBA12345678901234 refused", "car <vin> refused"},
		{"line one\n\tline two é", "line one line two __"},
		{"copy of usb:MYSTICK/apps: no catalog", "copy of usb:<stick>/apps: no catalog"},
	} {
		if got := statsReason(c.in, statsMaxReason); got != c.want {
			t.Errorf("statsReason(%q) = %q, want %q", c.in, got, c.want)
		}
	}
	if got := statsReason(strings.Repeat("x", 500), statsMaxReason); len(got) != statsMaxReason {
		t.Errorf("a long reason is %d bytes, want %d", len(got), statsMaxReason)
	}
}

// A failure is written with the file's next write, or at once when asked
// (an updater version not kept); it is read back, goes out with the next
// ping and is dropped once that got through.
func TestStatsFailedWrites(t *testing.T) {
	file := filepath.Join(t.TempDir(), "stats.json")
	writes := 0
	write := func(f, text string) error { writes++; return os.WriteFile(f, []byte(text), 0o600) }
	s := newStats(file, write, func(string) {})
	s.save()
	writes = 0
	s.failed("app-a", "owner/repo", "HTTP 404 for app-a-1.0.0.tgz", false)
	s.failed("app-a", "owner/repo", "HTTP 404 for app-a-1.0.0.tgz", false)
	s.failed("private", "", "anything", true)
	if writes != 0 {
		t.Errorf("%d writes for an install failure, want none", writes)
	}
	s.failed("mgu-updater", "robertnisipeanu/mgu-store", "0.8.75 not kept: it cannot fetch the catalog; 0.8.74 kept", true)
	if writes != 1 {
		t.Errorf("%d writes for an updater version not kept, want 1", writes)
	}
	again := newStats(file, write, func(string) {})
	body := again.body(O{}, 0)
	want := `[{"id":"app-a","reason":"HTTP 404 for app-a-1.0.0.tgz"},{"id":"mgu-updater","reason":"0.8.75 not kept: it cannot fetch the catalog; 0.8.74 kept"}]`
	if got := canonJSON(t, obj(body["events"])["failed"]); got != want {
		t.Errorf("failed after a restart = %s, want %s", got, want)
	}
	again.sent(body, 0)
	if len(again.d.Events.Failed) != 0 {
		t.Errorf("after the ping: %v", again.d.Events.Failed)
	}
}

// A full list keeps the failures that are not the car's connection.
func TestStatsFailedKeepsRealFailures(t *testing.T) {
	s := testStats(t)
	s.failed("real", "owner/repo", "0.8.72 not kept: it cannot fetch the catalog (github.com: no connection in 15 s (5 tries)); 0.8.71 kept", false)
	s.failed("server", "owner/repo", "HTTP 503 from github.com (5 tries)", false)
	for i, reason := range []string{"no internet (the uplink is down)", "no internet (the uplink is down) (6 tries)", "needs internet to build (the uplink is down)",
		"github.com: ENOTFOUND", "github.com: EREFUSED (5 tries)", "GitHub limit reached. Try later or sign in.",
		"needs lib 1.0.0 or newer, which did not install from owner/repo: github.com: no data for 30 s (5 tries)"} {
		s.failed(fmt.Sprintf("net-%d", i), "owner/repo", reason, false)
	}
	for i := range 8 {
		s.failed(fmt.Sprintf("app-%d", i), "owner/repo", "the build failed (exit 1)", false)
	}
	ids := func() string {
		var out []string
		for _, e := range s.d.Events.Failed {
			out = append(out, str(e, "id"))
		}
		return strings.Join(out, " ")
	}
	if got, want := ids(), "real server app-0 app-1 app-2 app-3 app-4 app-5 app-6 app-7"; got != want {
		t.Errorf("network failures go first: %s, want %s", got, want)
	}
	for i := range statsMaxFailed {
		s.failed(fmt.Sprintf("new-%d", i), "owner/repo", "the build failed (exit 1)", false)
	}
	s.failed("late", "owner/repo", "github.com: no data for 30 s (5 tries)", false)
	if got, want := ids(), "new-0 new-1 new-2 new-3 new-4 new-5 new-6 new-7 new-8 new-9"; got != want {
		t.Errorf("after real failures: %s, want %s", got, want)
	}
}

func TestStatsUnitParts(t *testing.T) {
	for _, c := range []struct{ firmware, istep, hw string }{
		{"BMW MGU P18_23w44.2-1-3 mgu-high", "P18_23w44.2", "mgu-high"},
		{"BMW MGU D_19w31.3-1-3 mgu-high", "19w31.3", "mgu-high"},
		{"23w50.3", "23w50.3", ""},
	} {
		if istep, hw := unitParts(c.firmware); istep != c.istep || hw != c.hw {
			t.Errorf("unitParts(%q) = %q, %q, want %q, %q", c.firmware, istep, hw, c.istep, c.hw)
		}
	}
}

// A failure names only public sources: another source's repo, catalog URL,
// host or stick (one removed too) becomes <source>.
func TestStatsFailedNamesNoOtherSource(t *testing.T) {
	u := testUpdater(t, map[string]string{"stats_url": "https://stats.example/v1/ping"})
	u.stored = []O{{"id": "pub", "type": "github", "repo": "o/pub"}, {"id": "priv", "type": "github", "repo": "me/secret"},
		{"id": "shop", "type": "https", "url": "https://updates.example/catalog.json"}, {"id": "priv2", "type": "github", "repo": "me/secret-two"}}
	u.usb = []O{{"id": "usb:MYSTICK", "type": "usb", "label": "MYSTICK"}, {"id": "usb:MYSTICK/apps", "type": "usb", "label": "MYSTICK/apps"},
		{"id": "usb:\xffbad", "type": "usb", "label": "\xffbad"}}
	u.origins["gone"] = O{"source": "old", "removed": "https://old.example/secret/catalog.json"}
	u.src["pub"] = &runtime{public: true}
	u.statsFailed("app", "o/pub", "needs lib 1.0.0 or newer, which did not install from me/secret: updates.example: no connection in 15 s", false)
	u.statsFailed("app2", "o/pub", "me/secret-two: https://updates.example/other.json: HTTP 404", false)
	u.statsFailed("app3", "o/pub", "app3 is already installed from MYSTICK/apps", false)
	u.statsFailed("app4", "o/pub", "old.example: no connection in 15 s", false)
	u.statsFailed("hidden", "", "anything", false)
	want := "needs lib 1.0.0 or newer, which did not install from <source>: <source>: no connection in 15 s"
	if f := u.stats.d.Events.Failed; len(f) != 4 || f[0]["id"] != "app" || f[0]["reason"] != want ||
		f[1]["reason"] != "<source>: https://<source>/other.json: HTTP 404" || f[2]["reason"] != "app3 is already installed from <source>" ||
		f[3]["reason"] != "<source>: no connection in 15 s" {
		t.Errorf("failed = %v, want app: %s", f, want)
	}
}

// The deploy tool's failures at the head unit's start are taken once for
// each apply and each verify (apply_at, verify_at), and not with statistics
// off.
func TestReportStartFailures(t *testing.T) {
	u := testUpdater(t, map[string]string{"stats_url": "https://stats.example/v1/ping"})
	u.stored = []O{{"id": "pub", "type": "github", "repo": "o/pub"}}
	u.src["pub"] = &runtime{public: true}
	u.origins["app"] = O{"source": "pub"}
	u.lastApply.failed["app"] = O{"op": "install", "why": "the install at the start of the head unit failed: ENOSPC"}
	u.reportStartFailures(O{"last_apply": O{"at": "2026-12-10T08:00:00Z"}})
	if f := u.stats.d.Events.Failed; len(f) != 1 || f[0]["reason"] != "the install at the start of the head unit failed: ENOSPC" {
		t.Fatalf("the start's failure: %v", f)
	}
	u.stats.d.Events.Failed = nil
	// the same apply again, and a verify written after it
	u.reportStartFailures(O{"last_apply": O{"at": "2026-12-10T08:00:00Z"}, "last_verify": O{"at": "2026-12-10T08:02:30Z"}})
	if len(u.stats.d.Events.Failed) != 0 || u.stats.d.ApplyAt != "2026-12-10T08:00:00Z" || u.stats.d.VerifyAt != "2026-12-10T08:02:30Z" {
		t.Errorf("the same apply again: %v, %q %q", u.stats.d.Events.Failed, u.stats.d.ApplyAt, u.stats.d.VerifyAt)
	}
	u.stats.d.On = false
	u.reportStartFailures(O{"last_apply": O{"at": "2026-12-11T08:00:00Z"}})
	if u.stats.d.ApplyAt != "2026-12-10T08:00:00Z" || len(u.stats.d.Events.Failed) != 0 {
		t.Errorf("statistics off: apply_at %q, %v", u.stats.d.ApplyAt, u.stats.d.Events.Failed)
	}
}

const patchReportJSON = `{"tool":"waze-on-cluster","v":"0.16.2","extra":1,"targets":[
{"target":"aapd","target_v":"22.39.3","build":"2dfb9881706bff43","patchable":true,"edits":{"gate":"applied","readystart":"skipped"},
 "reasons":{"readystart":"ready start: onAlternateVideoReady not found"}},
{"target":"carplay","target_v":null,"build":"5de62156575d7373","patchable":false,"edits":{"variant":"applied","sink":"refused","mapurl":"skipped"},
 "reasons":{"sink":"sink: URL slot found 2 times","mapurl":"map URL: log at 10.0.0.1 not found"},"note":"left out"}]}`

func patchInfo(t *testing.T, v, src, report string) []any {
	return []any{O{"tool": "waze-on-cluster", "v": v, "src": src, "report": parsed(t, report)}}
}

// A patch report's targets: each with the tool's version and source, its
// fields as given, reasons cleaned; nothing for another version, a source
// that is not public, or a target off its schema.
func TestStatsPatches(t *testing.T) {
	got := canonJSON(t, patchesOf(patchInfo(t, "0.16.2", "robertnisipeanu/idrive-apps", patchReportJSON)))
	want := `[{"build":"2dfb9881706bff43","edits":{"gate":"applied","readystart":"skipped"},"patchable":true,` +
		`"reasons":{"readystart":"ready start: onAlternateVideoReady not found"},"src":"robertnisipeanu/idrive-apps","target":"aapd","target_v":"22.39.3","tool":"waze-on-cluster","v":"0.16.2"},` +
		`{"build":"5de62156575d7373","edits":{"mapurl":"skipped","sink":"refused","variant":"applied"},"patchable":false,` +
		`"reasons":{"mapurl":"map URL: log at \u003cip\u003e not found","sink":"sink: URL slot found 2 times"},"src":"robertnisipeanu/idrive-apps","target":"carplay","tool":"waze-on-cluster","v":"0.16.2"}]`
	if got != want {
		t.Fatalf("patches:\n got %s\nwant %s", got, want)
	}
	for name, p := range map[string][]any{
		"another version":     patchInfo(t, "0.16.1", "robertnisipeanu/idrive-apps", patchReportJSON),
		"not a public source": patchInfo(t, "0.16.2", "installer", patchReportJSON),
		"another tool":        {O{"tool": "app-privacy", "v": "0.16.2", "src": "robertnisipeanu/idrive-apps", "report": parsed(t, patchReportJSON)}},
		"no targets":          patchInfo(t, "0.16.2", "robertnisipeanu/idrive-apps", `{"tool":"waze-on-cluster","v":"0.16.2"}`),
		"too many targets": patchInfo(t, "0.16.2", "robertnisipeanu/idrive-apps", `{"tool":"waze-on-cluster","v":"0.16.2","targets":[`+
			strings.TrimSuffix(strings.Repeat(`{"target":"aapd","build":"2dfb9881706bff43","patchable":true,"edits":{"gate":"applied"},"reasons":{}},`, statsMaxTargets+1), ",")+`]}`),
		"no report": {O{"tool": "waze-on-cluster", "v": "0.16.2", "src": "robertnisipeanu/idrive-apps"}},
	} {
		if got := patchesOf(p); len(got) != 0 {
			t.Fatalf("%s: %s", name, toJSON(got))
		}
	}
	target := func(fields string) string {
		return `{"tool":"waze-on-cluster","v":"0.16.2","targets":[{` + fields + `},` +
			`{"target":"aapd","build":"2dfb9881706bff43","patchable":true,"edits":{"gate":"applied"},"reasons":{}}]}`
	}
	var many []string
	for i := 0; i <= statsMaxPatched; i++ {
		many = append(many, fmt.Sprintf(`"e%d":"applied"`, i))
	}
	for _, c := range []string{
		`"target":"carplay","build":"5de62156575d7373","patchable":true,"edits":{"variant":"maybe"},"reasons":{}`,
		`"target":"carplay","build":"5de62156575d7373","patchable":true,"edits":{"variant":"refused"},"reasons":{}`,
		`"target":"carplay","build":"5de62156575d7373","patchable":true,"edits":{"variant":"applied"},"reasons":{"variant":"x"}`,
		`"target":"carplay","build":"5de62156575d7373","patchable":true,"edits":{"variant":"refused"},"reasons":{"variant":"café"}`,
		`"target":"carplay","build":"5de62156575d7373","patchable":true,"edits":{"variant":"refused"},"reasons":{"variant":"` + strings.Repeat("x", statsMaxWhy+1) + `"}`,
		`"target":"carplay","build":"5de62156575d7373","patchable":true,"edits":{"Variant":"applied"},"reasons":{}`,
		`"target":"carplay","build":"5de62156575d7373","patchable":true,"edits":{},"reasons":{}`,
		`"target":"carplay","build":"5de62156575d7373","patchable":true,"edits":{` + strings.Join(many, ",") + `},"reasons":{}`,
		`"target":"carplay","build":"5DE62156575D7373","patchable":true,"edits":{"variant":"applied"},"reasons":{}`,
		`"target":"/usr/bin/carplay","build":"5de62156575d7373","patchable":true,"edits":{"variant":"applied"},"reasons":{}`,
		`"target":"carplay","target_v":"22.28.3+gitr624","build":"5de62156575d7373","patchable":true,"edits":{"variant":"applied"},"reasons":{}`,
		`"target":"carplay","build":"5de62156575d7373","patchable":"yes","edits":{"variant":"applied"},"reasons":{}`,
		`"target":"carplay","build":"5de62156575d7373","patchable":true,"edits":{"variant":"applied"}`,
	} {
		got := patchesOf(patchInfo(t, "0.16.2", "robertnisipeanu/idrive-apps", target(c)))
		if len(got) != 1 || obj(got[0])["target"] != "aapd" {
			t.Fatalf("%s: %s", c, toJSON(got))
		}
	}
	// at most statsMaxPatches targets in all
	var tools []any
	for i := 0; i < statsMaxPatches; i++ {
		tools = append(tools, patchInfo(t, "0.16.2", "robertnisipeanu/idrive-apps", patchReportJSON)...)
	}
	if got := patchesOf(tools); len(got) != statsMaxPatches {
		t.Fatalf("%d targets sent", len(got))
	}
}

// The body carries the patches when a report gives any, and none without.
func TestStatsBodyPatches(t *testing.T) {
	s := testStats(t)
	b := s.body(O{"hmi": "ID7", "patches": patchInfo(t, "0.16.2", "robertnisipeanu/idrive-apps", patchReportJSON)}, 1.8e12)
	if len(arr(b["patches"])) != 2 {
		t.Fatalf("body: %s", toJSON(b))
	}
	b = s.body(O{"hmi": "ID7", "patches": []any{}}, 1.8e12)
	if _, ok := b["patches"]; ok {
		t.Fatalf("patches without a report: %s", toJSON(b))
	}
	// over statsMaxBytes: the patches' targets go before MainApp's edits, the last first
	long := strings.Repeat("x", statsMaxWhy)
	var edits, reasons []string
	for i := 0; i < statsMaxPatched; i++ {
		edits = append(edits, fmt.Sprintf(`"e%d":"refused"`, i))
		reasons = append(reasons, fmt.Sprintf(`"e%d":"%s"`, i, long))
	}
	one := `{"target":"t%d","build":"5de62156575d7373","patchable":false,"edits":{` + strings.Join(edits, ",") + `},"reasons":{` + strings.Join(reasons, ",") + `}}`
	var targets []string
	for i := 0; i < statsMaxTargets; i++ {
		targets = append(targets, fmt.Sprintf(one, i))
	}
	rep := `{"tool":"waze-on-cluster","v":"0.16.2","targets":[` + strings.Join(targets, ",") + `]}`
	b = s.body(O{"hmi": "ID7", "mainapp": parsed(t, privacyCheckJSON), "patches": patchInfo(t, "0.16.2", "robertnisipeanu/idrive-apps", rep)}, 1.8e12)
	p := arr(b["patches"])
	if len(toJSON(b)) > statsMaxBytes || len(p) == 0 || len(p) == statsMaxTargets || obj(p[0])["target"] != "t0" || obj(obj(b["mainapp"])["edits"]) == nil {
		t.Fatalf("capped body (%d bytes, %d targets): %s", len(toJSON(b)), len(p), toJSON(b)[:200])
	}
}

// A tool's patch report file: a regular file of at most 64 KiB; nothing
// for a missing one, a link, a larger file or one that is not an object.
func TestPatchReportFile(t *testing.T) {
	dir := t.TempDir()
	conf := map[string]string{"patch_reports": dir}
	f := filepath.Join(dir, "waze-on-cluster.json")
	if patchReport(conf, "waze-on-cluster") != nil {
		t.Fatal("a missing report read")
	}
	if err := os.WriteFile(f, []byte(patchReportJSON), 0o644); err != nil {
		t.Fatal(err)
	}
	if r := patchReport(conf, "waze-on-cluster"); r == nil || r["v"] != "0.16.2" {
		t.Fatalf("report: %v", r)
	}
	if patchReport(map[string]string{}, "waze-on-cluster") != nil || patchReport(conf, "../waze-on-cluster") != nil {
		t.Fatal("read without a folder, or outside it")
	}
	if err := os.WriteFile(f, []byte(`["not an object"]`), 0o644); err != nil {
		t.Fatal(err)
	}
	if patchReport(conf, "waze-on-cluster") != nil {
		t.Fatal("not an object read")
	}
	if err := os.WriteFile(f, []byte(`{"pad":"`+strings.Repeat("x", 64<<10)+`"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if patchReport(conf, "waze-on-cluster") != nil {
		t.Fatal("a report over 64 KiB read")
	}
	os.Remove(f)
	real := filepath.Join(dir, "real.json")
	if err := os.WriteFile(real, []byte(patchReportJSON), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(real, f); err != nil {
		t.Fatal(err)
	}
	if patchReport(conf, "waze-on-cluster") != nil {
		t.Fatal("a link read")
	}
}

// The ping's patches come from the reports of installed tools that a public
// source lists, at their installed version: not from a tool of a private
// source, one an installer put there, or a report of another version.
func TestStatsInfoPatches(t *testing.T) {
	dir := t.TempDir()
	u := testUpdater(t, map[string]string{"tool_root": filepath.Join(dir, "opt"), "patch_reports": filepath.Join(dir, "run")})
	u.stored = []O{{"id": "pub", "type": "github", "repo": "o/pub"}, {"id": "priv", "type": "github", "repo": "me/secret"}}
	u.src["pub"] = &runtime{public: true, components: []O{{"id": "waze-on-cluster"}, {"id": "old-tool"}}}
	u.src["priv"] = &runtime{components: []O{{"id": "priv-tool"}}}
	u.origins["waze-on-cluster"] = O{"source": "pub"}
	u.origins["old-tool"] = O{"source": "pub"}
	u.origins["priv-tool"] = O{"source": "priv"}
	report := func(id, v string) string {
		return strings.Replace(strings.Replace(patchReportJSON, `"tool":"waze-on-cluster"`, `"tool":"`+id+`"`, 1), `"v":"0.16.2"`, `"v":"`+v+`"`, 1)
	}
	for _, x := range [][3]string{{"waze-on-cluster", "0.16.2", "0.16.2"}, {"old-tool", "2.0.0", "1.9.9"}, {"priv-tool", "1.0.0", "1.0.0"},
		{"mgu-uplink", "0.7.25", "0.7.25"}} {
		home := filepath.Join(dir, "opt", x[0], "current")
		if err := os.MkdirAll(home, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(home, "component.json"), []byte(`{"id":"`+x[0]+`","version":"`+x[1]+`"}`), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(dir, "run"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "run", x[0]+".json"), []byte(report(x[0], x[2])), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	u.mu.Lock()
	b := u.stats.body(u.statsInfo(), 1.8e12)
	u.mu.Unlock()
	p := arr(b["patches"])
	if len(p) != 2 {
		t.Fatalf("patches: %s", toJSON(b["patches"]))
	}
	for _, x := range p {
		if e := obj(x); e["tool"] != "waze-on-cluster" || e["v"] != "0.16.2" || e["src"] != "o/pub" {
			t.Fatalf("patch entry: %s", toJSON(e))
		}
	}
}
