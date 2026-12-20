package main

// Blocked catalog hosts: an https source on one is refused when added and
// removed at start, with what was kept for it.

import (
	"os"
	"path/filepath"
	"testing"
)

func TestBlockedHost(t *testing.T) {
	for url, want := range map[string]string{
		"https://mgu-store.com/apps/catalog.json":            "mgu-store.com",
		"https://MGU-Store.com./apps/catalog.json":           "mgu-store.com",
		"https://www.mgu-store.com:443/catalog.json":         "mgu-store.com",
		"https://mgu-store\u3002com/apps/catalog.json":       "mgu-store.com",
		"https://\uff4d\uff47\uff55-store.com/catalog.json":  "mgu-store.com",
		"https://mgu-store%E3%80%82com/apps/catalog.json":    "mgu-store.com",
		"https://notmgu-store.com/catalog.json":              "",
		"https://mgu-store.com.example.org/catalog.json":     "",
		"https://mgu-store.com@example.org/catalog.json":     "",
		"https://example.org/mgu-store.com/catalog.json":     "",
		"https://raw.githubusercontent.com/a/b/catalog.json": "",
	} {
		if got := blockedHost(O{"type": "https", "url": url}); got != want {
			t.Errorf("%s: %q, want %q", url, got, want)
		}
	}
	if blockedHost(O{"type": "github", "repo": "mgu-store.com/apps"}) != "" {
		t.Error("a github source is not read from a catalog host")
	}
}

func TestBlockedSources(t *testing.T) {
	dir := t.TempDir()
	conf := map[string]string{"state_dir": filepath.Join(dir, "state"), "credentials_dir": filepath.Join(dir, "cred"),
		"sources": filepath.Join(dir, "sources.json")}
	if err := os.WriteFile(conf["sources"], []byte(`{"schema":1,"sources":[
		{"id":"mgu-store","type":"github","repo":"robertnisipeanu/mgu-store","builtin":true},
		{"id":"scam","type":"https","url":"https://mgu-store.com/apps/catalog.json"},
		{"id":"scam2","type":"https","url":"https://www.MGU-STORE.com/catalog.json"},
		{"id":"other","type":"https","url":"https://example.org/catalog.json"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(conf["state_dir"], "sources"), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, f := range []string{"scam.json", "scam.checked", "other.json"} {
		if err := os.WriteFile(filepath.Join(conf["state_dir"], "sources", f), []byte("{}"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(conf["state_dir"], "origins.json"),
		[]byte(`{"scam_app":{"source":"scam"},"other_app":{"source":"other"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	c := newCodes(conf["credentials_dir"])
	if _, err := c.add("scam", "abcd-1234"); err != nil {
		t.Fatal(err)
	}

	u := testUpdater(t, conf)
	u.mu.Lock()
	defer u.mu.Unlock()

	var ids []string
	for _, s := range u.stored {
		ids = append(ids, str(s, "id"))
	}
	if got := toJSON(ids); got != `["mgu-store","other"]` {
		t.Errorf("stored at start: %s", got)
	}
	saved, err := loadSources(conf["sources"])
	if err != nil || len(saved) != 2 || saved[1]["id"] != "other" {
		t.Errorf("sources.json: %v %v", saved, err)
	}
	if u.src["scam"] != nil || u.src["scam2"] != nil || u.src["other"] == nil {
		t.Error("runtimes: the blocked sources have none, the other one has")
	}
	if exists(filepath.Join(conf["state_dir"], "sources", "scam.json")) || exists(filepath.Join(conf["state_dir"], "sources", "scam.checked")) ||
		!exists(filepath.Join(conf["state_dir"], "sources", "other.json")) {
		t.Error("cached listing: the blocked source's goes, the other one's stays")
	}
	if len(newCodes(conf["credentials_dir"]).of("scam")) != 0 {
		t.Error("codes: the blocked source's are removed")
	}
	if u.origins["scam_app"] != nil || u.origins["other_app"] == nil {
		t.Errorf("origins: %s", toJSON(u.origins))
	}

	for _, url := range []string{"https://mgu-store.com/apps/catalog.json", "https://shop.mgu-store.com/catalog.json"} {
		if got := u.sourceAdd(O{"type": "https", "url": url}, ""); got != "mgu-store.com is blocked" {
			t.Errorf("add %s: %v", url, got)
		}
	}
	if len(u.stored) != 2 {
		t.Errorf("a refused source is not stored: %d", len(u.stored))
	}
}
