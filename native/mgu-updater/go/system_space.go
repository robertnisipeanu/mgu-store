package main

import (
	"cmp"
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"
)

const scanLimit = 200000

type spaceEntry struct {
	path        string
	bytes, rank int64
}

type rankedPaths []spaceEntry

func (l *rankedPaths) add(path string, bytes, rank int64, limit int) {
	if bytes == 0 || len(*l) == limit && rank <= (*l)[limit-1].rank {
		return
	}
	i, _ := slices.BinarySearchFunc(*l, rank, func(a spaceEntry, b int64) int {
		return cmp.Compare(b, a.rank)
	})
	*l = slices.Insert(*l, i, spaceEntry{path, bytes, rank})
	if len(*l) > limit {
		*l = (*l)[:limit]
	}
}

func (l rankedPaths) write(b *strings.Builder, title string) {
	fmt.Fprintf(b, "%s (%d, allocated KiB)\n", title, len(l))
	for _, e := range l {
		fmt.Fprintf(b, "%9d  %q\n", (e.bytes+1023)/1024, e.path)
	}
}

type spaceScan struct {
	ctx                 context.Context
	device              uint64
	mounts              map[string]bool
	links               map[[2]uint64]bool
	data                bool
	groups              spaceGroups
	apps, owners        map[string]string
	encrypted           map[string]bool
	files, recent, dirs rankedPaths
	packageBytes        int64
	count, skipped      int
}

func (s *spaceScan) file(name string, stat *syscall.Stat_t) int64 {
	if stat.Nlink > 1 {
		key := [2]uint64{stat.Dev, stat.Ino}
		if s.links[key] {
			return 0
		}
		s.links[key] = true
	}
	size := stat.Blocks * 512
	if s.data {
		s.charge(s.dataLabel(name), size)
		return size
	}
	if _, pid, ok := strings.Cut(filepath.Base(name), ".tmp-"); ok && digitsRe.MatchString(pid) && !strings.Contains(name, "/preinstalled_apps/") {
		s.charge("temporary file "+name, size)
	}
	if id := s.owners[name]; id != "" {
		s.charge("tool "+id, size)
	}
	for _, app := range mainapps {
		if filepath.Dir(name) == app.root+"/preinstalled_apps" {
			s.packageBytes += size
			if strings.Contains(name, ".tgz.") && strings.Contains(name, ".tmp-") {
				s.charge("temporary package "+name, size)
			} else {
				s.charge("package "+name, size)
			}
			return size
		}
	}
	s.files.add(name, size, size, 32)
	// A tool installed over a firmware file may preserve its modification time.
	if size >= 64<<10 {
		s.recent.add(name, size, stat.Ctim.Nano(), 24)
	}
	return size
}

func (s *spaceScan) entry(dir *os.File, name string, depth int) int64 {
	if s.data && !dataPath(name) {
		return 0
	}
	if s.mounts[name] && !(s.data && s.encrypted[name]) {
		return 0
	}
	base := filepath.Base(name)
	full := filepath.Join(dir.Name(), base)
	var stat syscall.Stat_t
	if err := syscall.Lstat(fmt.Sprintf("/proc/self/fd/%d/%s", dir.Fd(), base), &stat); err != nil {
		if !os.IsNotExist(err) {
			s.skipped++
		}
		return 0
	}
	if s.data && s.encrypted[name] {
		defer func(dev uint64) { s.device = dev }(s.device)
		s.device = stat.Dev
	}
	if stat.Dev != s.device {
		return 0
	}
	switch stat.Mode & syscall.S_IFMT {
	case syscall.S_IFREG:
		return s.file(name, &stat)
	case syscall.S_IFDIR:
		if depth >= 48 {
			s.skipped++
			return 0
		}
		fd, err := syscall.Openat(int(dir.Fd()), base, syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
		if err != nil {
			s.skipped++
			return 0
		}
		child := os.NewFile(uintptr(fd), full)
		if s.data {
			s.charge(s.dataLabel(name), stat.Blocks*512)
		}
		size := stat.Blocks*512 + s.walk(child, name+"/", depth+1)
		closeRead(child)
		if !s.data {
			s.dirs.add(name, size, size, 24)
		}
		return size
	}
	return 0
}

// Prioritize packages and services before a slow scan can exhaust its budget.
func (s *spaceScan) walk(dir *os.File, path string, depth int) int64 {
	var total int64
	first := map[string]bool{}
	priorities := []string{"/etc/systemd/system", "/opt"}
	for _, app := range mainapps {
		priorities = append(priorities, app.root+"/preinstalled_apps")
	}
	priorities = append(priorities, "/usr/local")
	if s.data {
		priorities = []string{"/var/opt/mgu-deploy/kept", "/var/opt/public/oap", "/var/opt/personal"}
	}
	for _, target := range priorities {
		if rest, ok := strings.CutPrefix(target, path); ok {
			next, _, _ := strings.Cut(rest, "/")
			if !first[next] && s.ctx.Err() == nil && s.count < scanLimit {
				first[next] = true
				total += s.entry(dir, path+next, depth)
			}
		}
	}
	for {
		names, err := dir.Readdirnames(128)
		if err != nil {
			if err != io.EOF {
				s.skipped++
			}
			return total
		}
		for _, base := range names {
			if s.ctx.Err() != nil || s.count >= scanLimit {
				return total
			}
			s.count++
			if !first[base] {
				total += s.entry(dir, path+base, depth)
			}
		}
	}
}

func newSpaceScan(ctx context.Context, mountInfo string) *spaceScan {
	s := &spaceScan{ctx: ctx, mounts: map[string]bool{}, encrypted: map[string]bool{}, links: map[[2]uint64]bool{}, groups: spaceGroups{}}
	// A bind mount may have the same device as its parent.
	for _, line := range fileLines(mountInfo) {
		if fields := strings.Fields(line); len(fields) >= 5 {
			name := unescapeMount(fields[4])
			s.mounts[name] = true
			if name == "/var/opt/public" || name == "/var/opt/personal" {
				s.encrypted[name] = strings.Contains(line, " - ecryptfs ")
			}
		}
	}
	return s
}

func (s *spaceScan) partial(b *strings.Builder) {
	if s.ctx.Err() != nil || s.count >= scanLimit || s.skipped != 0 {
		fmt.Fprintf(b, "Partial scan (%d entries visited, %d entries skipped).\n", s.count, s.skipped)
	}
}

func systemSpace(ctx context.Context, root, mountInfo string) string {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	s := newSpaceScan(ctx, mountInfo)
	if !s.mounts["/"] {
		return "(mount table unavailable)\n"
	}
	s.owners = systemOwners(ctx, root)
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
	total := s.walk(dir, "/", 0)
	var b strings.Builder
	s.partial(&b)
	for _, app := range mainapps {
		if p := app.root + "/preinstalled_apps"; s.mounts[p] {
			fmt.Fprintf(&b, "%s is a separate mount, excluded.\n", p)
		}
	}
	fmt.Fprintf(&b, "Visible on /: %s MiB, including %s MiB in preinstalled_apps. Mounts and symlinks excluded.\n", megs(uint64(total)), megs(uint64(s.packageBytes)))
	b.WriteString("App packages, temporary files and tool services (allocated KiB)\n")
	s.groups.write(&b)
	s.files.write(&b, "Largest other files")
	s.recent.write(&b, "Most recently changed other files >= 64 KiB")
	s.dirs.write(&b, "Largest directories including descendants")
	return b.String()
}
