package main

// The socket (README.md, "The socket"), the secrets for the Store and the
// phone page, handing over to a new version of itself, and the daemon's
// timers.

import (
	"bufio"
	"errors"
	"fmt"
	"maps"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

type socketServer struct {
	l net.Listener
}

// arrival: requests taken in turn, in the order they arrived.
type arrival struct {
	mu     sync.Mutex
	cond   *sync.Cond
	next   uint64
	served uint64
}

func (a *arrival) take() uint64 {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.cond == nil {
		a.cond = sync.NewCond(&a.mu)
	}
	t := a.next
	a.next++
	return t
}

func (a *arrival) wait(t uint64) {
	a.mu.Lock()
	defer a.mu.Unlock()
	for a.served != t {
		a.cond.Wait()
	}
}

func (a *arrival) done() {
	a.mu.Lock()
	a.served++
	a.cond.Broadcast()
	a.mu.Unlock()
}

/* ---- the secret ---- */

// writeSecrets: the per-start secret, for the Store, its copies and
// others' Stores (storeUIDs; in its data folder, its uid's, 0400) and the phone page
// (web_secret, web_uid's, 0400). Locked.
func (u *updater) writeSecrets() {
	conf := u.conf
	if ws := webSetting(conf, "web_secret"); conf["web_secret"] != "" || ws != "" {
		if f := conf["web_secret"]; f != "" {
			if err := func() error {
				dir := filepath.Dir(f)
				_ = mkdirp(dir, 0o755) // checked below
				st, err := os.Lstat(dir)
				if err != nil {
					return err
				}
				s := st.Sys().(*syscall.Stat_t)
				if !st.IsDir() || int(s.Uid) != os.Getuid() || st.Mode().Perm()&0o022 != 0 {
					return fmt.Errorf("%s is not root's own folder", dir)
				}
				tmp := f + ".tmp"
				os.Remove(tmp)
				fd, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o400)
				if err != nil {
					return err
				}
				_, err = fd.WriteString(u.secret)
				if err == nil && os.Getuid() == 0 {
					wu, _ := strconv.Atoi(conf["web_uid"])
					wg, _ := strconv.Atoi(conf["web_gid"])
					err = fd.Chown(wu, wg)
				}
				if err == nil {
					err = fd.Chmod(0o400)
				}
				if err := closeWritten(fd, err); err != nil {
					os.Remove(tmp)
					return err
				}
				return os.Rename(tmp, f)
			}(); err != nil {
				u.log("web secret: " + err.Error())
			}
		}
	}
	u.storeSecretUs = nil
	secret := u.secret
	for _, store := range u.storesData() {
		u.storeSecretUs = append(u.storeSecretUs, store.uid)
		u.secretWrites.Add(1)
		go func() {
			defer logPanic("store secret")
			err := func() error {
				defer u.secretWrites.Done()
				return writeAs(filepath.Join(store.data, "updater-secret"), secret, store.uid, store.gid, store.groups)
			}()
			u.locked(func() {
				if err != nil {
					u.storeSecretUs = slices.DeleteFunc(u.storeSecretUs, func(x int) bool { return x == store.uid })
					u.log(fmt.Sprintf("store secret (uid %d): %s", store.uid, err.Error()))
				}
				// a data folder emptied lost its web-url too
				u.writeWebURL(store)
			})
		}()
	}
}

// storeUIDs: the uids of the Store (store_app), of each copy of it the
// updater built beside it from another source (its aliases: robertn_store2,
// …) and of others' Stores (declaredStores), the installed ones, each once.
func (u *updater) storeUIDs() []int {
	id := u.conf["store_app"]
	ids := []string{id}
	for _, k := range slices.Sorted(maps.Keys(u.aliases)) {
		if a, ok := u.aliases[k].(string); ok && strings.HasSuffix(k, ":"+id) && !slices.Contains(ids, a) {
			ids = append(ids, a)
		}
	}
	ids = append(ids, u.stores...)
	var out []int
	for _, x := range ids {
		if uid := appUID(u.conf, x); uid != 0 && !slices.Contains(out, uid) {
			out = append(out, uid)
		}
	}
	return out
}

// storeSecretsStale: a Store or copy of it with a data folder but without
// this start's secret written for it: a new one, a data folder emptied
// (MainApp's crash recovery) or a file another updater wrote as it handed
// over; or one gone. One without a data folder yet waits for it.
func (u *updater) storeSecretsStale() bool {
	stores := u.storesData()
	if len(stores) != len(u.storeSecretUs) {
		return true
	}
	for i, s := range stores {
		if s.uid != u.storeSecretUs[i] || u.storeSecretGone(s.uid) || u.storeSecretOther(s.uid) {
			return true
		}
	}
	return false
}

// storeSecretOther: the Store's secret file holds another secret (one an
// updater before this one wrote as it handed over).
func (u *updater) storeSecretOther(uid int) bool {
	if uid == 0 {
		return false
	}
	b, err := readSmall(filepath.Join(u.conf["oap_root"], fmt.Sprintf("oap_%d", uid), "data", "updater-secret"), 4096)
	return err == nil && string(b) != u.secret
}

// storeSecretGone: the Store has a data folder without the secret in it.
func (u *updater) storeSecretGone(uid int) bool {
	if uid == 0 {
		return false
	}
	data := filepath.Join(u.conf["oap_root"], fmt.Sprintf("oap_%d", uid), "data")
	_, err := os.Lstat(filepath.Join(data, "updater-secret"))
	return err != nil && os.IsNotExist(err) && exists(data)
}

type storeDataT struct {
	uid, gid int
	groups   []int
	data     string
}

// storesData: storeData of each of storeUIDs with a data folder.
func (u *updater) storesData() []*storeDataT {
	var out []*storeDataT
	for _, uid := range u.storeUIDs() {
		if d := u.storeData(uid); d != nil {
			out = append(out, d)
		}
	}
	return out
}

// storeData: a Store's (uid's) data folder and ids, or nil while it has none.
func (u *updater) storeData(uid int) *storeDataT {
	data := filepath.Join(u.conf["oap_root"], fmt.Sprintf("oap_%d", uid), "data")
	st, err := os.Stat(data)
	if err != nil {
		return nil
	}
	gid := int(st.Sys().(*syscall.Stat_t).Gid)
	var groups []int
	for _, d := range []string{filepath.Dir(u.conf["oap_root"]), u.conf["oap_root"]} {
		s, err := os.Stat(d)
		if err != nil {
			return nil
		}
		groups = append(groups, int(s.Sys().(*syscall.Stat_t).Gid))
	}
	groups = append(groups, gid)
	var out []int
	for _, g := range groups {
		dup := false
		for _, x := range out {
			dup = dup || x == g
		}
		if g != 0 && !dup {
			out = append(out, g)
		}
	}
	return &storeDataT{uid: uid, gid: gid, groups: out, data: data}
}

// writeAs: text written to file as uid:gid with groups as its only other
// groups, 0400, in a child that takes those ids before it touches the file
// (writeAsMain; no text: file removed). Blocks.
func writeAs(file, text string, uid, gid int, groups []int) error {
	self, err := selfBinary()
	if err != nil {
		return err
	}
	c := exec.Command(self, "write-as", file)
	c.Env = []string{}
	c.Stdin = strings.NewReader(text)
	var errb strings.Builder
	c.Stderr = &errb
	if os.Getuid() == 0 {
		gs := make([]uint32, len(groups))
		for i, g := range groups {
			gs[i] = uint32(g)
		}
		if len(gs) == 0 {
			gs = []uint32{uint32(gid)}
		}
		c.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: uint32(uid), Gid: uint32(gid), Groups: gs}}
	}
	if err := c.Run(); err != nil {
		why := strings.TrimSpace(errb.String())
		if why == "" {
			why = err.Error()
		}
		return fmt.Errorf("%s", why)
	}
	return nil
}

// writeAsMain: `mgu-updaterd write-as <file>`, run as the reader: stdin to
// file 0400 by rename, or over the file there when the partition or the
// reader's quota has no room for a second one; nothing: file removed.
func writeAsMain(args []string) int {
	if len(args) != 1 {
		return 2
	}
	f := args[0]
	b, _ := readAllStdin()
	if len(b) == 0 {
		if err := os.Remove(f); err != nil && !os.IsNotExist(err) {
			fmt.Fprintln(os.Stderr, "Error: "+err.Error())
			return 1
		}
		return 0
	}
	err := replaceFile(f, b)
	if errors.Is(err, syscall.ENOSPC) || errors.Is(err, syscall.EDQUOT) {
		if overwriteFile(f, b) == nil {
			return 0
		}
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "Error: "+err.Error())
		return 1
	}
	return 0
}

// replaceFile: b in a new file, 0400, renamed to f.
func replaceFile(f string, b []byte) error {
	t := fmt.Sprintf("%s.%d", f, os.Getpid())
	os.Remove(t)
	fd, err := os.OpenFile(t, os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, 0o400)
	if err != nil {
		return err
	}
	_, err = fd.Write(b)
	if err = closeWritten(fd, err); err == nil {
		err = os.Rename(t, f)
	}
	if err != nil {
		os.Remove(t)
	}
	return err
}

// overwriteFile: b over the content of f, a file of the caller's, in the
// blocks it has.
func overwriteFile(f string, b []byte) error {
	if err := os.Chmod(f, 0o600); err != nil {
		return err
	}
	// O_NONBLOCK: a pipe there fails the open instead of holding it
	fd, err := os.OpenFile(f, os.O_WRONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return err
	}
	_, err = fd.Write(b)
	if err == nil {
		err = fd.Truncate(int64(len(b)))
	}
	if err == nil {
		err = fd.Chmod(0o400)
	}
	return closeWritten(fd, err)
}

func readAllStdin() ([]byte, error) {
	var out []byte
	buf := make([]byte, 4096)
	for {
		n, err := os.Stdin.Read(buf)
		out = append(out, buf[:n]...)
		if err != nil {
			return out, nil
		}
	}
}

// syncWebURL: while the phone page is on, each Store's data folder holds its
// address with the access token (web-url), for the QR code. Locked; writes in the background, one at a time.
func (u *updater) syncWebURL() {
	url := ""
	if u.webEnabled {
		for _, x := range u.web.accessURLs() {
			if !regexp.MustCompile(`^https?://(127\.|localhost)`).MatchString(x) {
				url = x
				break
			}
		}
	}
	if url == u.webURL {
		return
	}
	u.webURL = url
	for _, store := range u.storesData() {
		u.writeWebURL(store)
	}
}

// writeWebURL: the phone page's address (webURL) in a Store's web-url, the
// file removed while the page is off. Locked; writes in the background, one
// at a time.
func (u *updater) writeWebURL(store *storeDataT) {
	if u.webURL == "" && !exists(filepath.Join(store.data, "web-url")) {
		return
	}
	text := ""
	if u.webURL != "" {
		text = u.webURL + "\n"
	}
	go func() {
		defer logPanic("phone page address")
		err := func() error {
			u.webURLQueue.Lock()
			defer u.webURLQueue.Unlock()
			return writeAs(filepath.Join(store.data, "web-url"), text, store.uid, store.gid, store.groups)
		}()
		u.locked(func() {
			if err != nil {
				u.log(fmt.Sprintf("web-url (uid %d): %s", store.uid, err.Error()))
				return
			}
			u.changed()
		})
	}()
}

/* ---- clients ---- */

// textsIn: st with each component's texts cut to language and its base language.
func textsIn(st O, language any) O {
	lang, ok := language.(string)
	if !ok || lang == "" {
		return st
	}
	keys := []string{lang, strings.Split(lang, "-")[0]}
	cut := func(x any) any {
		c := obj(x)
		if c == nil || c["texts"] == nil {
			return x
		}
		t := obj(c["texts"])
		out := O{}
		for _, k := range keys {
			if v, ok := t[k]; ok {
				out[k] = v
			}
		}
		n := merged(c)
		if len(out) > 0 {
			n["texts"] = out
		} else {
			n["texts"] = nil
		}
		return n
	}
	res := merged(st)
	comps := arr(st["components"])
	nc := make([]any, len(comps))
	for i, c := range comps {
		nc[i] = cut(c)
	}
	res["components"] = nc
	if offers, ok := st["offers"].([]any); ok {
		no := make([]any, len(offers))
		for i, c := range offers {
			no[i] = cut(c)
		}
		res["offers"] = no
	}
	return res
}

// write: a line to the client: at once while it reads, in the order lines
// are written to every client; queued behind its earlier lines while it
// does not, and the client dropped once that queue is too long.
func (c *client) write(line []byte) {
	c.wmu.Lock()
	defer c.wmu.Unlock()
	if c.closed {
		return
	}
	if len(c.queue) == 0 {
		c.conn.SetWriteDeadline(time.Now().Add(20 * time.Millisecond))
		n, err := c.conn.Write(line)
		if err == nil {
			return
		}
		if ne, ok := err.(net.Error); !ok || !ne.Timeout() {
			c.closed = true
			c.conn.Close()
			return
		}
		line = line[n:]
	}
	if len(c.queue) >= 256 {
		c.closed = true
		c.conn.Close()
		return
	}
	c.queue = append(c.queue, append([]byte(nil), line...))
	if len(c.queue) == 1 {
		go c.drain()
	}
}

// isClosed: the connection gone or dropped (closed is the writers', under wmu).
func (c *client) isClosed() bool {
	c.wmu.Lock()
	defer c.wmu.Unlock()
	return c.closed
}

func (c *client) drain() {
	for {
		c.wmu.Lock()
		if len(c.queue) == 0 || c.closed {
			if c.closing && !c.closed {
				c.closed = true
				c.conn.Close()
			}
			c.wmu.Unlock()
			return
		}
		line := c.queue[0]
		c.wmu.Unlock()
		c.conn.SetWriteDeadline(time.Now().Add(60 * time.Second))
		_, err := c.conn.Write(line)
		c.wmu.Lock()
		if err != nil {
			c.closed = true
			c.conn.Close()
			c.queue = nil
			c.wmu.Unlock()
			return
		}
		c.queue = c.queue[1:]
		c.wmu.Unlock()
	}
}

func saidLanguage(req O) any {
	if s, ok := req["language"].(string); ok && languageRe.MatchString(s) {
		return s
	}
	return nil
}

// hello: a client says what it is. Locked.
func (u *updater) hello(req O, c *client) {
	u.storeHello(req)
	if c == nil {
		return
	}
	was := c.language
	c.language, c.progress, c.said = saidLanguage(req), req["progress"] == true, true
	if c.language != was {
		u.send([]*client{c})
	}
}

// changed: the state to every client, at most every 250 ms. Locked.
func (u *updater) changed() {
	if u.stub.onChanged != nil {
		u.stub.onChanged()
	}
	u.fullSend = true
	u.lastSent = nil
	if u.sendTimer != nil {
		return
	}
	if u.progressT != nil {
		u.progressT.Stop()
		u.progressT = nil
	}
	u.sendTimer = u.after(250*time.Millisecond, func() {
		full := u.fullSend
		u.fullSend = false
		u.sendTimer = nil
		if !full && u.lastSent != nil {
			st := merged(u.lastSent, O{"uplink": u.uplink, "online": readLeaseOnline(u.conf)})
			u.lastSent = st
			u.sendState(u.clientList(), st)
			return
		}
		u.send(u.clientList())
	})
}

func (u *updater) uplinkChanged() {
	if u.sendTimer != nil {
		return
	}
	if u.progressT != nil {
		u.progressT.Stop()
		u.progressT = nil
	}
	u.sendTimer = u.after(250*time.Millisecond, func() {
		full := u.fullSend
		u.fullSend = false
		u.sendTimer = nil
		if !full && u.lastSent != nil {
			st := merged(u.lastSent, O{"uplink": u.uplink, "online": readLeaseOnline(u.conf)})
			u.lastSent = st
			u.sendState(u.clientList(), st)
			return
		}
		u.send(u.clientList())
	})
}

func (u *updater) clientList() []*client {
	var out []*client
	for c := range u.clients {
		out = append(out, c)
	}
	return out
}

func (u *updater) send(clients []*client) {
	if len(clients) == 0 {
		return
	}
	u.sendState(clients, u.state())
}

func (u *updater) sendState(clients []*client, st O) {
	lines := map[any][]byte{}
	for _, c := range clients {
		if _, ok := lines[c.language]; !ok {
			lines[c.language] = []byte(toJSON(textsIn(st, c.language)) + "\n")
		}
		c.write(lines[c.language])
	}
}

// progressed: a download's progress, at most every 250 ms. Locked.
func (u *updater) progressed() {
	if u.sendTimer != nil || u.progressT != nil {
		return
	}
	u.progressT = u.after(250*time.Millisecond, func() {
		u.progressT = nil
		var full []*client
		line := []byte(toJSON(O{"type": "progress", "busy": nilO(u.busy)}) + "\n")
		for c := range u.clients {
			if c.progress {
				if u.busy != nil {
					c.write(line)
				}
			} else {
				full = append(full, c)
			}
		}
		u.send(full)
	})
}

func groupID(name string) (int, error) {
	if n, err := strconv.Atoi(name); err == nil {
		return n, nil
	}
	for _, l := range fileLines("/etc/group") {
		f := strings.Split(l, ":")
		if f[0] == name && len(f) > 2 {
			return strconv.Atoi(f[2])
		}
	}
	return 0, fmt.Errorf("no group %s", name)
}

// serve: the socket, in a folder only root can write to. Locked.
func (u *updater) serve() error {
	sock := u.conf["socket"]
	dir := filepath.Dir(sock)
	safe := func() bool {
		st, err := os.Lstat(dir)
		if err != nil {
			return false
		}
		s := st.Sys().(*syscall.Stat_t)
		return st.IsDir() && int(s.Uid) == os.Getuid() && st.Mode().Perm()&0o022 == 0
	}
	if lexists(dir) && !safe() {
		_ = os.Rename(dir, fmt.Sprintf("%s.untrusted-%d", dir, time.Now().UnixMilli())) // safe() below says if it is still there
	}
	if !exists(dir) {
		if err := os.Mkdir(dir, 0o755); err != nil {
			return err
		}
		if err := os.Chmod(dir, 0o755); err != nil {
			return err
		}
	}
	if !safe() {
		return fmt.Errorf("%s is not a folder only root can write to", dir)
	}
	os.Remove(sock)
	l, err := net.Listen("unix", sock)
	if err != nil {
		return err
	}
	if os.Getuid() == 0 && u.conf["socket_group"] != "" {
		g, err := groupID(u.conf["socket_group"])
		if err != nil {
			l.Close()
			return err
		}
		if err := os.Chown(sock, 0, g); err != nil {
			closeRead(l)
			return err
		}
	}
	if err := os.Chmod(sock, 0o660); err != nil {
		closeRead(l)
		return err
	}
	u.server = &socketServer{l: l}
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			// the order clients connected decides the order of their first states
			go u.accept(c, u.greetOrder.take())
		}
	}()
	return nil
}

// accept: one JSON request per line; every client gets the state on
// connect and whenever it changes; the direct answer to a request carries
// its rid.
func (u *updater) accept(conn net.Conn, turn uint64) {
	defer logPanic("client")
	c := &client{conn: conn}
	c.close = func() { conn.Close() }
	greet := func() {
		if !c.greeted && !c.isClosed() {
			c.greeted = true
			u.clients[c] = true
			u.send([]*client{c})
		}
	}
	// the first state after helloWaitMs, in the order clients connected (each timer runs, in turn)
	u.locked(func() {
		u.readUplink()
		c.first = time.AfterFunc(helloWaitMs*time.Millisecond, func() {
			u.greetOrder.wait(turn)
			u.locked(func() {
				defer u.greetOrder.done()
				greet()
			})
		})
	})
	defer func() {
		u.locked(func() {
			delete(u.clients, c)
		})
		// what was written before the end still goes out: the queue drains, then the connection closes
		c.wmu.Lock()
		if len(c.queue) == 0 {
			c.closed = true
			conn.Close()
		} else {
			c.closing = true
		}
		c.wmu.Unlock()
	}()
	br := bufio.NewReaderSize(conn, 65536)
	var buf []byte
	for {
		chunk, err := br.ReadSlice('\n')
		buf = append(buf, chunk...)
		if len(buf) > 65536 {
			conn.Close()
			return
		}
		if err == bufio.ErrBufferFull {
			continue
		}
		if err != nil {
			return
		}
		line := buf[:len(buf)-1]
		buf = nil
		v, perr := parseJSON(line)
		req := obj(v)
		if perr != nil || req == nil {
			continue
		}
		// requests are handled in the order they came, whichever client sent them
		turn := u.order.take()
		u.order.wait(turn)
		u.locked(func() {
			defer u.order.done()
			if !c.greeted {
				if req["op"] == "hello" {
					c.language, c.progress = saidLanguage(req), req["progress"] == true
				}
				greet()
			}
			var rid any
			hasRid := false
			switch r := req["rid"].(type) {
			case string:
				if len(r) <= 64 {
					rid, hasRid = r, true
				}
			case float64:
				if r == float64(int64(r)) {
					rid, hasRid = r, true
				}
			}
			reply := func(msg O) {
				if c.isClosed() {
					return
				}
				out := msg
				if msg["type"] == "state" {
					out = textsIn(msg, c.language)
				}
				if hasRid {
					out = merged(out, O{"rid": rid})
				}
				c.write([]byte(toJSON(out) + "\n"))
			}
			var res any
			func() {
				defer func() {
					if p := recover(); p != nil {
						logFault(fmt.Sprintf("request %v", req["op"]), p)
						res = internalError
					}
				}()
				res = u.handle(req, reply, c)
			}()
			if res == answeredLater {
				return
			}
			if res != nil {
				reply(O{"type": "error", "op": req["op"], "error": res})
			} else {
				reply(u.state())
			}
			if res != nil && contains(changes, str(req, "op")) {
				u.changed()
			}
		})
	}
}

/* ---- handing over, and the trial ---- */

var takeQueueOps = []string{"install", "uninstall", "rollback", "adopt", "restore", "relay", "setup"}
var usbIDRe = regexp.MustCompile(`^usb:[^\x00\r\n]+$`)

// takeQueue: what the version before left queued. Locked.
func (u *updater) takeQueue() {
	file := filepath.Join(u.conf["state_dir"], "queue.json")
	v, _ := readJSONFile(file)
	os.Remove(file)
	validID := func(s string) bool {
		if idRe.MatchString(s) {
			return true
		}
		at := strings.Index(s, "@")
		return at > 0 && idRe.MatchString(s[:at]) && (idRe.MatchString(s[at+1:]) || usbIDRe.MatchString(s[at+1:]))
	}
	for _, x := range arr(v) {
		q := obj(x)
		if q != nil && isStr(q["id"]) && validID(str(q, "id")) && contains(takeQueueOps, str(q, "op")) {
			u.enqueue(q)
		}
	}
}

// handover: the new version is in place; the supervisor starts it once this one exits. Locked.
func (u *updater) handover() {
	if u.stub.handover != nil {
		u.stub.handover()
		return
	}
	if u.handingOver {
		return
	}
	u.handingOver = true
	// a fault from here on still hands over: the new version is in place
	defer func() {
		if p := recover(); p != nil {
			logFault("handover", p)
			os.Exit(handoverExit)
		}
	}()
	u.log("handing over to the new version")
	u.stopAhead()
	// the Store's secret written before the new version writes its own
	u.unlocked(func() { waitTimeout(&u.secretWrites, 10*time.Second) })
	if len(u.queue) > 0 {
		u.saveQueue()
	}
	u.stats.save()
	for c := range u.clients {
		c.wmu.Lock()
		c.closed = true
		c.wmu.Unlock()
		c.close()
	}
	if u.server != nil {
		u.server.l.Close()
	}
	os.Remove(u.conf["socket"])
	os.Exit(handoverExit)
}

// followCurrent: the version current names, when another updater put it
// there, handed over to (on trial, as after an update). Locked.
func (u *updater) followCurrent(hereDir string) {
	target, err := filepath.EvalSymlinks(filepath.Join(u.conf["tool_root"], self, "current"))
	if err != nil || u.busy != nil || u.handingOver || target == hereDir {
		return
	}
	prev := hereDir
	if root, err := filepath.EvalSymlinks(filepath.Join(u.conf["tool_root"], self)); err == nil {
		if rel, err := filepath.Rel(root, hereDir); err == nil && regexp.MustCompile(`^versions/[^/]+$`).MatchString(rel) {
			prev = rel
		}
	}
	// without the trial a new version that does not come up is not put back: tried again next time
	if u.save(filepath.Join(u.conf["tool_root"], self, "trial-local"), "", false) && u.save(filepath.Join(u.conf["tool_root"], self, "trial"), prev+"\n", false) {
		u.handover()
	}
}

func (u *updater) reached() bool {
	any := false
	for _, d := range u.stored {
		rt := u.src[str(d, "id")]
		if rt != nil && rt.reader.isNetwork() {
			if rt.answered {
				return true
			}
			any = true
		}
	}
	return !any
}

// commitTrial: a version on trial is kept once it has done its job end to end. Locked.
func (u *updater) commitTrial(trial string) {
	local := filepath.Join(u.conf["tool_root"], self, "trial-local")
	needsCatalog := !exists(local)
	deadline := nowMs() + trialWaitMs
	fetched := func() bool { return !needsCatalog || (readLeaseOnline(u.conf) && u.reached()) }
	var builtin O
	for _, d := range u.stored {
		if truthy(d["builtin"]) {
			builtin = d
			break
		}
	}
	u.busy = O{"id": self, "phase": "check"}
	u.takeQueue()
	u.changed()
	go u.locked(func() {
		for {
			if !needsCatalog {
				u.scanUsb()
				for _, s := range u.usb {
					u.await(u.checkSource(str(s, "id"), nil))
				}
				break
			}
			if readLeaseOnline(u.conf) {
				u.await(u.checkSource(str(builtin, "id"), nil))
				if !fetched() {
					u.await(u.check(false, false, false))
				}
			}
			if fetched() || nowMs() >= deadline {
				break
			}
			u.unlocked(func() { time.Sleep(3 * time.Second) })
		}
		var deploy O
		conf := u.conf
		u.unlocked(func() { deploy = deployStatus(conf) })
		if fetched() && deploy != nil {
			os.Remove(trial)
			os.Remove(local)
			u.log(fmt.Sprintf("running %s: update committed", u.version))
			u.tokens.removeLegacy(u.log)
			// The inherited queue can run before the first status refresh.
			u.unit, u.recorder, u.canBatch = unitOf(deploy), str(deploy, "recorder"), canBatch(deploy)
			u.busy = nil
			u.next()
			return
		}
		reason := ""
		switch {
		case fetched():
			reason = "the deploy tool does not answer it"
		case !readLeaseOnline(u.conf):
			reason = "there was no internet to check it with"
		default:
			reason = fmt.Sprintf("it cannot fetch the catalog (%s)", jsStr(u.catalogError()))
		}
		u.log(fmt.Sprintf("%s not kept: %s", u.version, reason))
		os.Remove(filepath.Join(u.conf["state_dir"], "queue.json"))
		u.save(filepath.Join(u.conf["tool_root"], self, "trial-reason"), reason+"\n", false)
		os.Exit(1)
	})
}

// run: the daemon. Locked.
func (u *updater) run() error {
	// the download and build folders an earlier run left, listed before this
	// run can make its own: the clean-up below runs alongside its first check
	downloads := u.fetcher.leftovers()
	builds := leftBuilds(u.conf, []string{u.scratch.dir()})
	if len(builds) > 0 {
		killBuilds(u.conf)
	}
	if err := u.serve(); err != nil {
		return err
	}
	go u.locked(func() {
		u.retireUids()
		for _, d := range downloads {
			u.fetcher.retire(d, nil)
		}
		u.unlocked(func() {
			for _, b := range builds {
				removeBuild(b)
			}
		})
	})
	if err := exec.Command("rm", "-rf", filepath.Join(u.conf["state_dir"], "verified"), filepath.Join(u.scratch.dir(), "verified")).Run(); err != nil {
		u.log(fmt.Sprintf("state/verified not removed: %s; the next start retries", err.Error()))
	}
	u.running = true
	u.writeSecrets()
	// a version before this one may still finish writing its own secret as it hands over
	for _, d := range []time.Duration{2 * time.Second, 5 * time.Second} {
		u.after(d, func() {
			for _, uid := range u.storeSecretUs {
				if u.storeSecretOther(uid) {
					u.writeSecrets()
					return
				}
			}
		})
	}
	u.web.apply(u.webEnabled)
	u.syncWebURL()
	trial := filepath.Join(u.conf["tool_root"], self, "trial")
	if exists(trial) {
		u.commitTrial(trial)
	} else {
		os.Remove(filepath.Join(u.conf["tool_root"], self, "trial-local"))
		os.Remove(filepath.Join(u.conf["state_dir"], "queue.json"))
		u.log("running " + u.version)
		u.tokens.removeLegacy(u.log)
	}
	rolledBack := filepath.Join(u.conf["tool_root"], self, "rolled-back")
	why := filepath.Join(u.conf["tool_root"], self, "trial-reason")
	if b, err := os.ReadFile(rolledBack); err == nil {
		failed := strings.TrimSpace(string(b))
		if w, err := os.ReadFile(why); err == nil {
			u.errors[self] = fmt.Sprintf("%s not kept: %s; %s kept", failed, strings.TrimSpace(string(w)), u.version)
		} else {
			u.errors[self] = fmt.Sprintf("%s did not start; %s kept", failed, u.version)
		}
		u.statsFailed(self, u.statsRepo(self), u.errors[self], true)
		os.Remove(rolledBack)
	}
	os.Remove(why)
	u.bootRefreshStart()
	wasOnline := readLeaseOnline(u.conf)
	firstDue := true
	first, _ := strconv.ParseFloat(u.conf["first_check_s"], 64)
	u.after(time.Duration(first*1000)*time.Millisecond, func() {
		firstDue = false
		u.check(true, false, false)
	})
	every := func(d time.Duration, f func()) {
		if d <= 0 {
			return
		}
		go func() {
			t := time.NewTicker(d)
			for range t.C {
				u.locked(f)
			}
		}()
	}
	interval, _ := strconv.ParseFloat(u.conf["check_interval_s"], 64)
	every(time.Duration(interval*1000)*time.Millisecond, func() { u.check(true, true, false) })
	u.armStoreTrial()
	poll, _ := strconv.ParseFloat(u.conf["usb_poll_s"], 64)
	if poll <= 0 {
		poll = 5
	}
	every(time.Duration(poll*1000)*time.Millisecond, func() {
		u.scanUsb()
		u.scanTokens()
		u.watchPlaced()
		u.watchInstalled()
		if u.uidsPending {
			u.checkUids()
		}
	})
	hereDir, _ := filepath.EvalSymlinks(versionDir())
	every(15*time.Second, func() {
		online := readLeaseOnline(u.conf)
		if online != wasOnline {
			wasOnline = online
			u.changed()
			if online && !firstDue {
				u.check(true, false, false)
			}
		}
		if u.storeSecretsStale() {
			u.writeSecrets()
		}
		u.watchLost()
		u.followCurrent(hereDir)
	})
	up, _ := strconv.ParseFloat(u.conf["uplink_poll_s"], 64)
	if up <= 0 {
		up = 2
	}
	every(time.Duration(up*1000)*time.Millisecond, func() {
		if len(u.clients) > 0 && u.readUplink() {
			u.uplinkChanged()
		}
	})
	every(storageSampleS*time.Second, u.sampleWear)
	return nil
}
