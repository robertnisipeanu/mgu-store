package main

// source-edit: a stored source's name and where it is read; an installed
// component always shows the address it came from.

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSourceEdit(t *testing.T) {
	dir := t.TempDir()
	conf := map[string]string{"state_dir": filepath.Join(dir, "state"), "credentials_dir": filepath.Join(dir, "cred"),
		"sources": filepath.Join(dir, "sources.json"), "lease": filepath.Join(dir, "no-lease")}
	if err := os.WriteFile(conf["sources"], []byte(`{"schema":1,"sources":[
		{"id":"mgu-store","type":"github","repo":"robertnisipeanu/mgu-store","builtin":true},
		{"id":"o_typo","type":"github","repo":"o/typo","channel":"releases"},
		{"id":"shop","type":"https","url":"https://example.org/catalog.json","name":"two\nlines"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(conf["state_dir"], "sources"), 0o700); err != nil {
		t.Fatal(err)
	}
	listing := filepath.Join(conf["state_dir"], "sources", "o_typo.json")
	if err := os.WriteFile(listing, []byte(`{"from":"github:o/typo","components":[{"id":"app"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(conf["state_dir"], "origins.json"),
		[]byte(`{"app":{"source":"o_typo"},"old":{"source":"o_apps","removed":"O/apps"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := newCodes(conf["credentials_dir"]).add("shop", "abcd-1234"); err != nil {
		t.Fatal(err)
	}
	u := testUpdater(t, conf)
	u.mu.Lock()
	defer u.mu.Unlock()
	at := func(id string) O {
		for _, s := range u.stored {
			if s["id"] == id {
				return s
			}
		}
		return nil
	}
	if at("shop") == nil || at("shop")["name"] != nil {
		t.Errorf("a name that is not one line is left out, not the source: %v", at("shop"))
	}

	for _, c := range []struct {
		req  O
		want string
	}{
		{O{"id": "none", "name": "x"}, "no source none"},
		{O{"id": "mgu-store", "name": "x"}, "the Store's own source cannot be edited"},
		{O{"id": "shop", "name": "a\nb"}, "a name is up to 64 letters, digits, spaces and - _ ' & ( ) +"},
		{O{"id": "shop", "name": 5.0}, "a name is up to 64 letters, digits, spaces and - _ ' & ( ) +"},
		{O{"id": "shop", "name": "robertnisipeanu/idrive-apps"}, "a name is up to 64 letters, digits, spaces and - _ ' & ( ) +"},
		{O{"id": "shop", "name": "robertnisipeanu.github.io"}, "a name is up to 64 letters, digits, spaces and - _ ' & ( ) +"},
		{O{"id": "shop", "name": "\u202espoof"}, "a name is up to 64 letters, digits, spaces and - _ ' & ( ) +"},
		{O{"id": "o_typo", "type": "github", "repo": "robertnisipeanu/MGU-store"}, "robertnisipeanu/MGU-store is already a source"},
		{O{"id": "o_typo", "type": "https", "url": "https://example.com/catalog.json"}, "this is another source: add it instead"},
		{O{"id": "shop", "type": "github", "repo": "o/r"}, "this is another source: add it instead"},
		{O{"id": "shop", "type": "https", "url": "https://mgu-store.com/catalog.json"}, "mgu-store.com is blocked"},
		{O{"id": "shop", "type": "https", "url": "http://example.org/x"}, "url must be https://"},
		{O{"id": "shop", "type": "https", "url": "https://example.com/catalog.json"}, "Remove its licence codes before changing its address"},
	} {
		if got := u.sourceEdit(c.req); got != c.want {
			t.Errorf("%s: %v, want %q", toJSON(c.req), got, c.want)
		}
	}

	// a name is only shown: the runtime and what was read stay
	rt := u.src["o_typo"]
	if got := u.sourceEdit(O{"id": "o_typo", "name": " My apps "}); got != nil {
		t.Fatal(got)
	}
	if s := u.sourceState(at("o_typo")); s["name"] != "My apps" || s["label"] != "o/typo" || u.src["o_typo"] != rt || !exists(listing) {
		t.Errorf("named: %s", toJSON(s))
	}

	// with something recorded from it, or waiting: no other address, but its channel
	const refused = "apps are installed from it: add the other address as a new source"
	other := O{"id": "o_typo", "type": "github", "repo": "o/apps", "channel": "tags"}
	if got := u.sourceEdit(other); got != refused {
		t.Errorf("installed: %v", got)
	}
	if got := u.sourceEdit(O{"id": "o_typo", "type": "github", "repo": "O/typo", "channel": "branch"}); got != nil || at("o_typo")["channel"] != "branch" {
		t.Errorf("installed, its channel: %v %v", got, at("o_typo"))
	}
	if u.src["o_typo"] == rt || exists(listing) {
		t.Error("another channel: the old listing goes")
	}
	delete(u.origins, "app")
	u.queue = []O{{"op": "install", "id": "app", "source": "o_typo"}}
	if got := u.sourceEdit(other); got != refused {
		t.Errorf("waiting: %v", got)
	}
	u.queue = nil

	// another address: another source in its place, with the name, here the
	// removed one of that repository, whose installed app is its again
	if got := u.sourceEdit(other); got != nil {
		t.Fatal(got)
	}
	if got := toJSON(u.stored[1]); got != `{"channel":"tags","id":"o_apps","name":"My apps","repo":"o/apps","type":"github"}` {
		t.Errorf("moved: %s", got)
	}
	if at("o_typo") != nil || u.src["o_typo"] != nil || u.src["o_apps"] == nil {
		t.Error("moved: the old source goes")
	}
	if o := obj(u.origins["old"]); o["source"] != "o_apps" || o["removed"] != nil {
		t.Errorf("origins: %s", toJSON(u.origins))
	}
	if got := u.sourceEdit(O{"id": "o_apps", "name": ""}); got != nil || at("o_apps")["name"] != nil {
		t.Errorf("an empty name: %v %v", got, at("o_apps"))
	}
	saved, err := loadSources(conf["sources"])
	if err != nil || len(saved) != 3 || saved[1]["id"] != "o_apps" {
		t.Errorf("sources.json: %v %v", saved, err)
	}
}

// slowReader: its listing waits for gate.
type slowReader struct {
	reader
	began, gate chan struct{}
}

func (r *slowReader) isNetwork() bool { return false }
func (r *slowReader) catalog([]string) (*listing, error) {
	close(r.began)
	<-r.gate
	return &listing{Mode: "catalog", Components: []O{{"id": "old", "version": "1.0.0"}}}, nil
}

// A read under way when the channel changes is not kept as the new one's.
func TestSourceEditDuringRead(t *testing.T) {
	r := &slowReader{began: make(chan struct{}), gate: make(chan struct{})}
	a := newAheadUnit(t, r, map[string]string{"lease": filepath.Join(t.TempDir(), "no-lease")})
	var read *future
	a.locked(func() {
		// the read goes through the runtime's reader, which a github one does not use
		a.stored = []O{{"id": "s", "type": "github", "repo": "o/r", "channel": "tags"}}
		read = a.checkSource("s", nil)
	})
	<-r.began
	a.locked(func() {
		if got := a.sourceEdit(O{"id": "s", "type": "github", "repo": "o/r", "channel": "releases"}); got != nil {
			t.Error(got)
		}
	})
	close(r.gate)
	a.locked(func() {
		a.await(read)
		if exists(a.cacheFile("s")) || len(a.src["s"].components) != 0 {
			t.Error("the old channel's listing is kept for the new one")
		}
	})
}
