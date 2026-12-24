package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"time"
)

// Each allocation has one owner. Visit kept packages before snapshots so
// that a snapshot's hard link costs only its directory entry.
type spaceGroups map[string]int64

func (g spaceGroups) write(b *strings.Builder) {
	names := make([]string, 0, len(g))
	for k := range g {
		names = append(names, k)
	}
	sort.Strings(names)
	for _, k := range names {
		fmt.Fprintf(b, "%9d  %q\n", (g[k]+1023)/1024, k)
	}
}

func (s *spaceScan) charge(label string, size int64) {
	if label == "" {
		return
	}
	if _, ok := s.groups[label]; !ok && len(s.groups) >= 1024 {
		s.skipped++
		return
	}
	s.groups[label] += size
}

func (s *spaceScan) homeLabel(name string) string {
	if uid, ok := strings.CutPrefix(name, "oap_"); ok && digitsRe.MatchString(uid) {
		return "app " + s.apps[uid] + name
	}
	if strings.HasPrefix(name, ".mgu-archive-") {
		return "UID recovery/" + name
	}
	if strings.HasPrefix(name, ".mgu-deploy-") {
		return "saved app data/" + name
	}
	return "other OAP data"
}

// Never include driver profile names or the contents of an app's home
// in the report. Copies under the same uid across profiles add up.
func (s *spaceScan) dataLabel(name string) string {
	parts := strings.SplitN(strings.TrimPrefix(name, "/var/opt/"), "/", 5)
	switch parts[0] {
	case "personal":
		if len(parts) >= 4 && parts[2] == "oap" {
			return s.homeLabel(parts[3])
		}
		return ""
	case "public":
		if len(parts) < 3 {
			return ""
		}
		if parts[1] == "oap" {
			if len(parts) >= 4 && (parts[2] == ".mgu-deploy-aside" || parts[2] == ".mgu-deploy-discard") {
				return "saved app data/" + parts[2] + "/" + parts[3]
			}
			return s.homeLabel(parts[2])
		}
		return "home backups/" + parts[2]
	case "mgu-deploy":
		if len(parts) == 2 && parts[1] == "boot-reserve" {
			return "deploy boot reserve"
		}
		if len(parts) >= 3 {
			switch parts[1] {
			case "backups":
				return "snapshots/" + parts[2]
			case "kept":
				if len(parts) >= 4 {
					return "kept/" + parts[2] + "/" + parts[3]
				}
				return "kept folders"
			case "id8":
				if len(parts) >= 4 {
					return "id8/" + parts[2] + "/" + parts[3]
				}
				return "id8/" + parts[2]
			}
		}
		if len(parts) >= 2 && (strings.HasPrefix(parts[1], "app-home-") || strings.HasPrefix(parts[1], "stage-") || strings.HasPrefix(parts[1], "preflight-") || strings.Contains(parts[1], ".tmp-")) {
			return "deploy work/" + parts[1]
		}
	case "mgu-updater":
		if len(parts) >= 2 && parts[1] == "logs" {
			return "saved logs"
		}
		if len(parts) >= 2 && parts[1] == "state" {
			return "updater state"
		}
	}
	if len(parts) >= 3 && parts[1] == "versions" {
		return "tool " + strings.Join(parts[:3], "/")
	}
	return parts[0] + " (other)"
}

func dataPath(name string) bool {
	p := strings.SplitN(strings.TrimPrefix(name, "/var/opt/"), "/", 4)
	if len(p) < 2 {
		return !strings.HasPrefix(p[0], ".")
	}
	switch p[0] {
	case "public":
		return p[1] == "oap" || p[1] == "mgu-deploy-home-backups"
	case "personal":
		return len(p) < 3 || p[2] == "oap"
	}
	return true
}

func dataSpace(ctx context.Context, root, mountInfo string, apps map[string]string) string {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	s := newSpaceScan(ctx, mountInfo)
	s.data = true
	s.apps = apps
	if !s.mounts["/"] {
		return "(mount table unavailable)\n"
	}
	dir, err := os.Open(root)
	if err != nil {
		return err.Error() + "\n"
	}
	defer closeRead(dir)
	info, err := dir.Stat()
	if err != nil {
		return err.Error() + "\n"
	}
	s.device = info.Sys().(*syscall.Stat_t).Dev
	s.walk(dir, "/var/opt/", 0)
	var b strings.Builder
	s.partial(&b)
	b.WriteString("Allocated KiB by component and backup (shared files counted once, kept before snapshots). App homes include driver copies.\n")
	s.groups.write(&b)
	return b.String()
}

// System files outside the app package directories are attributed only
// when the installed tool declares them. Shared firmware edits stay separate.
func systemOwners(ctx context.Context, root string) map[string]string {
	const units = "/etc/systemd/system/"
	owners := map[string]string{}
	// The deploy tool generates its boot services outside the component manifest.
	for _, name := range []string{"mgu-app-fallback", "mgu-deploy-safe-mode", "mgu-deploy-wipe-guard", "mgu-deploy-cleanup", "mgu-deploy-verify", "mgu-deploy-apply"} {
		owners[units+name+".service"] = "mgu-deploy"
	}
	state, _ := readAppJSON(filepath.Join(root, "var/opt/mgu-deploy/state.json"))
	for id, raw := range obj(obj(state)["tools"]) {
		if ctx.Err() != nil {
			break
		}
		version := str(obj(raw), "version")
		if !isID(id) || !isSemver(version) {
			continue
		}
		manifest, _ := readAppJSON(filepath.Join(root, "var/opt", id, "versions", version, "component.json"))
		c := obj(manifest)
		if c["id"] != id || c["version"] != version {
			continue
		}
		for _, u := range arr(c["units"]) {
			path := units + str(obj(u), "name")
			owners[path] = id
			owners[path+".d/zz-mgu-deploy-limits.conf"] = id
		}
		for _, d := range arr(c["dropins"]) {
			owners[units+str(obj(d), "unit")+".d/"+str(obj(d), "name")] = id
		}
	}
	return owners
}
