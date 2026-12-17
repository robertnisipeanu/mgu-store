package main

// The phone page's "system" log (README.md, "Phone page"): a snapshot of the
// unit for finding what makes it slow. Uptime and load; CPU use over
// sysSample; memory; each process's CPU and memory, and their sums per
// systemd service; free space; the network interfaces with their radios,
// the uplink's status; what powered the car's Wi-Fi on and off this boot
// (wifipower.go); and the kernel's out-of-memory kills.

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// The phone page's logs besides the units' journals (webUnits).
const (
	bootJournalUnit = "journal"
	sysReportUnit   = "system"
)

var (
	webLogs  = []string{bootJournalUnit, sysReportUnit}
	webLogMu sync.Mutex
)

var (
	procRoot  = "/proc"
	sysRoot   = "/sys"
	sysSample = 3 * time.Second
	sysWait   = func() { time.Sleep(sysSample) } // between the two samples
	sysDisks  = []string{"/", "/var", "/var/opt", "/tmp", "/run"}
	oomRe     = regexp.MustCompile(`(?i)out of memory|oom-kill|oom_reaper|invoked oom-killer|lowmemorykiller|killed process`)
)

// USER_HZ, the unit of /proc's CPU times on Linux.
const userHz = 100

const (
	bootJournalLines = 20000
	bootJournalMax   = 4 << 20
	oomMax           = 100
	cmdMax           = 160
	mib              = 1 << 20
	// the whole report, within the phone page's wait for the updater (webAskWait)
	sysTime = 25 * time.Second
)

type procSample struct {
	pid       int
	comm, cmd string
	state     string
	ticks     uint64
	rss, swap uint64 // bytes
	threads   int
	uid       string
	service   string
	kernel    bool
	cpu       float64 // % of one CPU over the sample
}

// systemReport: the snapshot as text; a part that cannot be read says why.
func systemReport(uplinkStatus, registry string, uids any) string {
	ctx, cancel := context.WithTimeout(context.Background(), sysTime)
	defer cancel()
	var b strings.Builder
	threads0 := readThreads(ctx)
	cpu0 := readCPU()
	procs0 := readProcs()
	start := time.Now()
	sysWait()
	cpu1 := readCPU()
	procs1 := readProcs()
	secs := time.Since(start).Seconds()
	threads1 := readThreads(ctx)

	b.WriteString("==== overview ====\n")
	fmt.Fprintf(&b, "time %s\n", time.Now().UTC().Format(time.RFC3339))
	if f := strings.Fields(sysFile(filepath.Join(procRoot, "uptime"))); len(f) > 0 {
		if s, err := strconv.ParseFloat(f[0], 64); err == nil {
			fmt.Fprintf(&b, "up %s\n", (time.Duration(s) * time.Second).String())
		}
	}
	fmt.Fprintf(&b, "load %s", orWhy(sysFile(filepath.Join(procRoot, "loadavg")), "unreadable"))
	fmt.Fprintf(&b, "kernel %s", orWhy(sysFile(filepath.Join(procRoot, "version")), "unreadable"))
	fmt.Fprintf(&b, "CPUs %d\n", cpuCount())
	b.WriteString(cpuLine(cpu0, cpu1, secs))
	for _, p := range []string{"cpu", "memory", "io"} {
		if t := sysFile(filepath.Join(procRoot, "pressure", p)); t != "" {
			for _, l := range strings.Split(strings.TrimSpace(t), "\n") {
				fmt.Fprintf(&b, "pressure %s %s\n", p, l)
			}
		}
	}

	b.WriteString("\n==== memory (/proc/meminfo) ====\n")
	b.WriteString(orWhy(sysFile(filepath.Join(procRoot, "meminfo")), "unreadable"))

	procs := procCPU(procs0, procs1, secs)
	fmt.Fprintf(&b, "\n==== processes (CPU over %.1f s, 100%% = one CPU) ====\n", secs)
	apps := registryApps(registry)
	b.WriteString(procTable(procs, apps))
	b.WriteString("\n==== services (their processes summed) ====\n")
	b.WriteString(serviceTable(procs))
	b.WriteString(threadReport(threads0, threads1, procs1, apps))

	b.WriteString("\n==== disks ====\n")
	b.WriteString(diskTable(sysDisks))
	b.WriteString("\n==== app UIDs (last deploy status) ====\n")
	b.WriteString(uidReport(uids))

	b.WriteString("\n==== network ====\n")
	b.WriteString(netTable())
	b.WriteString("\n==== wireless link changes and load (UTC) ====\n")
	b.WriteString(linkHistory.text())
	b.WriteString("\n==== sleep and connectivity journal ====\n")
	b.WriteString(connectionHistory.text())
	if t := sysFile(filepath.Join(procRoot, "net", "wireless")); t != "" {
		b.WriteString("\n/proc/net/wireless\n" + t)
	}
	if iw, err := exec.LookPath("iw"); err == nil {
		out, err := exec.CommandContext(ctx, iw, "dev").Output()
		b.WriteString("\niw dev\n" + orWhy(string(out), errText(err)))
	}
	if uplinkStatus != "" {
		st := orWhy(sysFile(uplinkStatus), "none")
		if !strings.HasSuffix(st, "\n") {
			st += "\n"
		}
		b.WriteString("\nuplink status (" + uplinkStatus + ")\n" + st)
	}

	b.WriteString("\n==== Wi-Fi power (this boot's journal) ====\n")
	b.WriteString(wifiPower(ctx))

	b.WriteString("\n==== out-of-memory kills (kernel log, last 2 days) ====\n")
	b.WriteString(oomLines(ctx))
	return b.String()
}

// Use one deploy snapshot for the registry and quota. A live registry
// read could pair an old home with a registration from another install.
func uidReport(v any) string {
	pool := obj(v)
	counts := uidsOf(v)
	if counts["held"] == nil {
		return "(unavailable)\n"
	}
	var b strings.Builder
	if at, err := time.Parse(time.RFC3339, str(pool, "sampled_at")); err == nil {
		fmt.Fprintf(&b, "sampled %s\n", at.UTC().Format(time.RFC3339))
	}
	fmt.Fprintf(&b, "%v free of %v, %v held without a registration\n", counts["free"], counts["size"], counts["held"])
	if pool["registry_valid"] == false {
		b.WriteString("Registry empty, invalid or ambiguous. Counts may be incomplete.\n")
	}
	appID := func(v any) string {
		if id, ok := v.(string); ok && registryID.MatchString(id) {
			return id
		}
		return "?"
	}
	claims := obj(pool["registered"])
	for _, uid := range sortedKeys(claims) {
		if !digitsRe.MatchString(uid) {
			continue
		}
		ids := arr(claims[uid])
		label := "registered"
		if len(ids) > 1 {
			label = "duplicate"
		}
		for _, id := range ids {
			fmt.Fprintf(&b, "%s %s %s\n", uid, label, appID(id))
		}
	}
	for _, row := range arr(pool["held"]) {
		h := obj(row)
		uid, ok := num(h, "uid")
		if !ok || !isIDNum(uid) {
			continue
		}
		label := "held"
		if h["temporary"] == true {
			label = "held (source_tmp)"
		}
		fmt.Fprintf(&b, "%d %s %s\n", int64(uid), label, appID(h["id"]))
	}
	return b.String()
}

func sysFile(p string) string {
	data, err := os.ReadFile(p)
	if err != nil {
		return ""
	}
	return string(data)
}

func orWhy(text, why string) string {
	if text == "" {
		return "(" + why + ")\n"
	}
	return text
}

func errText(err error) string {
	if err == nil {
		return "empty"
	}
	return err.Error()
}

func cpuCount() int {
	n := 0
	for _, l := range strings.Split(sysFile(filepath.Join(procRoot, "stat")), "\n") {
		if strings.HasPrefix(l, "cpu") && len(l) > 3 && l[3] >= '0' && l[3] <= '9' {
			n++
		}
	}
	return n
}

// readCPU: /proc/stat's all-CPU times (user nice system idle iowait irq softirq steal).
func readCPU() []uint64 {
	for _, l := range strings.Split(sysFile(filepath.Join(procRoot, "stat")), "\n") {
		f := strings.Fields(l)
		if len(f) > 1 && f[0] == "cpu" {
			var v []uint64
			for _, x := range f[1:] {
				n, _ := strconv.ParseUint(x, 10, 64)
				v = append(v, n)
			}
			for len(v) < 8 {
				v = append(v, 0)
			}
			return v[:8]
		}
	}
	return nil
}

func cpuLine(a, b []uint64, secs float64) string {
	if a == nil || b == nil {
		return "cpu (unreadable)\n"
	}
	d := make([]float64, 8)
	total := 0.0
	for i := range d {
		if b[i] >= a[i] {
			d[i] = float64(b[i] - a[i])
		}
		total += d[i]
	}
	if total == 0 {
		return "cpu (no change)\n"
	}
	pc := func(x float64) float64 { return 100 * x / total }
	return fmt.Sprintf("cpu over %.1f s, all CPUs: user %.0f%%, system %.0f%%, irq %.0f%%, iowait %.0f%%, idle %.0f%%, steal %.0f%%\n",
		secs, pc(d[0]+d[1]), pc(d[2]), pc(d[5]+d[6]), pc(d[4]), pc(d[3]), pc(d[7]))
}

// readProcs: every process in procRoot by pid.
func readProcs() map[int]*procSample {
	out := map[int]*procSample{}
	ents, err := os.ReadDir(procRoot)
	if err != nil {
		return out
	}
	for _, e := range ents {
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		if p := readProc(pid); p != nil {
			out[pid] = p
		}
	}
	return out
}

func taskStat(dir string) (string, []string) {
	stat := sysFile(filepath.Join(dir, "stat"))
	open, end := strings.IndexByte(stat, '('), strings.LastIndexByte(stat, ')')
	if open < 0 || end < open {
		return "", nil
	}
	return stat[open+1 : end], strings.Fields(stat[end+1:])
}

func readProc(pid int) *procSample {
	dir := filepath.Join(procRoot, strconv.Itoa(pid))
	comm, f := taskStat(dir)
	if len(f) < 22 {
		return nil
	}
	num := func(i int) uint64 { n, _ := strconv.ParseUint(f[i], 10, 64); return n }
	p := &procSample{pid: pid, comm: comm, state: f[0], ticks: num(11) + num(12),
		rss: num(21) * uint64(os.Getpagesize()), threads: int(num(17))}
	cmd := strings.TrimSpace(strings.ReplaceAll(sysFile(filepath.Join(dir, "cmdline")), "\x00", " "))
	p.kernel = cmd == ""
	if p.kernel {
		cmd = "[" + p.comm + "]"
	}
	if len(cmd) > cmdMax {
		cmd = cmd[:cmdMax] + "…"
	}
	p.cmd = cmd
	for _, l := range strings.Split(sysFile(filepath.Join(dir, "status")), "\n") {
		f := strings.Fields(l)
		switch {
		case len(f) >= 2 && f[0] == "Uid:":
			p.uid = f[1]
		case len(f) >= 2 && f[0] == "VmSwap:":
			n, _ := strconv.ParseUint(f[1], 10, 64)
			p.swap = n * 1024
		}
	}
	p.service = cgroupService(sysFile(filepath.Join(dir, "cgroup")))
	return p
}

// cgroupService: the systemd unit a process runs in, from /proc/<pid>/cgroup
// (the name=systemd hierarchy, or cgroup v2's "0::"); "-" for the root.
func cgroupService(text string) string {
	path := ""
	for _, l := range strings.Split(text, "\n") {
		parts := strings.SplitN(l, ":", 3)
		if len(parts) != 3 {
			continue
		}
		if parts[1] == "name=systemd" {
			path = parts[2]
			break
		}
		if parts[0] == "0" && parts[1] == "" {
			path = parts[2]
		}
	}
	path = strings.TrimSpace(path)
	if path == "" || path == "/" {
		return "-"
	}
	segs := strings.Split(strings.Trim(path, "/"), "/")
	for i := len(segs) - 1; i >= 0; i-- {
		if strings.HasSuffix(segs[i], ".service") || strings.HasSuffix(segs[i], ".scope") {
			return segs[i]
		}
	}
	return segs[len(segs)-1]
}

// procCPU: the second sample's processes with their CPU over the sample,
// user processes and the kernel threads that used CPU, by CPU then memory.
func procCPU(a, b map[int]*procSample, secs float64) []*procSample {
	var out []*procSample
	for pid, p := range b {
		var before uint64
		if q, ok := a[pid]; ok && q.ticks <= p.ticks {
			before = q.ticks
		}
		if secs > 0 {
			p.cpu = 100 * float64(p.ticks-before) / userHz / secs
		}
		if p.kernel && p.cpu == 0 {
			continue
		}
		out = append(out, p)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].cpu != out[j].cpu {
			return out[i].cpu > out[j].cpu
		}
		if out[i].rss != out[j].rss {
			return out[i].rss > out[j].rss
		}
		return out[i].pid < out[j].pid
	})
	return out
}

func megs(n uint64) string { return fmt.Sprintf("%.1f", float64(n)/mib) }

func procTable(ps []*procSample, apps map[string]string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "%7s %6s %8s %8s %4s %1s %6s %-32s %s\n", "PID", "CPU%", "RSS MiB", "SWAP MiB", "THR", "S", "UID", "SERVICE", "COMMAND")
	for _, p := range ps {
		fmt.Fprintf(&b, "%7d %6.1f %8s %8s %4d %1s %6s %-32s %s\n", p.pid, p.cpu, megs(p.rss), megs(p.swap), p.threads, p.state, p.uid, p.service, apps[p.uid]+p.cmd)
	}
	return b.String()
}

func serviceTable(ps []*procSample) string {
	type sum struct {
		name      string
		cpu       float64
		rss, swap uint64
		n         int
	}
	by := map[string]*sum{}
	for _, p := range ps {
		if p.kernel {
			continue
		}
		s := by[p.service]
		if s == nil {
			s = &sum{name: p.service}
			by[p.service] = s
		}
		s.cpu += p.cpu
		s.rss += p.rss
		s.swap += p.swap
		s.n++
	}
	var list []*sum
	for _, s := range by {
		list = append(list, s)
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].cpu != list[j].cpu {
			return list[i].cpu > list[j].cpu
		}
		if list[i].rss != list[j].rss {
			return list[i].rss > list[j].rss
		}
		return list[i].name < list[j].name
	})
	var b strings.Builder
	fmt.Fprintf(&b, "%6s %8s %8s %5s %s\n", "CPU%", "RSS MiB", "SWAP MiB", "PROCS", "SERVICE")
	for _, s := range list {
		fmt.Fprintf(&b, "%6.1f %8s %8s %5d %s\n", s.cpu, megs(s.rss), megs(s.swap), s.n, s.name)
	}
	return b.String()
}

func diskTable(paths []string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "%-10s %9s %9s %9s %6s\n", "PATH", "SIZE MiB", "USED MiB", "FREE MiB", "INODES")
	for _, p := range paths {
		var s syscall.Statfs_t
		if err := syscall.Statfs(p, &s); err != nil {
			fmt.Fprintf(&b, "%-10s (%s)\n", p, err.Error())
			continue
		}
		bs := uint64(s.Bsize)
		size, free := s.Blocks*bs, s.Bavail*bs
		used := size - s.Bfree*bs
		inodes := "-"
		if s.Files > 0 {
			inodes = fmt.Sprintf("%d%%", 100*(s.Files-s.Ffree)/s.Files)
		}
		fmt.Fprintf(&b, "%-10s %9s %9s %9s %6s\n", p, megs(size), megs(used), megs(free), inodes)
	}
	return b.String()
}

// netTable: each interface, its state, its radio (phy) and IPv4 addresses.
func netTable() string {
	var b strings.Builder
	fmt.Fprintf(&b, "%-16s %-8s %-6s %s\n", "INTERFACE", "STATE", "RADIO", "ADDRESSES")
	ents, err := os.ReadDir(filepath.Join(sysRoot, "class", "net"))
	if err != nil {
		return b.String() + "(" + err.Error() + ")\n"
	}
	for _, e := range ents {
		name := e.Name()
		dir := filepath.Join(sysRoot, "class", "net", name)
		state := strings.TrimSpace(sysFile(filepath.Join(dir, "operstate")))
		radio := radioName(dir)
		var addrs []string
		if ifc, err := net.InterfaceByName(name); err == nil {
			if as, err := ifc.Addrs(); err == nil {
				for _, a := range as {
					if n, ok := a.(*net.IPNet); ok && n.IP.To4() != nil {
						addrs = append(addrs, a.String())
					}
				}
			}
		}
		fmt.Fprintf(&b, "%-16s %-8s %-6s %s\n", name, state, radio, strings.Join(addrs, " "))
	}
	return b.String()
}

// oomLines: the kernel's out-of-memory lines of the last 2 days in the
// journal (of this boot when the journal cannot go back by time), the last
// oomMax; the journal is read line by line, never held whole.
func oomLines(ctx context.Context) string {
	hits, err := journalMatches(ctx, "_TRANSPORT=kernel", "--since=-2d")
	if err != nil && ctx.Err() == nil {
		hits, err = journalMatches(ctx, "-k")
	}
	text := strings.Join(hits, "")
	if err != nil {
		return text + "(" + err.Error() + ")\n"
	}
	return orWhy(text, "none")
}

func journalMatches(ctx context.Context, args ...string) ([]string, error) {
	c := exec.CommandContext(ctx, "journalctl", append(args, "--no-pager", "-o", "short-iso")...)
	out, err := c.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := c.Start(); err != nil {
		return nil, err
	}
	var hits []string
	sc := bufio.NewScanner(out)
	sc.Buffer(make([]byte, 64<<10), 1<<20)
	for sc.Scan() {
		if oomRe.Match(sc.Bytes()) {
			if hits = append(hits, sc.Text()+"\n"); len(hits) > oomMax {
				hits = hits[1:]
			}
		}
	}
	serr := sc.Err()
	if serr != nil {
		_ = c.Process.Kill()
	}
	werr := c.Wait()
	if serr != nil {
		return hits, serr
	}
	return hits, werr
}

// bootJournal: this boot's journal, its last bootJournalLines lines and at
// most bootJournalMax bytes of them (the newest whole lines), read as it
// comes; journalctl's failure is its last line.
func bootJournal() (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), sysTime)
	defer cancel()
	c := exec.CommandContext(ctx, "journalctl", "-b", "-n", strconv.Itoa(bootJournalLines), "--no-pager", "-o", "short-iso")
	var errb strings.Builder
	c.Stderr = &errb
	out, err := c.StdoutPipe()
	if err != nil {
		return "", err
	}
	if err := c.Start(); err != nil {
		return "", err
	}
	var kept []byte
	buf := make([]byte, 64<<10)
	for {
		n, rerr := out.Read(buf)
		if kept = append(kept, buf[:n]...); len(kept) > 2*bootJournalMax {
			kept = append([]byte{}, lastLines(kept, bootJournalMax)...)
		}
		if rerr != nil {
			break
		}
	}
	werr := c.Wait()
	kept = lastLines(kept, bootJournalMax)
	if werr != nil {
		why := strings.TrimSpace(werr.Error() + " " + strings.TrimSpace(errb.String()))
		if len(why) > 512 {
			why = why[:512]
		}
		if len(kept) == 0 {
			return "", fmt.Errorf("journalctl: %s", why)
		}
		if kept[len(kept)-1] != '\n' {
			kept = append(kept, '\n')
		}
		kept = append(kept, "(journalctl: "+why+")\n"...)
	}
	return string(kept), nil
}

// lastLines: b's last max bytes or fewer, from a line's start.
func lastLines(b []byte, max int) []byte {
	if len(b) <= max {
		return b
	}
	if b[len(b)-max-1] == '\n' {
		return b[len(b)-max:]
	}
	t := b[len(b)-max:]
	return t[bytes.IndexByte(t, '\n')+1:]
}
