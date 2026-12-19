package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

func TestSystemSpace(t *testing.T) {
	root := t.TempDir()
	mountInfo := filepath.Join(t.TempDir(), "mountinfo")
	writeFiles(t, root, map[string]string{
		"usr/lib/oap-mainapp/preinstalled_apps/robertn_store@0.9.56.tgz": strings.Repeat("x", 2*mib),
		"usr/lib/oap-mainapp21/preinstalled_apps/other@1.2.3.tgz":        strings.Repeat("y", mib),
		"var/opt/ignored":    "data",
		"other mount/hidden": "bind",
		"etc/odd\nname":      "private text",
	})
	if err := os.WriteFile(mountInfo, []byte("1 0 1:1 / / ro - ext4 root ro\n2 1 1:2 / /var/opt rw - ext4 data rw\n3 1 1:1 /a /other\\040mount ro - ext4 root ro\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(root, "var/opt"), filepath.Join(root, "link")); err != nil {
		t.Fatal(err)
	}
	writeFiles(t, root, map[string]string{"opt/vendor/tool": strings.Repeat("v", 64<<10)})
	out := systemSpace(t.Context(), root, mountInfo)
	for _, want := range []string{
		"including 3.0 MiB in preinstalled_apps", "App packages, temporary files",
		`2048  "package /usr/lib/oap-mainapp/preinstalled_apps/robertn_store@0.9.56.tgz"`,
		`1024  "package /usr/lib/oap-mainapp21/preinstalled_apps/other@1.2.3.tgz"`,
		"Largest other files (2", "Most recently changed other files >= 64 KiB (1",
		"/opt/vendor/tool", `"/opt/vendor"`, `odd\nname`,
	} {
		if !strings.Contains(out, want) {
			t.Errorf("missing %q in %s", want, out)
		}
	}
	for _, bad := range []string{"Partial", "ignored", "hidden", "private text", "/link", "/var/opt"} {
		if strings.Contains(out, bad) {
			t.Errorf("unexpected %q in %s", bad, out)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if partial := systemSpace(ctx, root, mountInfo); !strings.Contains(partial, "Partial") || strings.Contains(partial, "robertn_store") {
		t.Error(partial)
	}
	if got := systemSpace(t.Context(), root, ""); !strings.Contains(got, "unavailable") {
		t.Error(got)
	}
}

func TestSystemSpaceLinks(t *testing.T) {
	root := t.TempDir()
	writeFiles(t, root, map[string]string{"a\nb": "private text"})
	if err := os.Link(filepath.Join(root, "a\nb"), filepath.Join(root, "c\nd")); err != nil {
		t.Fatal(err)
	}
	out := systemSpace(t.Context(), root, "/proc/self/mountinfo")
	if !strings.Contains(out, "Largest other files (1,") || !strings.Contains(out, `\n`) || strings.Contains(out, "private text") {
		t.Error(out)
	}
}

func TestRecentToolAmongLargeFiles(t *testing.T) {
	var s spaceScan
	for i := range 35 {
		s.file(fmt.Sprintf("/usr/lib/stock%d", i), &syscall.Stat_t{Blocks: 256, Ctim: syscall.Timespec{Sec: int64(i)}})
	}
	s.file("/opt/vendor/tool", &syscall.Stat_t{Blocks: 128, Ctim: syscall.Timespec{Sec: 100}})
	if len(s.files) != 32 || s.files[31].bytes != 128<<10 || len(s.recent) != 24 || s.recent[0].path != "/opt/vendor/tool" {
		t.Errorf("a smaller recent tool should appear in the recent files: %v", s)
	}
}

func TestDataSpace(t *testing.T) {
	root := t.TempDir()
	writeFiles(t, root, map[string]string{
		"mgu-deploy/kept/store/store@1.2.3.tgz":           strings.Repeat("x", mib),
		"mgu-deploy/backups/stock/manifest":               "{}",
		"mgu-deploy/backups/recent/manifest":              "{}",
		"mgu-deploy/id8/queue/store@2.0.0.tgz.tmp-135":    "cut",
		"mgu-updater/logs/report.zip":                     "log",
		"mgu-updater/credentials/personal-token":          "secret",
		"mgu-store-fonts/versions/1.0.0/fonts/korean.bin": "font",
		"public/oap/oap_12204/source/app.js":              strings.Repeat("x", mib),
		"public/oap/.mgu-archive-12206-key/owners.json":   "{}",
		"personal/driver-name/oap/oap_12204/data/private": strings.Repeat("x", mib),
		"public/mgu-deploy-home-backups/backup.tgz":       "archived",
		"public/oap/oap_12205/data/private":               "unknown",
		".public/raw":                                     "encrypted",
		"mounted/versions/ignored/data":                   "other",
	})
	if err := os.Link(filepath.Join(root, "mgu-deploy/kept/store/store@1.2.3.tgz"), filepath.Join(root, "mgu-deploy/backups/recent/package")); err != nil {
		t.Fatal(err)
	}
	info := filepath.Join(t.TempDir(), "mountinfo")
	err := os.WriteFile(info, []byte("1 0 1:1 / / ro - ext4 root ro\n2 1 1:2 / /var/opt rw - ext4 data rw\n3 2 0:1 / /var/opt/public rw - ecryptfs /var/opt/.public rw\n4 2 1:2 /a /var/opt/mounted rw - ext4 data rw\n"), 0600)
	if err != nil {
		t.Fatal(err)
	}
	out := dataSpace(t.Context(), root, info, map[string]string{"12204": "[store] "})
	for _, want := range []string{"snapshots/stock", "snapshots/recent", "1024  \"kept/store/store@1.2.3.tgz\"", "tool mgu-store-fonts/versions/1.0.0", "saved logs", "UID recovery/.mgu-archive-12206-key", "home backups/backup.tgz", "app oap_12205", "id8/queue/store@2.0.0.tgz.tmp-135"} {
		if !strings.Contains(out, want) {
			t.Errorf("missing %q in %s", want, out)
		}
	}
	for _, bad := range []string{"Partial", "driver-name", "personal-token", "secret", "private", "ignored", ".public", "raw"} {
		if strings.Contains(out, bad) {
			t.Errorf("unexpected %q in %s", bad, out)
		}
	}
	var kb int
	for _, line := range strings.Split(out, "\n") {
		if strings.Contains(line, "app [store] oap_12204") {
			if _, err := fmt.Sscan(line, &kb); err != nil {
				t.Fatal(err)
			}
		}
		if strings.Contains(line, "snapshots/recent") {
			var used int
			if _, err := fmt.Sscan(line, &used); err != nil || used >= 1024 {
				t.Error(line)
			}
		}
	}
	if kb < 2048 || kb >= 3072 {
		t.Error(out)
	}
}

func TestSystemComponents(t *testing.T) {
	root := t.TempDir()
	writeFiles(t, root, map[string]string{
		"var/opt/mgu-deploy/state.json":                                         `{"tools":{"sample":{"version":"1.0.0"}}}`,
		"var/opt/sample/versions/1.0.0/component.json":                          `{"id":"sample","version":"1.0.0","units":[{"name":"example.service"}],"dropins":[{"unit":"other.service","name":"sample.conf"}]}`,
		"etc/systemd/system/example.service":                                    strings.Repeat("x", mib),
		"etc/systemd/system/other.service.d/sample.conf":                        strings.Repeat("x", mib),
		"usr/lib/oap-mainapp/preinstalled_apps/app@1.0.0.tgz.mgu-deploy.tmp-42": "partial",
	})
	out := systemSpace(t.Context(), root, "/proc/self/mountinfo")
	if !strings.Contains(out, `2048  "tool sample"`) || !strings.Contains(out, `temporary package /usr/lib/oap-mainapp/preinstalled_apps/app@1.0.0.tgz.mgu-deploy.tmp-42`) {
		t.Error(out)
	}
}
