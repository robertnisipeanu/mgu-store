package main

// A repo's own app build on the unit (mgu-repo.json `"build": {"node" or
// "python": "<script>", "args": [...]}`; README.md, "Building on the unit").
//
// The repo's files are written to a folder of their own (in base, else
// state_dir) and handed to the build uid (no account, not in the uplink's
// lists, so no network); the script runs there as that uid, under conf
// `node` or `python` (the mgu-python tool), cwd = the repo copy, with
//
//	MGU_SDK_DONOR  the SDK donor bundle the deploy tool names (read-only)
//	MGU_OUT        an empty folder, where it leaves <id>@<version>.tgz,
//	               unless the build names its `output` in the repo
//
// HOME and TMPDIR point into its folder too, and Node's and Python's
// folders are on PATH. Python's TLS takes no account of certificate dates
// (py/sitecustomize.py). A build with `sdk` finds the oap-sdk module the
// deploy tool generates from the donor in that folder of the repo copy. A
// build with `network` gets the internet through an HTTP proxy the fetch
// uid runs for it alone (`mgu-updaterd proxy`; http_proxy and https_proxy),
// and fails without the uplink. It is stopped past build_timeout_s, or once
// its folder holds more than build_max_bytes (maxBytes when given: a build
// stopped for that, or failing with its file system full, fails with
// overRoom, for the caller to run it again with more room).
// Every process of the build uid is killed before a build starts and after
// it ends. Builds side by side each have a uid of their own (buildRoles), so
// one that is stopped touches no other. They run at the lowest priority
// (buildNice), after the HMI and the running install. Root reads the result
// only as a regular file inside MGU_OUT, bounded, and removes the folder
// (removeBuild).
// At most buildLogLines lines and buildLogBytes of a build's output and its
// proxy's requests go to the log.

import (
	"bufio"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	buildLogLines = 2000
	buildLogBytes = 256 << 10
	// also the lowest I/O priority of the kernel's default class, which follows it
	buildNice = 19
	prioPgrp  = 1
)

func asUid(cmd *exec.Cmd, uid, gid int) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: uint32(uid), Gid: uint32(gid), Groups: []uint32{}}}
}

// anyRunning: a process whose real uid is uid still runs (not a zombie).
func anyRunning(uid int) bool {
	ents, err := os.ReadDir("/proc")
	if err != nil {
		return true
	}
	realRe := regexp.MustCompile(`(?m)^Uid:\s+(\d+)`)
	stateRe := regexp.MustCompile(`(?m)^State:\s+[ZX]`)
	for _, e := range ents {
		if !digitsRe.MatchString(e.Name()) {
			continue
		}
		b, err := os.ReadFile("/proc/" + e.Name() + "/status")
		if err != nil {
			continue
		}
		if m := realRe.FindSubmatch(b); m != nil && string(m[1]) == strconv.Itoa(uid) && !stateRe.Match(b) {
			return true
		}
	}
	return false
}

// killAll: every process of the build uid (kill(-1) as that uid). Not as
// root (tests): there is no build uid then.
func killAll(uid, gid int) {
	if os.Getuid() != 0 {
		return
	}
	self, err := selfBinary()
	if err != nil {
		return
	}
	for i := 0; i < 2; i++ {
		c := exec.Command(self, "kill-all")
		c.Env = []string{}
		asUid(c, uid, gid)
		_ = c.Run() // anyRunning says if it ended them
		if !anyRunning(uid) {
			return
		}
	}
}

// killBuilds: what an updater that was cut short left building.
func killBuilds(conf map[string]string) {
	for _, r := range buildRoles {
		if uid, err := strconv.Atoi(conf[r+"_uid"]); err == nil && uid >= 1000 {
			killAll(uid, uid)
		}
	}
}

// buildProxyRun: a network build's proxy, as the fetch uid.
type buildProxyRun struct {
	url  string
	stop func()
}

func startBuildProxy(conf map[string]string, l lease, log func(string), id string) (*buildProxyRun, error) {
	if !l.online {
		return nil, errString("needs internet to build (the uplink is down)")
	}
	tb := make([]byte, 16)
	rand.Read(tb)
	token := hex.EncodeToString(tb)
	asRoot := os.Getuid() == 0
	self, err := selfBinary()
	if err != nil {
		return nil, err
	}
	c := exec.Command(self, "proxy")
	c.Env = []string{}
	c.Stderr = os.Stderr
	if asRoot {
		fu, _ := strconv.Atoi(conf["fetch_uid"])
		fg, _ := strconv.Atoi(conf["fetch_gid"])
		asUid(c, fu, fg)
	}
	stdin, _ := c.StdinPipe()
	stdout, _ := c.StdoutPipe()
	if err := c.Start(); err != nil {
		return nil, err
	}
	uid := os.Getuid()
	if asRoot {
		uid, _ = strconv.Atoi(conf["build_uid"])
	}
	maxB, _ := strconv.ParseFloat(conf["build_max_bytes"], 64)
	job := O{"token": token, "uid": uid, "dns": l.dns, "maxBytes": maxB, "idleMs": 60000,
		"open": os.Getenv("MGU_TEST_PROXY_OPEN") == "1"}
	if conf["lease"] != "" {
		job["lease"] = conf["lease"]
	}
	if conf["proxy"] != "" {
		job["proxy"] = conf["proxy"]
	}
	if _, err := io.WriteString(stdin, toJSON(job)); err != nil {
		_ = c.Process.Kill()
		_ = c.Wait()
		return nil, err
	}
	_ = stdin.Close() // the job is written: the child reads to its end
	stop := func() {
		if c.Process != nil {
			c.Process.Kill()
		}
	}
	up := make(chan int, 1)
	go func() {
		listening := false
		defer func() {
			if !listening {
				close(up)
			}
		}()
		defer logPanic("build proxy")
		sc := bufio.NewScanner(stdout)
		for sc.Scan() {
			ev := obj(func() any { v, _ := parseJSON(sc.Bytes()); return v }())
			if ev == nil {
				continue
			}
			if p, ok := num(ev, "listening"); ok && !listening {
				listening = true
				up <- int(p)
			} else if r, ok := ev["request"].(string); ok {
				log(fmt.Sprintf("build %s: internet: %s", id, r))
			} else if r, ok := ev["refused"].(string); ok {
				log(fmt.Sprintf("build %s: internet refused: %s", id, r))
			}
		}
		_ = c.Wait() // it ends when stopped
	}()
	port, ok := <-up
	if !ok {
		return nil, errString("the build's proxy did not start")
	}
	return &buildProxyRun{url: fmt.Sprintf("http://mgu:%s@127.0.0.1:%d", token, port), stop: stop}, nil
}

// removeBuild: a build folder, each part as the uid that owns it.
func removeBuild(dir string) {
	parts := []string{filepath.Join(dir, "repo"), filepath.Join(dir, "out"), filepath.Join(dir, "tmp")}
	for _, part := range parts {
		st, err := os.Lstat(part)
		if err != nil {
			continue
		}
		c := exec.Command("rm", "-rf", part)
		if os.Getuid() == 0 {
			s := st.Sys().(*syscall.Stat_t)
			c.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: s.Uid, Gid: s.Gid, Groups: []uint32{}}}
		}
		_ = c.Run() // the next start's clean-up takes what is left
	}
	for _, d := range append(parts, dir) {
		syscall.Rmdir(d)
	}
}

// leftBuilds: the build folders in state_dir and dirs.
func leftBuilds(conf map[string]string, dirs []string) []string {
	var builds []string
	for _, d := range append([]string{conf["state_dir"]}, dirs...) {
		for _, n := range listDir(d) {
			if strings.HasPrefix(n, "build-") {
				builds = append(builds, filepath.Join(d, n))
			}
		}
	}
	return builds
}

func duBytes(dir string) int64 {
	out, err := exec.Command("du", "-sk", dir).Output()
	if err != nil {
		return 0
	}
	n, _ := strconv.ParseInt(strings.Fields(string(out) + " 0")[0], 10, 64)
	return n * 1024
}

type buildOpts struct {
	conf     map[string]string
	entry    O
	files    []tarFile
	donor    string
	sdk      string
	lease    lease
	log      func(string)
	base     string
	maxBytes int64
	room     room // what base is in, given back or passed on before to
	to       func(int64) (string, error)
	pyDir    string
	stop     <-chan struct{}
}

type buildErr struct {
	msg      string
	overRoom bool
}

func (e *buildErr) Error() string { return e.msg }

// runBuild: the package's bytes, or (to) its file. Blocks.
func runBuild(o buildOpts) (*got, error) {
	conf, entry, log := o.conf, o.entry, o.log
	script := obj(entry["script"])
	python := truthy(script["python"])
	interpreter := nodePath(conf)
	if python {
		interpreter = conf["python"]
	}
	uid, _ := strconv.Atoi(conf["build_uid"])
	gid, _ := strconv.Atoi(conf["build_gid"])
	room := o.maxBytes
	maxBytes := room
	if maxBytes == 0 {
		maxBytes, _ = strconv.ParseInt(conf["build_max_bytes"], 10, 64)
	}
	timeoutS, _ := strconv.ParseFloat(conf["build_timeout_s"], 64)
	asRoot := os.Getuid() == 0
	fu, _ := strconv.Atoi(conf["fetch_uid"])
	wu, _ := strconv.Atoi(conf["web_uid"])
	if !(uid >= 1000) || uid == fu || uid == wu {
		return nil, fmt.Errorf("build_uid %s is not a uid of the builds' own", jsStr(conf["build_uid"]))
	}
	base := o.base
	if base == "" {
		base = conf["state_dir"]
	}
	dir := filepath.Join(base, "build-"+randHex(6))
	repo, out, tmp := filepath.Join(dir, "repo"), filepath.Join(dir, "out"), filepath.Join(dir, "tmp")
	name := fmt.Sprintf("%s@%s.tgz", str(entry, "id"), str(entry, "version"))
	var proxy *buildProxyRun
	retire := func() {
		killAll(uid, gid)
		if proxy != nil {
			proxy.stop()
		}
		removeBuild(dir)
	}
	var logMu sync.Mutex
	lines, bytesLogged, cut := 0, 0, false
	say := func(l string) {
		logMu.Lock()
		defer logMu.Unlock()
		lines++
		bytesLogged += len(l)
		if lines <= buildLogLines && bytesLogged <= buildLogBytes {
			log(l)
		} else if !cut {
			cut = true
			log(fmt.Sprintf("build %s: the rest of its output is left out of the log", str(entry, "id")))
		}
	}
	if (work{stop: o.stop}).stopped() {
		return nil, errStopped
	}
	killAll(uid, gid)
	defer retire()
	res, err := func() (*got, error) {
		scriptPath := str(script, "node")
		if python {
			scriptPath = str(script, "python")
		}
		found := false
		for _, f := range o.files {
			found = found || f.name == scriptPath
		}
		if !found {
			return nil, fmt.Errorf("the build script %s is not in the repo", scriptPath)
		}
		if python && !exists(interpreter) {
			return nil, fmt.Errorf("needs Python (%s): install mgu-python", interpreter)
		}
		if err := mkdirp(base, 0o755); err != nil {
			return nil, err
		}
		if err := os.Mkdir(dir, 0o755); err != nil {
			return nil, err
		}
		for _, d := range []string{repo, out, tmp} {
			if err := os.Mkdir(d, 0o700); err != nil {
				return nil, err
			}
		}
		var total int64
		for _, f := range o.files {
			total += int64(len(f.data))
			if total > maxBytes {
				return nil, &buildErr{msg: fmt.Sprintf("the repo is more than %d bytes", maxBytes), overRoom: room != 0}
			}
			to := filepath.Join(repo, f.name)
			if err := mkdirp(filepath.Dir(to), 0o755); err != nil {
				return nil, err
			}
			mode := os.FileMode(0o644)
			if f.mode&0o111 != 0 {
				mode = 0o755
			}
			if err := os.WriteFile(to, f.data, mode); err != nil {
				return nil, err
			}
			if err := os.Chmod(to, mode); err != nil {
				return nil, err
			}
		}
		if sdkDir := str(script, "sdk"); sdkDir != "" {
			if o.sdk == "" {
				return nil, errString("no oap-sdk module for the build (needs mgu-deploy 0.3.2 or newer)")
			}
			to := filepath.Join(repo, sdkDir)
			if err := mkdirp(to, 0o755); err != nil {
				return nil, err
			}
			for _, n := range []string{"index.js", "package.json"} {
				b, err := os.ReadFile(filepath.Join(o.sdk, n))
				if err != nil {
					return nil, err
				}
				if err := os.WriteFile(filepath.Join(to, n), b, 0o644); err != nil {
					return nil, err
				}
			}
		}
		if asRoot {
			if err := exec.Command("chown", "-R", fmt.Sprintf("%d:%d", uid, gid), repo, out, tmp).Run(); err != nil {
				return nil, err
			}
		}
		args := strList(script["args"])
		lang := "node"
		if python {
			lang = "python"
		}
		withNet := ""
		if truthy(script["network"]) {
			withNet = " (with internet)"
		}
		log(fmt.Sprintf("build %s@%s: %s %s%s", str(entry, "id"), str(entry, "version"), lang, strings.Join(append([]string{scriptPath}, args...), " "), withNet))
		if truthy(script["network"]) {
			p, err := startBuildProxy(conf, o.lease, say, str(entry, "id"))
			if err != nil {
				return nil, err
			}
			proxy = p
		}
		path := []string{filepath.Dir(nodePath(conf))}
		if python {
			path = append(path, filepath.Dir(interpreter))
		}
		path = append(path, "/usr/bin", "/bin")
		env := []string{"MGU_SDK_DONOR=" + o.donor, "MGU_OUT=" + out, "HOME=" + tmp, "TMPDIR=" + tmp, "PATH=" + strings.Join(path, ":")}
		if python {
			env = append(env, "PYTHONDONTWRITEBYTECODE=1", "PYTHONNOUSERSITE=1", "PYTHONPATH="+o.pyDir,
				"SSL_CERT_FILE="+filepath.Join(filepath.Dir(filepath.Dir(interpreter)), "ssl", "cacert.pem"))
		}
		if proxy != nil {
			env = append(env, "http_proxy="+proxy.url, "https_proxy="+proxy.url, "HTTP_PROXY="+proxy.url, "HTTPS_PROXY="+proxy.url,
				"no_proxy=localhost,127.0.0.1", "NO_PROXY=localhost,127.0.0.1")
		}
		cmd := exec.Command(interpreter, append([]string{scriptPath}, args...)...)
		cmd.Dir = repo
		cmd.Env = env
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		if asRoot {
			cmd.SysProcAttr.Credential = &syscall.Credential{Uid: uint32(uid), Gid: uint32(gid), Groups: []uint32{}}
		}
		// pipes of its own: its exit does not cut what it wrote last from being read
		stdout, outW, err := os.Pipe()
		if err != nil {
			return nil, err
		}
		stderr, errW, err := os.Pipe()
		if err != nil {
			closeRead(stdout)
			closeRead(outW)
			return nil, err
		}
		defer closeRead(stdout)
		defer closeRead(stderr)
		cmd.Stdout, cmd.Stderr = outW, errW
		err = cmd.Start()
		closeRead(outW)
		closeRead(errW)
		if err != nil {
			if python {
				code := err.Error()
				var pe *os.PathError
				if errorsAs(err, &pe) {
					code = errnoName(pe.Err)
				}
				hint := ""
				if code == "ENOENT" {
					hint = ": update mgu-python"
				}
				return nil, fmt.Errorf("Python (%s) cannot start (%s)%s", interpreter, code, hint)
			}
			return nil, err
		}
		// the script is still loading: what it starts takes this over
		if err := syscall.Setpriority(prioPgrp, cmd.Process.Pid, buildNice); err != nil {
			log(fmt.Sprintf("build %s: priority not lowered: %s", str(entry, "id"), err.Error()))
		}
		var wg sync.WaitGroup
		feed := func(r io.Reader) {
			defer wg.Done()
			sc := bufio.NewScanner(r)
			sc.Buffer(make([]byte, 64<<10), 1<<20)
			for sc.Scan() {
				if l := strings.TrimSuffix(sc.Text(), "\r"); l != "" {
					say(fmt.Sprintf("build %s: %s", str(entry, "id"), l))
				}
			}
		}
		wg.Add(2)
		go feed(stdout)
		go feed(stderr)
		var stopMu sync.Mutex
		stopped := ""
		over := false
		g := newProcGroup(cmd.Process.Pid)
		stop := func(why string) {
			stopMu.Lock()
			defer stopMu.Unlock()
			if stopped == "" && g.send(syscall.SIGKILL, nil) {
				stopped = why
				go killAll(uid, gid)
			}
		}
		done := make(chan struct{})
		sized := make(chan struct{}) // the size check has ended
		timer := time.AfterFunc(time.Duration(timeoutS*1000)*time.Millisecond, func() {
			stop(fmt.Sprintf("took longer than %s s", conf["build_timeout_s"]))
		})
		go func() {
			defer close(sized)
			defer logPanic("build size")
			t := time.NewTicker(2 * time.Second)
			defer t.Stop()
			for {
				select {
				case <-done:
					return
				case <-o.stop:
					stop("was stopped")
					return
				case <-t.C:
					if room == 0 {
						if err := checkSpace(base, 0, 0); err != nil {
							stop(err.Error())
							return
						}
					}
					if duBytes(dir) > maxBytes {
						stopMu.Lock()
						already := stopped != ""
						if !already {
							over = room != 0
						}
						stopMu.Unlock()
						if !already {
							stop(fmt.Sprintf("wrote more than %d bytes", maxBytes))
						}
					}
				}
			}
		}()
		// exit, not the end of its output: a process the script started may hold it open
		werr := cmd.Wait()
		g.exit()
		close(done)
		<-sized
		timer.Stop()
		killAll(uid, gid)
		waitTimeout(&wg, 2*time.Second)
		code, signal := exitInfo(cmd.ProcessState, werr)
		stopMu.Lock()
		why := stopped
		stopMu.Unlock()
		// the size check has ended: over is this goroutine's now
		if room != 0 && (why != "" || code != 0) && freeBytes(dir) < 1<<20 {
			over = true
		}
		if (work{stop: o.stop}).stopped() {
			return nil, errStopped
		}
		if why != "" {
			return nil, &buildErr{msg: "the build " + why, overRoom: over}
		}
		if code != 0 || signal != "" {
			what := fmt.Sprintf("exit %d", code)
			if signal != "" {
				what = signal
			}
			return nil, &buildErr{msg: fmt.Sprintf("the build failed (%s)", what), overRoom: over}
		}
		if outRel := str(script, "output"); outRel != "" {
			self, _ := selfBinary()
			c := exec.Command(self, "copy-output", filepath.Join(repo, outRel), filepath.Join(out, name), strconv.FormatInt(maxBytes, 10))
			if room == 0 {
				c.Args = append(c.Args, "disk")
			}
			c.Env = []string{}
			if asRoot {
				asUid(c, uid, gid)
			}
			var why strings.Builder
			c.Stderr = &why
			if err := c.Start(); err != nil {
				return nil, err
			}
			t := time.AfterFunc(60*time.Second, func() { c.Process.Kill() })
			err := c.Wait()
			t.Stop()
			if err != nil {
				w := strings.TrimSpace(why.String())
				if w == "" {
					w = "not copied within 60 s"
				}
				return nil, fmt.Errorf("%s: %s", outRel, w)
			}
		}
		left := listDir(out)
		if len(left) != 1 || left[0] != name {
			what := "nothing"
			if len(left) > 0 {
				what = strings.Join(left, ", ")
			}
			return nil, fmt.Errorf("the build left %s in MGU_OUT, not %s alone", what, name)
		}
		src := filepath.Join(out, name)
		sizeErr := fmt.Sprintf("%s is not a file of at most %d bytes", name, maxBytes)
		if o.to != nil {
			r, err := copyFileHashed(src, o.room.handoff(func() int64 { return duBytes(dir) }, o.to), maxBytes, true, sizeErr)
			if err != nil {
				return nil, err
			}
			log(fmt.Sprintf("build %s@%s: %s, %d bytes", str(entry, "id"), str(entry, "version"), name, r.size))
			return r, nil
		}
		b, err := readSmall(src, maxBytes)
		if err != nil || len(b) == 0 {
			return nil, errString(sizeErr)
		}
		log(fmt.Sprintf("build %s@%s: %s, %d bytes", str(entry, "id"), str(entry, "version"), name, len(b)))
		return &got{data: b, inMemory: true}, nil
	}()
	return res, err
}

func waitTimeout(wg *sync.WaitGroup, d time.Duration) {
	c := make(chan struct{})
	go func() { wg.Wait(); close(c) }()
	select {
	case <-c:
	case <-time.After(d):
	}
}

func exitInfo(ps *os.ProcessState, err error) (int, string) {
	if ps == nil {
		return 1, ""
	}
	if ws, ok := ps.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
		return 0, sigName(ws.Signal())
	}
	return ps.ExitCode(), ""
}

func sigName(s syscall.Signal) string {
	names := map[syscall.Signal]string{syscall.SIGKILL: "SIGKILL", syscall.SIGTERM: "SIGTERM", syscall.SIGSEGV: "SIGSEGV",
		syscall.SIGABRT: "SIGABRT", syscall.SIGINT: "SIGINT", syscall.SIGHUP: "SIGHUP", syscall.SIGPIPE: "SIGPIPE", syscall.SIGBUS: "SIGBUS"}
	if n, ok := names[s]; ok {
		return n
	}
	return fmt.Sprintf("SIG%d", int(s))
}

func errnoName(err error) string {
	if e, ok := err.(syscall.Errno); ok {
		switch e {
		case syscall.ENOENT:
			return "ENOENT"
		case syscall.EACCES:
			return "EACCES"
		case syscall.ENOEXEC:
			return "ENOEXEC"
		}
		return e.Error()
	}
	return err.Error()
}

// copyOutputMain: `mgu-updaterd copy-output <from> <to> <max> [disk]`, as the build
// uid: a regular file of at most max bytes, opened without following a link
// and without blocking, copied to a new file beside <to> that then replaces
// whatever the build left at <to>.
func copyOutputMain(args []string) int {
	disk := len(args) == 4 && args[3] == "disk"
	if len(args) != 3 && !disk {
		return 2
	}
	from, to := args[0], args[1]
	max, _ := strconv.ParseInt(args[2], 10, 64)
	part := filepath.Join(filepath.Dir(to), fmt.Sprintf(".%s.%d.part", filepath.Base(to), os.Getpid()))
	in, err := os.OpenFile(from, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		var pe *os.PathError
		if errorsAs(err, &pe) && pe.Err == syscall.ENOENT {
			fmt.Fprint(os.Stderr, "the build left no such file")
		} else {
			code := err.Error()
			if errorsAs(err, &pe) {
				code = errnoCode(pe.Err)
			}
			fmt.Fprint(os.Stderr, "not a file the build left ("+code+")")
		}
		return 1
	}
	st, err := in.Stat()
	if err != nil {
		fmt.Fprint(os.Stderr, "cannot copy it ("+err.Error()+")")
		return 1
	}
	if !st.Mode().IsRegular() || st.Size() > max {
		if st.Mode().IsRegular() {
			fmt.Fprintf(os.Stderr, "more than %d bytes", max)
		} else {
			fmt.Fprint(os.Stderr, "not a regular file")
		}
		return 1
	}
	if disk {
		if err := checkSpace(filepath.Dir(to), st.Size(), 1); err != nil {
			fmt.Fprint(os.Stderr, err)
			return 1
		}
		max = st.Size()
	}
	out, err := os.OpenFile(part, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if err != nil {
		fmt.Fprint(os.Stderr, "cannot copy it ("+err.Error()+")")
		return 1
	}
	n, err := io.Copy(out, io.LimitReader(in, max+1))
	err = closeWritten(out, err)
	if n > max {
		fmt.Fprintf(os.Stderr, "more than %d bytes", max)
		return 1
	}
	if err == nil {
		err = os.Rename(part, to)
	}
	if err != nil {
		fmt.Fprint(os.Stderr, "cannot copy it ("+err.Error()+")")
		return 1
	}
	return 0
}

func errnoCode(err error) string {
	if e, ok := err.(syscall.Errno); ok {
		m := map[syscall.Errno]string{syscall.ELOOP: "ELOOP", syscall.EACCES: "EACCES", syscall.ENXIO: "ENXIO", syscall.EISDIR: "EISDIR", syscall.ENOENT: "ENOENT"}
		if s, ok := m[e]; ok {
			return s
		}
	}
	return err.Error()
}
