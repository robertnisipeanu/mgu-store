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
		"including 3.0 MiB in preinstalled_apps", "Largest app packages (2",
		`2048  "/usr/lib/oap-mainapp/preinstalled_apps/robertn_store@0.9.56.tgz"`,
		`1024  "/usr/lib/oap-mainapp21/preinstalled_apps/other@1.2.3.tgz"`,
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
