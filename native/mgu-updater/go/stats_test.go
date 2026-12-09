package main

// The ping's MainApp and app uid parts: what each is made of, what is left
// out, and the body's size cap.

import (
	"encoding/json"
	"fmt"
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
		`{"app_privacy":"1.7.7","edits":{},"fingerprint":"0123456789abcdef","release":null,"state":"mismatch"}` {
		t.Fatalf("mismatch: %s", got)
	}
	// an app-privacy before 1.7.0 gives no fingerprint or edits; before 1.6.0 no release: each is left out
	if got := canonJSON(t, mainappOf(parsed(t, `{"state":"unpatched","version":"1.5.0"}`))); got != `{"app_privacy":"1.5.0","state":"unpatched"}` {
		t.Fatalf("old app-privacy: %s", got)
	}
	// values outside the fixed forms are left out
	bad := `{"state":"patched","mainapp":"8.3.2 /home","fingerprint":"2E27C95456F542E6","version":"1.7.7-beta","edits":[{"id":"Crash Gate","result":"applied"},"x"]}`
	if got := canonJSON(t, mainappOf(parsed(t, bad))); got != `{"edits":{},"state":"patched"}` {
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
