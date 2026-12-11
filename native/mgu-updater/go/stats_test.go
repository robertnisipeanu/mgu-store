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
	if s := toJSON(m); strings.Contains(s, "/usr") || strings.Contains(s, "this.") || strings.Contains(s, "helper") {
		t.Fatalf("paths, anchors or predicate copies sent: %s", s)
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
		if got := statsReason(c.in); got != c.want {
			t.Errorf("statsReason(%q) = %q, want %q", c.in, got, c.want)
		}
	}
	if got := statsReason(strings.Repeat("x", 500)); len(got) != statsMaxReason {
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
