package main

// The daemon's side of downloads. They run in a child as the fetch uid
// (fetchWorker: one for the downloads close together, `mgu-updaterd fetch
// serve`), each into a folder of its own that root makes and hands to that
// uid. Root reads the result only through a descriptor opened without
// following links and checked to be a regular file of bounded size, and
// removes the folder's contents as the fetch uid, so nothing that uid plants
// there leads root anywhere.
//
// Its methods block; they are called without the daemon's lock.

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

const (
	cacheBytes     = 2 << 20
	cacheOne       = 256 << 10
	scratchReserve = 64 << 20
	scratchSmall   = 4 << 20
	scratchDfMs    = 5000
	fetchIdle      = 90 * time.Second
	iconParallel   = 4
)

/* ---- the lease ---- */

type lease struct {
	online bool
	dns    []string
}

// readLease: the uplink publishes its lease while it is up; without one
// there is no internet. With `lease` empty the system's resolver is used.
func readLease(conf map[string]string) lease {
	if conf["lease"] == "" {
		return lease{online: true, dns: []string{}}
	}
	o, err := readJSONObj(conf["lease"])
	if err != nil {
		return lease{online: false, dns: []string{}}
	}
	d := strList(o["dns"])
	if d == nil {
		d = []string{}
	}
	return lease{online: true, dns: d}
}

/* ---- room in RAM ---- */

func memAvailable() int64 {
	b, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return 0
	}
	m := regexp.MustCompile(`(?m)^MemAvailable:\s+(\d+) kB`).FindSubmatch(b)
	if m == nil {
		return 0
	}
	n, _ := strconv.ParseInt(string(m[1]), 10, 64)
	return n * 1024
}

func freeBytes(dir string) int64 {
	var st syscall.Statfs_t
	if err := syscall.Statfs(dir, &st); err != nil {
		return 0
	}
	return int64(st.Bavail) * int64(st.Bsize)
}

// scratch: room in RAM (conf scratch_dir) for what the updater writes only
// to read it back and remove it: downloads, the checked package it hands
// the deploy tool, builds. As root the folder is a tmpfs of its own, of
// scratch_max_bytes, so nothing written there can fill /run. take(bytes)
// gives the scratch folder while bytes fit (at most scratch_max_bytes taken
// at once, a quarter of the memory available, and free on its file system,
// scratchReserve more when that is /run's), else state_dir.
//
// Work ahead of its install (aheadWork) only ever gets RAM, and leaves
// aheadSpare of it: without room it fails (errNoRoom, errAtTurn); onFree says
// when to try again. The packages it made wait here (keepSpare), and give way when the item being installed
// (turnWork) needs the room, so that never goes to disk for their sake.
type scratch struct {
	mu                   sync.Mutex
	freed                *sync.Cond // on mu: ahead work gave room back, or can
	ahead                int64      // of used, what ahead work holds
	spares               []*spareFile
	frees                int    // counts the rooms in RAM given back
	onFree               func() // called, without mu, after each
	confV                atomic.Pointer[map[string]string]
	used                 int64
	diskBytes, diskFiles int64
	cache                *batchCache
	own                  *bool
	read                 *struct {
		dir   string
		at    time.Time
		bytes int64
		used  int64
	}
	log func(string)
}

// conf: the settings. A conf map is never changed once handed out (a new
// setting is a new map, updater.setConf), so it is read without a lock.
func (s *scratch) conf() map[string]string { return *s.confV.Load() }

// workKind: what a download or build is for.
type workKind int

const (
	otherWork    workKind = iota
	turnWork              // the item being installed
	aheadWork             // a queued item, before its turn
	aheadPackage          // the finished package of one
)

// work: for whom something is fetched or built; it ends early, with
// errStopped, once stop is closed (nil: never).
type work struct {
	kind workKind
	stop <-chan struct{}
}

func (w work) stopped() bool {
	select {
	case <-w.stop:
		return true
	default:
		return false
	}
}

var (
	errStopped = errors.New("stopped")
	errNoRoom  = errors.New("no room in RAM")     // for ahead work, until some is given back
	errAtTurn  = errors.New("needs too much RAM") // for ahead work
)

// aheadSpare: the RAM ahead work leaves to source reads, icons and the packages it makes.
const aheadSpare = 16 << 20

// spareFile: a package made ahead: its folder, and its room's release.
type spareFile struct {
	dir     string
	release func()
	gone    bool
}

type room struct {
	dir     string
	ram     bool
	release func()
	shrink  func(bytes int64) // ahead work's: at most bytes stay taken
}

// handoff: to, for what was written in r, which holds what is there now.
// Once the writer has finished, statfs accounts for the source on disk.
// RAM stays charged against the scratch limit until the source is removed;
// ahead work gives the package the rest of its room. When that is too
// little, what was done would only be done again: it is left for its turn.
func (r room) handoff(holds func() int64, to func(int64) (string, error)) func(int64) (string, error) {
	if to == nil || r.release == nil || r.ram && r.shrink == nil {
		return to
	}
	if r.ram {
		return func(size int64) (string, error) {
			r.shrink(holds())
			f, err := to(size)
			if errors.Is(err, errNoRoom) {
				err = errAtTurn
			}
			return f, err
		}
	}
	return func(size int64) (string, error) {
		r.release()
		return to(size)
	}
}

func (s *scratch) dir() string { return confOr(s.conf(), "scratch_dir", "/run/mgu-updater/scratch") }

func (s *scratch) max() int64 {
	if n, err := strconv.ParseInt(s.conf()["scratch_max_bytes"], 10, 64); err == nil && n > 0 {
		return n
	}
	return 128 << 20
}

func (s *scratch) mounted() bool {
	for _, l := range fileLines(confOr(s.conf(), "mounts", "/proc/mounts")) {
		f := strings.Split(l, " ")
		if len(f) > 2 && f[1] == s.dir() && f[2] == "tmpfs" {
			return true
		}
	}
	return false
}

func (s *scratch) ready() (bool, error) {
	if err := mkdirp(s.dir(), 0o755); err != nil {
		return false, err
	}
	if s.own == nil {
		if os.Getuid() == 0 && !s.mounted() {
			out, err := exec.Command("mount", "-t", "tmpfs", "-o", fmt.Sprintf("size=%d,mode=0755", s.max()), "mgu-scratch", s.dir()).CombinedOutput()
			if err != nil {
				why := strings.TrimSpace(firstLine(string(out)))
				if why == "" {
					why = err.Error()
				}
				s.log(fmt.Sprintf("%s: not a tmpfs of its own (%s); RAM is used while /run has room", s.dir(), why))
			}
		}
		m := s.mounted()
		s.own = &m
	}
	return *s.own, nil
}

func (s *scratch) free(dir string) int64 {
	now := time.Now()
	r := s.read
	if r == nil || r.dir != dir || now.Sub(r.at) >= scratchDfMs*time.Millisecond || now.Before(r.at) {
		s.read = &struct {
			dir   string
			at    time.Time
			bytes int64
			used  int64
		}{dir, now, freeBytes(dir), s.used}
		return s.read.bytes
	}
	d := s.used - r.used
	if d < 0 {
		d = 0
	}
	return r.bytes - d
}

func (s *scratch) fits(bytes int64) bool {
	total := s.used + bytes
	if bytes <= 0 || total < bytes || total > s.max() {
		return false
	}
	own, err := s.ready()
	if err != nil {
		return false
	}
	if bytes <= scratchSmall {
		return true
	}
	dir := filepath.Dir(s.dir())
	reserve := int64(scratchReserve)
	if own {
		dir, reserve = s.dir(), 0
	}
	return total <= memAvailable()/4 && bytes <= s.free(dir)-reserve
}

// Keep the deploy tool's minimum free space available to non-root services.
const diskReserve = 512 << 20
const inodeReserve = 2048

// spare: the free bytes and inodes a write leaves.
type spare struct{ bytes, files int64 }

// installSpare is any install's; repairSpare that of an app put back, which the unit had room for (the deploy tool's REPAIR_RESERVE).
var installSpare = spare{diskReserve, inodeReserve}
var repairSpare = spare{16 << 20, 128}

// Count what non-root services can use separately from the filesystem's reserve.
func capacity(dir string, appUIDs any) O {
	out := volumeCapacity(dir, diskReserve, inodeReserve)
	out["system"] = volumeCapacity("/", 5*mib, 64)
	if uids := uidsOf(appUIDs); uids != nil {
		out["uids"] = uids
	}
	return out
}

func volumeCapacity(dir string, bytes, files uint64) O {
	out := O{}
	var st syscall.Statfs_t
	if syscall.Statfs(dir, &st) == nil {
		block := uint64(st.Bsize)
		free := st.Bavail * block
		out["available"] = free
		out["used"] = (st.Blocks - st.Bfree) * block
		out["reserved"] = (st.Bfree - st.Bavail) * block
		out["lowSpace"] = free < 2*bytes
		if st.Files > 0 {
			out["filesFree"] = st.Ffree
			out["lowFiles"] = st.Ffree < 2*files
		}
	}
	return out
}

func checkSpace(dir string, bytes, files int64) error {
	return checkSpaceLeaving(dir, bytes, files, installSpare)
}

func checkSpaceLeaving(dir string, bytes, files int64, keep spare) error {
	var st syscall.Statfs_t
	if err := syscall.Statfs(dir, &st); err != nil {
		return fmt.Errorf("cannot measure storage: %w", err)
	}
	free := int64(st.Bavail) * int64(st.Bsize)
	if bytes < 0 || bytes > free-keep.bytes || files < 0 || (st.Files > 0 && files > int64(st.Ffree)-keep.files) {
		return fmt.Errorf("%s: %d MiB and %d inodes available, need %d bytes and %d inodes plus %d MiB and %d spare", dir, free>>20, st.Ffree, bytes, files, keep.bytes>>20, keep.files)
	}
	return nil
}

// Only Git blobs can be discarded here. Kept packages may be needed for repair.
func (s *scratch) diskRoom(dir string, bytes, files int64) error {
	return s.diskRoomLeaving(dir, bytes, files, installSpare)
}

func (s *scratch) diskRoomLeaving(dir string, bytes, files int64, keep spare) error {
	if err := mkdirp(dir, 0o755); err != nil {
		return err
	}
	err := checkSpaceLeaving(dir, bytes, files, keep)
	if err != nil && s.cache != nil {
		s.cache.trim()
		return checkSpaceLeaving(dir, bytes, files, keep)
	}
	return err
}

// Parallel downloads share a disk budget. Builds can outgrow their RAM estimate on disk.
// For turnWork it may wait for ahead work, which takes the daemon's lock: call it without.
func (s *scratch) take(kind workKind, ramBytes, diskBytes, files int64) (room, error) {
	return s.takeLeaving(kind, ramBytes, diskBytes, files, installSpare)
}

func (s *scratch) takeLeaving(kind workKind, ramBytes, diskBytes, files int64, keep spare) (room, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var once sync.Once
	if kind == turnWork {
		s.clearAhead(ramBytes)
	}
	early := kind == aheadWork || kind == aheadPackage
	if early {
		spare := int64(aheadSpare)
		if kind == aheadPackage {
			spare = 0
		}
		if ramBytes <= 0 || ramBytes+spare > s.max() {
			return room{}, errAtTurn
		}
		if !s.fits(ramBytes + spare) {
			return room{}, errNoRoom
		}
	}
	if s.fits(ramBytes) {
		held := ramBytes
		s.used += held
		if early {
			s.ahead += held
		}
		r := room{dir: s.dir(), ram: true, release: func() {
			once.Do(func() {
				s.mu.Lock()
				s.used -= held
				if early {
					s.ahead -= held
					s.freed.Broadcast()
				}
				s.frees++
				s.mu.Unlock()
				if s.onFree != nil {
					s.onFree()
				}
			})
		}}
		if early {
			r.shrink = func(bytes int64) {
				s.mu.Lock()
				defer s.mu.Unlock()
				if less := held - bytes; less > 0 {
					held -= less
					s.used -= less
					s.ahead -= less
				}
			}
		}
		return r, nil
	}
	if diskBytes < 0 || files < 0 {
		return room{}, errors.New("invalid storage request")
	}
	dir := s.conf()["state_dir"]
	if err := s.diskRoomLeaving(dir, s.diskBytes+diskBytes, s.diskFiles+files, keep); err != nil {
		return room{}, err
	}
	s.diskBytes += diskBytes
	s.diskFiles += files
	return room{dir: dir, release: func() {
		once.Do(func() {
			s.mu.Lock()
			s.diskBytes -= diskBytes
			s.diskFiles -= files
			s.mu.Unlock()
		})
	}}, nil
}

// clearAhead: what ahead work holds given up for bytes, when they fit
// without it: the packages made ahead, the last one first, then what is
// under way once it has ended. With mu.
func (s *scratch) clearAhead(bytes int64) {
	for s.ahead > 0 && !s.fits(bytes) {
		rest := s.used - s.ahead + bytes
		if bytes <= 0 || rest > s.max() || rest > (memAvailable()+s.ahead)/4 {
			return
		}
		if n := len(s.spares); n > 0 {
			f := s.spares[n-1]
			s.spares = s.spares[:n-1]
			f.gone = true
			os.RemoveAll(f.dir)
			s.read = nil // measured again
			s.mu.Unlock()
			f.release()
			s.mu.Lock()
			continue
		}
		s.freed.Wait()
		s.read = nil
	}
}

// hasRoom: bytes fit in RAM as things are.
func (s *scratch) hasRoom(bytes int64) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.fits(bytes)
}

func (s *scratch) freeCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.frees
}

// gaveWay: package f is no longer there.
func (s *scratch) gaveWay(f *spareFile) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return f != nil && f.gone
}

// keepSpare: a package made ahead waits for its install, or gives way.
func (s *scratch) keepSpare(dir string, release func()) *spareFile {
	f := &spareFile{dir: dir, release: release}
	s.mu.Lock()
	s.spares = append(s.spares, f)
	s.freed.Broadcast()
	s.mu.Unlock()
	return f
}

// claim: f is its install's from here on; false when it gave way.
func (s *scratch) claim(f *spareFile) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i, x := range s.spares {
		if x == f {
			s.spares = append(s.spares[:i:i], s.spares[i+1:]...)
		}
	}
	return f == nil || !f.gone
}

/* ---- the fetch child ---- */

type fetchJobRun struct {
	onEvent func(O)
	onEnd   func(ev O, err error)
}

// fetchWorker: the fetch child the downloads of a burst share, as one uid:
// started for the first, ended fetchIdle after the last.
type fetchWorker struct {
	// wmu orders the lines written to the child and its stdin's close (taken before mu)
	wmu     sync.Mutex
	mu      sync.Mutex
	uid     int
	jobs    map[int]*fetchJobRun
	n       int
	ended   bool
	idle    *time.Timer
	onOther func(O)
	cmd     *exec.Cmd
	stdin   io.WriteCloser
}

func newFetchWorker(uid, gid int, asRoot bool, onOther func(O)) (*fetchWorker, error) {
	self, err := selfBinary()
	if err != nil {
		return nil, err
	}
	w := &fetchWorker{uid: uid, jobs: map[int]*fetchJobRun{}, onOther: onOther}
	cmd := exec.Command(self, "fetch", "serve")
	cmd.Dir = "/"
	cmd.Env = []string{}
	cmd.Stderr = os.Stderr
	if asRoot {
		cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: uint32(uid), Gid: uint32(gid), Groups: []uint32{}}}
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	w.stdin, err = cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	w.cmd = cmd
	go func() {
		sc := bufio.NewScanner(stdout)
		sc.Buffer(make([]byte, 64<<10), 16<<20)
		for sc.Scan() {
			v, err := parseJSON(sc.Bytes())
			ev := obj(v)
			if err != nil || ev == nil {
				continue
			}
			idf, _ := num(ev, "id")
			id := int(idf)
			w.mu.Lock()
			job := w.jobs[id]
			_, hasID := ev["id"]
			if !hasID {
				job = nil
			}
			w.mu.Unlock()
			_, hasFile := ev["file"]
			// one event the daemon cannot take ends no other download
			_ = safeCall("download event", func() error {
				switch {
				case job == nil:
					w.onOther(ev)
				case !truthy(ev["retry"]) && (truthy(ev["error"]) || truthy(ev["removed"]) || ((truthy(ev["done"]) || truthy(ev["notModified"])) && !hasFile)):
					w.drop(id)
					job.onEnd(ev, nil)
				default:
					job.onEvent(ev)
				}
				return nil
			})
		}
		werr := cmd.Wait()
		w.mu.Lock()
		w.ended = true
		if w.idle != nil {
			w.idle.Stop()
		}
		left := w.jobs
		w.jobs = map[int]*fetchJobRun{}
		w.mu.Unlock()
		var e error
		if werr != nil {
			if _, exit := werr.(*exec.ExitError); !exit {
				e = werr
			}
		}
		for _, j := range left {
			j.onEnd(nil, e)
		}
	}()
	return w, nil
}

// run: msg to the child as one line, its events to onEvent, its end to
// onEnd; ok false when the child has ended (the caller takes another).
func (w *fetchWorker) run(msg O, onEvent func(O), onEnd func(O, error)) (id int, ok bool) {
	w.wmu.Lock()
	defer w.wmu.Unlock()
	w.mu.Lock()
	if w.ended {
		w.mu.Unlock()
		return 0, false
	}
	w.n++
	id = w.n
	if w.idle != nil {
		w.idle.Stop()
	}
	w.jobs[id] = &fetchJobRun{onEvent: onEvent, onEnd: onEnd}
	w.mu.Unlock()
	line := toJSON(merged(O{"id": id}, msg)) + "\n"
	if _, err := io.WriteString(w.stdin, line); err != nil {
		w.mu.Lock()
		j := w.jobs[id]
		delete(w.jobs, id)
		w.mu.Unlock()
		if j != nil {
			go j.onEnd(nil, err)
		}
	}
	return id, true
}

// runOn: msg run on w, or, when w ended just now (idle), on the next child,
// a few times at most; the child it runs on and its id there.
func runOn(w *fetchWorker, next func() (*fetchWorker, error), msg O, onEvent func(O), onEnd func(O, error)) (*fetchWorker, int, error) {
	for tries := 0; ; tries++ {
		if id, ok := w.run(msg, onEvent, onEnd); ok {
			return w, id, nil
		}
		if tries == 3 {
			return nil, 0, errors.New("the download child ends as it starts")
		}
		var err error
		if w, err = next(); err != nil {
			return nil, 0, err
		}
	}
}

// stopJob: job id told to end; its end comes as any other.
func (w *fetchWorker) stopJob(id int) {
	w.wmu.Lock()
	defer w.wmu.Unlock()
	w.mu.Lock()
	ended := w.ended
	w.mu.Unlock()
	if !ended {
		_, _ = io.WriteString(w.stdin, toJSON(O{"id": id, "stop": true})+"\n") // a child that is gone has ended the job
	}
}

// drop: stops waiting for job id (its events are no longer read).
func (w *fetchWorker) drop(id int) {
	w.mu.Lock()
	defer w.mu.Unlock()
	delete(w.jobs, id)
	if len(w.jobs) == 0 && !w.ended {
		if w.idle != nil {
			w.idle.Stop()
		}
		w.idle = time.AfterFunc(fetchIdle, w.idleEnd)
	}
}

// idleEnd: the child ended once fetchIdle passed with no job, unless one came meanwhile.
func (w *fetchWorker) idleEnd() {
	w.wmu.Lock()
	defer w.wmu.Unlock()
	w.mu.Lock()
	busy := len(w.jobs) > 0
	w.mu.Unlock()
	if !busy {
		w.endLocked()
	}
}

func (w *fetchWorker) end() {
	w.wmu.Lock()
	defer w.wmu.Unlock()
	w.endLocked()
}

// endLocked: no more jobs; stdin closed, so the child ends once its jobs have. With wmu.
func (w *fetchWorker) endLocked() {
	w.mu.Lock()
	if w.idle != nil {
		w.idle.Stop()
	}
	already := w.ended
	w.ended = true
	w.mu.Unlock()
	if !already {
		_ = w.stdin.Close() // the child sees the end of its jobs either way
	}
}

// kill: stops the child and every job in it.
func (w *fetchWorker) kill() {
	w.mu.Lock()
	w.ended = true
	w.mu.Unlock()
	if w.cmd.Process != nil {
		w.cmd.Process.Kill()
	}
}

func (w *fetchWorker) isEnded() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.ended
}

/* ---- downloads ---- */

// fetchErr: a download's failure, with what the server answered.
type fetchErr struct {
	msg         string
	status      int
	rateLimited bool
	tooBig      bool
	auth        bool
	missing     bool
	permanent   bool
	files       bool
	code        string
}

func (e *fetchErr) Error() string { return e.msg }

func errStatus(err error) int {
	var fe *fetchErr
	if errors.As(err, &fe) {
		return fe.status
	}
	return 0
}

func asFetchErr(err error) *fetchErr {
	if err == nil {
		return &fetchErr{}
	}
	var fe *fetchErr
	if errors.As(err, &fe) {
		return fe
	}
	return &fetchErr{msg: err.Error()}
}

// got: a download's bytes in memory, or (to) in a file of root's.
type got struct {
	data     []byte
	file     string
	size     int64
	sha      string
	headers  O
	resumed  bool
	notMod   bool
	inMemory bool
	files    []*got // a set's files, in its order
}

func (g *got) sha256() string {
	if g.sha == "" && g.inMemory {
		s := sha256.Sum256(g.data)
		g.sha = hex.EncodeToString(s[:])
	}
	return g.sha
}

func (g *got) length() int64 {
	if g.inMemory {
		return int64(len(g.data))
	}
	return g.size
}

// req: one download (method GET, or POST with body).
type req struct {
	url        string
	headers    map[string]string
	name       string
	maxBytes   int64
	onProgress func(bytes int64, total any)
	keep       []string
	immutable  bool
	fresh      bool
	gunzip     bool
	method     string
	body       *string
	connectMs  int
	idleMs     int
	quiet      bool
	to         func(size int64) (string, error)
	files      []setFile
	work       work
	parallel   int
	onFile     func(i int, bytes int64, total any)
}

type setFile struct {
	url      string
	name     string
	maxBytes int64
	dest     string
}

type etagEntry struct {
	url  string
	etag string
	body []byte
	hdr  O
}

type fetcher struct {
	stub       func(r req) (*got, error) // the unit tests' stand-in network; nil in the daemon
	confV      atomic.Pointer[map[string]string]
	scratch    *scratch
	ca         string
	mu         sync.Mutex
	etags      []*etagEntry // oldest first
	etagBytes  int
	datesSeen  map[string]bool
	proxyError any
	onProxy    func()
	w          *fetchWorker
	active     int
	notBefore  time.Time
	log        func(string)
}

// conf: the settings, read as scratch.conf.
func (f *fetcher) conf() map[string]string { return *f.confV.Load() }

func newScratch(conf map[string]string, log func(string)) *scratch {
	s := &scratch{log: log}
	s.freed = sync.NewCond(&s.mu)
	s.confV.Store(&conf)
	return s
}

func newFetcher(conf map[string]string, sc *scratch, log func(string)) *fetcher {
	f := &fetcher{scratch: sc, datesSeen: map[string]bool{}, onProxy: func() {}, log: log}
	f.confV.Store(&conf)
	if conf["ca_file"] != "" {
		if b, err := os.ReadFile(conf["ca_file"]); err == nil {
			f.ca = string(b)
		}
	}
	return f
}

// noteProxy: the result of a request through proxy, while proxy is the one set.
func (f *fetcher) noteProxy(proxy string, e any) {
	f.mu.Lock()
	if proxy != f.conf()["proxy"] {
		f.mu.Unlock()
		return
	}
	changed := e != f.proxyError
	f.proxyError = e
	f.mu.Unlock()
	if changed {
		f.onProxy()
	}
}

func (f *fetcher) proxyErr() any {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.proxyError
}

func (f *fetcher) datesIgnored(host, code string) {
	f.mu.Lock()
	seen := f.datesSeen[host]
	f.datesSeen[host] = true
	f.mu.Unlock()
	if !seen {
		f.log(fmt.Sprintf("fetch: %s: %s ignored; chain, signatures and host name verified (the clock may be off)", host, code))
	}
}

func (f *fetcher) uid() int { n, _ := strconv.Atoi(f.conf()["fetch_uid"]); return n }
func (f *fetcher) gid() int { n, _ := strconv.Atoi(f.conf()["fetch_gid"]); return n }

func (f *fetcher) workerFor() (*fetchWorker, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	asRoot := os.Getuid() == 0
	uid := -1
	if asRoot {
		uid = f.uid()
	}
	if f.w == nil || f.w.isEnded() || f.w.uid != uid {
		if f.w != nil && !f.w.isEnded() {
			f.w.end()
		}
		w, err := newFetchWorker(uid, f.gid(), asRoot, func(ev O) {
			if h, ok := ev["certDates"].(string); ok {
				f.datesIgnored(h, str(ev, "error"))
			}
		})
		if err != nil {
			return nil, err
		}
		f.w = w
	}
	return f.w, nil
}

// retire: a download folder removed as the fetch uid.
func (f *fetcher) retire(dir string, done func()) {
	removed := func() {
		syscall.Rmdir(dir)
		if done != nil {
			done()
		}
	}
	rm := func() {
		c := exec.Command("rm", "-rf", dir)
		if os.Getuid() == 0 {
			c.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: uint32(f.uid()), Gid: uint32(f.gid()), Groups: []uint32{}}}
		}
		_ = c.Run() // what is left goes with the next start's clean-up
		removed()
	}
	f.mu.Lock()
	w := f.w
	f.mu.Unlock()
	uid := -1
	if os.Getuid() == 0 {
		uid = f.uid()
	}
	if w != nil && !w.isEnded() && w.uid == uid {
		if _, ok := w.run(O{"remove": dir}, func(O) {}, func(ev O, _ error) {
			if ev != nil {
				removed()
			} else {
				rm()
			}
		}); ok {
			return
		}
	}
	go rm()
}

// stop: ends the fetch child, with whatever still runs in it.
func (f *fetcher) stop() {
	f.mu.Lock()
	w := f.w
	f.mu.Unlock()
	if w != nil && !w.isEnded() {
		w.kill()
	}
}

// leftovers: the download folders in state_dir and the scratch folder.
func (f *fetcher) leftovers() []string {
	_ = mkdirp(f.conf()["state_dir"], 0o755) // nothing left there to clean when it cannot be made
	var dirs []string
	for _, d := range []string{f.conf()["state_dir"], f.scratch.dir()} {
		for _, n := range listDir(d) {
			if strings.HasPrefix(n, "dl-") {
				dirs = append(dirs, filepath.Join(d, n))
			}
		}
	}
	return dirs
}

// collect: the downloaded file's bytes: a regular file of at most maxBytes.
func collect(file string, maxBytes int64) ([]byte, error) {
	if maxBytes <= 0 {
		maxBytes = 1 << 62
	}
	b, err := readSmall(file, maxBytes)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) || strings.Contains(err.Error(), "not a small file") {
			return nil, errors.New("download is not a file of the expected size")
		}
		return nil, err
	}
	return b, nil
}

func (f *fetcher) get(r req) (*got, error) { return f.request(r) }

// cached: get() for an answer that carries an ETag: asked for again with
// If-None-Match, a 304 gives the body kept from before. Bodies of at most
// cacheOne are kept, cacheBytes in all, the least recently used going first.
func (f *fetcher) cached(r req) (*got, error) {
	f.mu.Lock()
	var have *etagEntry
	for _, e := range f.etags {
		if e.url == r.url {
			have = e
		}
	}
	f.mu.Unlock()
	h := map[string]string{}
	for k, v := range r.headers {
		h[k] = v
	}
	if have != nil {
		h["If-None-Match"] = have.etag
	}
	r.headers = h
	r.keep = []string{"etag"}
	b, err := f.request(r)
	if err != nil {
		return nil, err
	}
	if b.notMod && have == nil {
		return nil, fmt.Errorf("%s: 304 with nothing kept", r.name)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	var keep *etagEntry
	if b.notMod {
		keep = have
	} else if et := str(b.headers, "etag"); et != "" && len(b.data) <= cacheOne {
		keep = &etagEntry{url: r.url, etag: et, body: b.data, hdr: b.headers}
	}
	for i, e := range f.etags {
		if e.url == r.url {
			f.etagBytes -= len(e.body)
			f.etags = append(f.etags[:i:i], f.etags[i+1:]...)
			break
		}
	}
	if keep != nil {
		f.etags = append(f.etags, keep)
		f.etagBytes += len(keep.body)
		for f.etagBytes > cacheBytes && len(f.etags) > 0 {
			f.etagBytes -= len(f.etags[0].body)
			f.etags = f.etags[1:]
		}
	}
	if b.notMod {
		return &got{data: have.body, inMemory: true, headers: have.hdr}, nil
	}
	return b, nil
}

// request: downloads wait for notBefore (a new fetch uid the uplink has not read yet).
func (f *fetcher) request(r req) (*got, error) {
	if f.stub != nil {
		return f.stub(r)
	}
	f.mu.Lock()
	f.active++
	wait := time.Until(f.notBefore)
	f.mu.Unlock()
	defer func() {
		f.mu.Lock()
		f.active--
		f.mu.Unlock()
	}()
	if wait > 0 {
		time.Sleep(wait)
	}
	return f.requestNow(r)
}

func (f *fetcher) isActive() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.active > 0
}

func (f *fetcher) requestNow(r req) (*got, error) {
	if os.Getuid() == 0 && !(f.uid() > 0) {
		return nil, errors.New("no fetch uid (the log says why)")
	}
	l := readLease(f.conf())
	if !l.online {
		return nil, errors.New("no internet (the uplink is down)")
	}
	if r.maxBytes <= 0 {
		r.maxBytes = 200 << 20
	}
	most := r.maxBytes
	if r.files != nil {
		most = 0
		for _, x := range r.files {
			if x.maxBytes <= 0 || most+x.maxBytes < most {
				return nil, errors.New("invalid download size")
			}
			most += x.maxBytes
		}
	}
	filesNeeded := int64(len(r.files)) + 2
	if r.work.stopped() {
		return nil, errStopped
	}
	ram := most
	if r.work.kind == aheadWork && r.to != nil {
		ram += most // the package it becomes: no download that could not be kept
	}
	rm, err := f.scratch.take(r.work.kind, ram, most+4096*filesNeeded, filesNeeded)
	if err != nil {
		return nil, err
	}
	dir := filepath.Join(rm.dir, "dl-"+randHex(6))
	if err := os.Mkdir(dir, 0o700); err != nil {
		rm.release()
		return nil, err
	}
	if os.Getuid() == 0 {
		if err := os.Chown(dir, f.uid(), f.gid()); err != nil {
			_ = os.Remove(dir)
			rm.release()
			return nil, err
		}
	}
	name := r.name
	if name == "" {
		name = "download"
	}
	dest := filepath.Join(dir, name)
	var files []setFile
	if r.files != nil {
		for i, x := range r.files {
			x.dest = filepath.Join(dir, strconv.Itoa(i))
			files = append(files, x)
		}
	}
	gotFiles := make([]*got, len(files))
	defer f.retire(dir, rm.release)
	w, err := f.workerFor()
	if err != nil {
		return nil, err
	}
	type end struct {
		ev  O
		err error
	}
	ended := make(chan end, 1)
	var once sync.Once
	finish := func(ev O, err error) { once.Do(func() { ended <- end{ev, err} }) }
	// the child and job id the request runs as, once known (mu)
	var runW *fetchWorker
	var runID int
	var setFail error
	var mu sync.Mutex
	onEvent := func(ev O) {
		fi, hasFile := num(ev, "file")
		switch {
		case files != nil && hasFile && truthy(ev["done"]):
			i := int(fi)
			if i < 0 || i >= len(files) {
				return
			}
			b, err := collect(files[i].dest, files[i].maxBytes)
			if err != nil {
				mu.Lock()
				setFail = err
				rw, rid := runW, runID
				mu.Unlock()
				if rw != nil {
					rw.drop(rid)
					rw.kill()
				}
				finish(O{"error": err.Error()}, nil)
				return
			}
			gotFiles[i] = &got{data: b, inMemory: true, headers: orEmpty(obj(ev["headers"])), resumed: truthy(ev["resumed"])}
			if r.onFile != nil {
				n, _ := num(ev, "bytes")
				r.onFile(i, int64(n), n)
			}
		case ev["progress"] != nil && (r.onProgress != nil || r.onFile != nil):
			p, _ := num(ev, "progress")
			if files != nil {
				if r.onFile != nil {
					r.onFile(int(fi), int64(p), orNull(ev["total"]))
				}
			} else if r.onProgress != nil {
				var total any = orNull(ev["total"])
				if total == nil && r.maxBytes > 0 {
					total = float64(r.maxBytes)
				}
				r.onProgress(int64(p), total)
			}
		case truthy(ev["retry"]):
			what := name
			if files != nil && hasFile && int(fi) < len(files) {
				what = files[int(fi)].name
			}
			after, _ := num(ev, "after")
			from, _ := num(ev, "from")
			fromText := ""
			if from > 0 {
				fromText = fmt.Sprintf(" from byte %d", int64(from))
			}
			f.log(fmt.Sprintf("fetch: %s: %s; trying again in %s s%s", what, jsStr(ev["error"]), jsNum(after/1000), fromText))
		}
	}
	conf := f.conf()
	proxy := conf["proxy"] // what this request goes through, whatever is set meanwhile
	job := O{"url": r.url, "headers": r.headers, "dest": dest, "maxBytes": nilIfZero(r.maxBytes), "dns": l.dns,
		"lease": nilIfEmpty(conf["lease"]), "ca": nilIfEmpty(f.ca), "method": orStr(r.method, "GET"), "body": r.body,
		"keep": orStrings(r.keep), "proxy": nilIfEmpty(proxy), "connectMs": nilIfZero(int64(r.connectMs)),
		"idleMs": nilIfZero(int64(r.idleMs)), "immutable": r.immutable, "fresh": r.fresh, "gunzip": r.gunzip}
	if files != nil {
		fl := make([]any, len(files))
		for i, x := range files {
			fl[i] = O{"url": x.url, "dest": x.dest, "maxBytes": nilIfZero(x.maxBytes)}
		}
		job["files"] = fl
		if r.parallel > 0 {
			job["parallel"] = r.parallel
		}
	}
	for k, v := range job {
		if v == nil {
			delete(job, k)
		}
	}
	w, id, err := runOn(w, f.workerFor, O{"job": job}, onEvent, func(ev O, err error) { finish(ev, err) })
	if err != nil {
		return nil, err
	}
	mu.Lock()
	runW, runID = w, id
	failed := setFail != nil
	mu.Unlock()
	if failed {
		w.drop(id)
		w.kill()
	}
	var e end
	select {
	case e = <-ended:
	case <-r.work.stop:
		w.stopJob(id)
		<-ended
		return nil, errStopped
	}
	if e.ev != nil && proxy != "" && !r.quiet {
		if er, ok := e.ev["error"].(string); ok && strings.HasPrefix(er, "proxy ") {
			f.noteProxy(proxy, er)
		} else if !truthy(e.ev["error"]) {
			f.noteProxy(proxy, nil)
		}
	}
	if e.err != nil {
		return nil, e.err
	}
	res := e.ev
	mu.Lock()
	sf := setFail
	mu.Unlock()
	switch {
	case sf != nil:
		return nil, sf
	case res != nil && truthy(res["notModified"]):
		return &got{inMemory: true, data: []byte{}, notMod: true, headers: orEmpty(obj(res["headers"]))}, nil
	case res != nil && truthy(res["done"]) && files != nil:
		return &got{inMemory: true, files: gotFiles}, nil
	case res != nil && truthy(res["done"]) && r.to != nil:
		info, err := copyFileHashed(dest, rm.handoff(func() int64 { return most }, r.to), r.maxBytes, false, "")
		if err != nil {
			return nil, err
		}
		info.headers, info.resumed = orEmpty(obj(res["headers"])), truthy(res["resumed"])
		return info, nil
	case res != nil && truthy(res["done"]):
		b, err := collect(dest, r.maxBytes)
		if err != nil {
			return nil, err
		}
		return &got{data: b, inMemory: true, headers: orEmpty(obj(res["headers"])), resumed: truthy(res["resumed"])}, nil
	}
	msg := "download failed"
	fe := &fetchErr{msg: msg}
	if res != nil {
		if s, ok := res["error"].(string); ok && s != "" {
			fe.msg = s
		}
		if st, ok := num(res, "status"); ok {
			fe.status = int(st)
		}
		fe.rateLimited = truthy(res["rateLimited"])
		fe.tooBig = truthy(res["tooBig"])
	}
	return nil, fe
}

func orEmpty(o O) O {
	if o == nil {
		return O{}
	}
	return o
}

func orNull(v any) any {
	if truthy(v) {
		return v
	}
	return nil
}

func nilIfZero(n int64) any {
	if n == 0 {
		return nil
	}
	return n
}

func nilIfEmpty(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func orStr(s, def string) string {
	if s == "" {
		return def
	}
	return s
}

func orStrings(l []string) []string {
	if l == nil {
		return []string{}
	}
	return l
}

// jsNum: a number as JavaScript prints it.
func jsNum(f float64) string {
	if f == float64(int64(f)) {
		return strconv.FormatInt(int64(f), 10)
	}
	return strconv.FormatFloat(f, 'f', -1, 64)
}

// copyFileHashed: regular file src (opened without following a link)
// copied to the file to(size) names (0600), hashing it.
func copyFileHashed(src string, to func(int64) (string, error), maxBytes int64, nonEmpty bool, sizeErr string) (*got, error) {
	if sizeErr == "" {
		sizeErr = "download is not a file of the expected size"
	}
	in, err := os.OpenFile(src, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer closeRead(in)
	st, err := in.Stat()
	if err != nil {
		return nil, err
	}
	if !st.Mode().IsRegular() || (maxBytes > 0 && st.Size() > maxBytes) || (nonEmpty && st.Size() == 0) {
		return nil, errors.New(sizeErr)
	}
	dst, err := to(st.Size())
	if err != nil {
		return nil, err
	}
	if err := mkdirPrivate(filepath.Dir(dst)); err != nil {
		return nil, err
	}
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return nil, err
	}
	h := sha256.New()
	var total int64
	buf := make([]byte, 256<<10)
	fail := func(e error) (*got, error) {
		closeRead(out) // removed below
		os.Remove(dst)
		return nil, e
	}
	for {
		n, rerr := in.Read(buf)
		if n > 0 {
			total += int64(n)
			if total > st.Size() {
				return fail(errors.New(sizeErr))
			}
			h.Write(buf[:n])
			if _, err := out.Write(buf[:n]); err != nil {
				return fail(err)
			}
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			return fail(rerr)
		}
	}
	if nonEmpty && total == 0 {
		return fail(errors.New(sizeErr))
	}
	if err := out.Close(); err != nil {
		return fail(err)
	}
	return &got{file: dst, size: total, sha: hex.EncodeToString(h.Sum(nil))}, nil
}
