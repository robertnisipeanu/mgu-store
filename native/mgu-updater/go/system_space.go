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
	ctx                           context.Context
	device                        uint64
	mounts                        map[string]bool
	links                         map[uint64]bool
	packages, files, recent, dirs rankedPaths
	packageBytes                  int64
	count, skipped                int
}

func (s *spaceScan) file(name string, stat *syscall.Stat_t) int64 {
	if stat.Nlink > 1 {
		if s.links[stat.Ino] {
			return 0
		}
		s.links[stat.Ino] = true
	}
	size := stat.Blocks * 512
	for _, app := range mainapps {
		if filepath.Dir(name) == app.root+"/preinstalled_apps" {
			s.packageBytes += size
			s.packages.add(name, size, size, 64)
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
	if s.mounts[name] {
		return 0
	}
	base := filepath.Base(name)
	full := filepath.Join(dir.Name(), base)
	var stat syscall.Stat_t
	if err := syscall.Lstat(full, &stat); err != nil {
		if !os.IsNotExist(err) {
			s.skipped++
		}
		return 0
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
		size := stat.Blocks*512 + s.walk(child, name+"/", depth+1)
		closeRead(child)
		s.dirs.add(name, size, size, 24)
		return size
	}
	return 0
}

// Visit the two package folders before a slow scan can exhaust its budget.
func (s *spaceScan) walk(dir *os.File, path string, depth int) int64 {
	var total int64
	first := map[string]bool{}
	for _, app := range mainapps {
		if rest, ok := strings.CutPrefix(app.root+"/preinstalled_apps", path); ok {
			next, _, _ := strings.Cut(rest, "/")
			first[next] = true
		}
	}
	for base := range first {
		if s.ctx.Err() == nil {
			total += s.entry(dir, path+base, depth)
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

func systemSpace(ctx context.Context, root, mountInfo string) string {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	s := spaceScan{ctx: ctx, mounts: map[string]bool{}, links: map[uint64]bool{}}
	// A bind mount may have the same device as /.
	for _, line := range fileLines(mountInfo) {
		if fields := strings.Fields(line); len(fields) >= 5 {
			s.mounts[unescapeMount(fields[4])] = true
		}
	}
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
	total := s.walk(dir, "/", 0)
	var b strings.Builder
	if ctx.Err() != nil || s.count >= scanLimit || s.skipped != 0 {
		fmt.Fprintf(&b, "Partial scan (%d entries visited, %d unreadable or too deep).\n", s.count, s.skipped)
	}
	fmt.Fprintf(&b, "Visible on /: %s MiB, including %s MiB in preinstalled_apps. Mounts and symlinks excluded.\n", megs(uint64(total)), megs(uint64(s.packageBytes)))
	s.packages.write(&b, "Largest app packages")
	s.files.write(&b, "Largest other files")
	s.recent.write(&b, "Most recently changed other files >= 64 KiB")
	s.dirs.write(&b, "Largest directories including descendants")
	return b.String()
}
