package main

// source-edit: a stored source's name and where it is read; its id, and with
// it what is installed from it, stay.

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
		{O{"id": "shop", "name": "a\nb"}, "a name is up to 64 characters, without a /"},
		{O{"id": "shop", "name": 5.0}, "a name is up to 64 characters, without a /"},
		{O{"id": "shop", "name": "robertnisipeanu/idrive-apps"}, "a name is up to 64 characters, without a /"},
		{O{"id": "shop", "name": "robertnisipeanu\u2215idrive-apps"}, "a name is up to 64 characters, without a /"},
		{O{"id": "shop", "name": "\u202espoof"}, "a name is up to 64 characters, without a /"},
		{O{"id": "o_typo", "type": "github", "repo": "robertnisipeanu/MGU-store"}, "robertnisipeanu/MGU-store is already a source"},
		{O{"id": "o_typo", "type": "https", "url": "https://example.com/catalog.json"}, "this is another source: add it instead"},
		{O{"id": "shop", "type": "github", "repo": "o/r"}, "this is another source: add it instead"},
		{O{"id": "shop", "type": "https", "url": "https://mgu-store.com/catalog.json"}, "mgu-store.com is blocked"},
		{O{"id": "shop", "type": "https", "url": "http://example.org/x"}, "url must be https://"},
		{O{"id": "shop", "type": "https", "url": "https://example.com/catalog.json"}, "Remove its licence codes before changing its server"},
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

	// with something from it installed, or waiting: no other address, but its channel
	const refused = "apps are installed from it: add the other address as a new source"
	other := O{"id": "o_typo", "type": "github", "repo": "o/apps"}
	u.stub.installedOf = func(id string) *installedComp {
		if id == "app" {
			return &installedComp{}
		}
		return nil
	}
	if got := u.sourceEdit(other); got != refused {
		t.Errorf("installed: %v", got)
	}
	if got := u.sourceEdit(O{"id": "o_typo", "type": "github", "repo": "O/typo", "channel": "branch"}); got != nil || at("o_typo")["channel"] != "branch" {
		t.Errorf("installed, its channel: %v %v", got, at("o_typo"))
	}
	u.stub.installedOf = func(string) *installedComp { return nil }
	u.queue = []O{{"op": "install", "id": "app", "source": "o_typo"}}
	if got := u.sourceEdit(other); got != refused {
		t.Errorf("waiting: %v", got)
	}
	u.queue = nil

	// another repository: the id and the name stay, what was read goes, and
	// what a removed source of that repository installed is this one's
	if got := u.sourceEdit(O{"id": "o_typo", "type": "github", "repo": "o/apps", "channel": "tags"}); got != nil {
		t.Fatal(got)
	}
	if got := toJSON(at("o_typo")); got != `{"channel":"tags","id":"o_typo","name":"My apps","repo":"o/apps","type":"github"}` {
		t.Errorf("moved: %s", got)
	}
	if u.src["o_typo"] == rt || len(u.src["o_typo"].components) != 0 || exists(listing) {
		t.Error("moved: the old listing goes")
	}
	if obj(u.origins["app"])["source"] != "o_typo" || obj(u.origins["old"])["source"] != "o_typo" || obj(u.origins["old"])["removed"] != nil {
		t.Errorf("origins: %s", toJSON(u.origins))
	}

	// the same server: its codes stay
	if got := u.sourceEdit(O{"id": "shop", "type": "https", "url": "https://example.org/v2/catalog.json"}); got != nil {
		t.Fatal(got)
	}
	if len(u.codes.of("shop")) != 1 {
		t.Error("codes: kept on the same server")
	}
	saved, err := loadSources(conf["sources"])
	if err != nil || len(saved) != 3 || saved[1]["name"] != "My apps" || saved[2]["url"] != "https://example.org/v2/catalog.json" {
		t.Errorf("sources.json: %v %v", saved, err)
	}
	if got := u.sourceEdit(O{"id": "o_typo", "name": ""}); got != nil || at("o_typo")["name"] != nil {
		t.Errorf("an empty name: %v %v", got, at("o_typo"))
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

// A code being checked when the address changes is not stored for the new one.
func TestSourceEditDuringCodeAdd(t *testing.T) {
	r := &slowReader{began: make(chan struct{}), gate: make(chan struct{})}
	lease := filepath.Join(t.TempDir(), "lease")
	if err := os.WriteFile(lease, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	a := newAheadUnit(t, r, map[string]string{"lease": lease})
	a.rt.def = O{"id": "s", "type": "https", "url": "https://example.org/catalog.json"}
	answer := make(chan O, 1)
	a.locked(func() {
		a.stored = []O{a.rt.def}
		if got := a.codeAdd(O{"source": "s", "code": "abcd-1234"}, func(o O) { answer <- o }); got != answeredLater {
			t.Fatal(got)
		}
	})
	<-r.began
	a.locked(func() {
		_ = os.Remove(lease)
		if got := a.sourceEdit(O{"id": "s", "type": "https", "url": "https://example.com/catalog.json"}); got != nil {
			t.Error(got)
		}
	})
	close(r.gate)
	if got := <-answer; got["error"] != "the source was changed or removed" {
		t.Errorf("answer: %s", toJSON(got))
	}
	a.locked(func() {
		if len(a.codes.of("s")) != 0 {
			t.Error("the code is stored for another server")
		}
	})
}

// A read under way when the address changes is not kept as the new one's.
func TestSourceEditDuringRead(t *testing.T) {
	r := &slowReader{began: make(chan struct{}), gate: make(chan struct{})}
	a := newAheadUnit(t, r, map[string]string{"lease": filepath.Join(t.TempDir(), "no-lease")})
	var read *future
	a.locked(func() {
		a.rt.def = O{"id": "s", "type": "https", "url": "https://example.org/old.json"}
		a.stored = []O{a.rt.def}
		read = a.checkSource("s", nil)
	})
	<-r.began
	a.locked(func() {
		if got := a.sourceEdit(O{"id": "s", "type": "https", "url": "https://example.org/catalog.json"}); got != nil {
			t.Error(got)
		}
	})
	close(r.gate)
	a.locked(func() {
		a.await(read)
		if exists(a.cacheFile("s")) || len(a.src["s"].components) != 0 {
			t.Error("the old address's listing is kept for the new one")
		}
	})
}
