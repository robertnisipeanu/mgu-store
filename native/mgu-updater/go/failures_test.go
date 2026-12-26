package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRetryTokenConversion(t *testing.T) {
	dir := t.TempDir()
	for file, text := range map[string]string{
		"repo": "ghu_first", "repo.json": `{"kind":"github","expiresAt":42,"refreshToken":"ghr_next"}`,
		"catalog": "private",
	} {
		if err := os.WriteFile(filepath.Join(dir, file), []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	index := filepath.Join(dir, "tokens.json")
	if err := os.Mkdir(index, 0o700); err != nil {
		t.Fatal(err)
	}
	sources := []O{{"id": "repo", "type": "github"}, {"id": "catalog", "type": "https"}}
	log := func(s string) { t.Log(s) }
	first := newTokens(dir)
	first.convert(sources, log)
	first.removeLegacy(log)
	if !exists(filepath.Join(dir, "repo")) || !exists(filepath.Join(dir, "repo.json")) || exists(filepath.Join(dir, "catalog")) {
		t.Fatal("only the unconverted GitHub credential and its metadata should remain")
	}
	if err := os.Remove(index); err != nil {
		t.Fatal(err)
	}
	next := newTokens(dir)
	id := next.convert(sources, log)["repo"]
	next.removeLegacy(log)
	stored := newTokens(dir)
	if len(stored.all()) != 1 || stored.text(id) != "ghu_first" || stored.get(id)["refreshToken"] != "ghr_next" || exists(filepath.Join(dir, "repo")) || exists(filepath.Join(dir, "repo.json")) {
		t.Fatal("retry must restore the metadata without duplicating the token")
	}
}

func TestLegacyTokenMetadata(t *testing.T) {
	dir := t.TempDir()
	token := filepath.Join(dir, "repo")
	if err := os.WriteFile(token, []byte("ghu_valid"), 0o600); err != nil {
		t.Fatal(err)
	}
	sources := []O{{"id": "repo", "type": "github"}}
	log := func(s string) { t.Log(s) }
	if err := os.Mkdir(token+".json", 0o700); err != nil {
		t.Fatal(err)
	}
	store := newTokens(dir)
	store.convert(sources, log)
	store.removeLegacy(log)
	if !exists(token) || len(store.all()) != 0 {
		t.Fatal("an unreadable metadata file must leave the token for retry")
	}
	if err := os.Remove(token + ".json"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(token+".json", nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if id := store.convert(sources, log)["repo"]; id == "" || store.text(id) != "ghu_valid" {
		t.Fatal("a corrupt sidecar must not block a known GitHub token")
	}
}

func TestDisableWebSaveFailure(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "web.json"), []byte(`{"enabled":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(dir, "web.json.tmp"), 0o700); err != nil {
		t.Fatal(err)
	}
	u := testUpdater(t, map[string]string{"state_dir": dir})
	u.mu.Lock()
	defer u.mu.Unlock()
	u.web.stub = &webStub{enabled: true}
	if !u.webEnabled {
		t.Fatal("phone access should start enabled")
	}
	reply := u.setWeb(false)
	if reply == nil || u.web.state()["error"] != reply || u.webEnabled || u.web.stub.enabled {
		t.Fatal("must disable immediately and report persistence failure to the caller and Store")
	}
	if err := os.Remove(filepath.Join(dir, "web.json.tmp")); err != nil {
		t.Fatal(err)
	}
	if u.setWeb(false) != nil || u.web.state()["error"] != nil || testUpdater(t, map[string]string{"state_dir": dir}).webEnabled {
		t.Fatal("successful retry must clear the warning and keep access disabled on restart")
	}
}

func TestQualifiedRequirementCycle(t *testing.T) {
	rows := &resolvedMap{m: map[string]resolvedRow{}}
	for id, dep := range map[string]string{"a": "b", "b": "a"} {
		rows.set(id+"@second", resolvedRow{entry: O{"id": id + "@second", "installAs": id, "version": "1.0.0", "kind": "tool", "requires": O{dep: "1.0.0"}}, source: "second"})
	}
	u := &updater{reads: map[string]any{"resolved": rows}, src: map[string]*runtime{"second": {}}}
	calls := 0
	u.stub.installedOf = func(string) *installedComp {
		calls++
		if calls > 10 {
			t.Fatal("unbounded requirement traversal")
		}
		return nil
	}
	a, _ := rows.get("a@second")
	if _, err := u.installPlan(a, nil); err == nil || !strings.Contains(err.Error(), "require each other") {
		t.Fatalf("cycle: %v", err)
	}
}

func TestWalkUnreadableFolder(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root can read the folder")
	}
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "nested"), 0); err != nil {
		t.Fatal(err)
	}
	if _, err := walkInside(dir, "", 1024); !os.IsPermission(err) {
		t.Fatalf("unreadable tree: %v", err)
	}
}

func TestFailedDeployRollback(t *testing.T) {
	dir := t.TempDir()
	u := testUpdater(t, map[string]string{"state_dir": dir, "deploy_tool": "mgu-deploy", "deploy": filepath.Join(dir, "missing")})
	u.mu.Lock()
	defer u.mu.Unlock()
	u.busy = O{}
	err := u.bootstrapCheck(O{"id": "mgu-deploy", "version": "2.0.0"}, filepath.Join(dir, "absent"), "versions/1.0.0", false)
	if err == nil || !strings.Contains(err.Error(), "going back to 1.0.0 failed") || strings.Contains(err.Error(), "kept") {
		t.Fatalf("rollback: %v", err)
	}
}
