package main

// Recovery of a single, superseded BMW installation on iDrive 7. Only
// the boot service moves files. The phone page can preview and queue it.
import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"
)

const recoveryDir = "/var/opt/mgu-updater/uid-recovery"
const pendingHome = recoveryDir + "/pending.json"
const oap = "/var/opt/public/oap"
const manager = oap + "/oap_12201"

var recoveryLock sync.Mutex
var errChangedHome = errors.New("The app or its files changed. Check the home again.")
var errUnknownHome = errors.New("Cannot verify a complete BMW installation under both UIDs.")
var errBusyHome = errors.New("The home is in use or a process could not be checked.")

type homePlan struct {
	UID    int
	App    string
	Active int
	Home   string
	Boot   string
	Trees  []homeTree
}
type homeTree struct {
	Path   string
	Digest string
	Owned  []string
}

func (p homePlan) key() string {
	return fmt.Sprintf("%x", sha256.Sum256([]byte(toJSON(p))))
}

func missing(path string) bool {
	_, err := os.Lstat(path)
	return os.IsNotExist(err)
}

func realDir(path string) bool {
	st, err := os.Lstat(path)
	return err == nil && st.IsDir()
}

func stockPackage(home string, uid int) (string, error) {
	for _, path := range []string{home, home + "/source", home + "/source/package.json"} {
		st, err := os.Lstat(path)
		if err != nil || st.Mode()&os.ModeSymlink != 0 || st.Mode().Perm()&0022 != 0 {
			return "", errUnknownHome
		}
		stat := st.Sys().(*syscall.Stat_t)
		if stat.Uid != 12201 || int(stat.Gid) != uid {
			return "", errUnknownHome
		}
	}
	pkg, err := readAppJSON(home + "/source/package.json")
	id := str(obj(pkg), "name")
	if err != nil || !isID(id) || !isSemver(obj(pkg)["version"]) || obj(pkg)["mguLocalOnly"] != nil ||
		!missing(home+"/source_tmp") || !realDir(home+"/data") || !realDir(home+"/security") || !realDir(home+"/kvs") {
		return "", errUnknownHome
	}
	entry := str(obj(pkg), "main")
	if !filepath.IsLocal(entry) {
		return "", errUnknownHome
	}
	source, err := os.OpenRoot(home + "/source")
	if err != nil {
		return "", errUnknownHome
	}
	defer func() { _ = source.Close() }()
	main, err := source.Lstat(entry)
	if err != nil || !main.Mode().IsRegular() || main.Size() == 0 || main.Sys().(*syscall.Stat_t).Uid != 12201 {
		return "", errUnknownHome
	}
	return id, nil
}

func homeClaims(dir string, uid int, id string) (int, error) {
	invalid := errors.New("An app registration is missing, unreadable or conflicts with this home.")
	entries, err := os.ReadDir(dir)
	if err != nil {
		return 0, invalid
	}
	claims := map[int]int{}
	active := 0
	for _, e := range entries {
		if !strings.HasSuffix(e.Name(), ".json") {
			return 0, invalid
		}
		v, err := readAppJSON(filepath.Join(dir, e.Name()))
		n, ok := obj(v)["userId"].(float64)
		if err != nil || !ok || !isIDNum(n) || int(n) == uid {
			return 0, invalid
		}
		claims[int(n)]++
		if e.Name() == id+".json" {
			if obj(obj(v)["provisioningCache"]) == nil {
				return 0, errUnknownHome
			}
			active = int(n)
		}
	}
	if active == 0 || claims[active] != 1 {
		return 0, invalid
	}
	return active, nil
}

func (p homePlan) verify() error {
	base, err := readJSONObj("/usr/lib/oap-mainapp/config/base.json")
	pool := obj(base["usableUidsAndGids"])
	if err != nil || pool["min"] != float64(12203) || pool["max"] != float64(12450) ||
		p.UID < 12203 || p.UID > 12450 || p.Active < 12203 || p.Active > 12450 || !isID(p.App) {
		return errUnknownHome
	}
	active, err := homeClaims(manager+"/data/apps", p.UID, p.App)
	if err != nil {
		return err
	}
	if active != p.Active {
		return errChangedHome
	}
	id, err := stockPackage(oap+"/oap_"+strconv.Itoa(active), active)
	if err != nil || id != p.App {
		return errUnknownHome
	}
	state, err := readJSONObj("/var/opt/mgu-deploy/state.json")
	custom, e := readJSONObj(manager + "/data/custom_apps.json")
	uid := strconv.Itoa(p.UID)
	if err != nil || e != nil || custom[id] != nil || obj(state["apps"]) == nil || obj(state["apps"])[id] != nil ||
		state["inflight"] != nil || obj(state["homes_kept"])[uid] != nil || obj(state["homes_moving"])[uid] != nil ||
		!missing(manager+"/data/.mgu-update-"+id) {
		return errors.New("Store data or a pending update needs this home.")
	}
	mapping, err := os.ReadFile(manager + "/security/uids.txt")
	if err != nil {
		return errUnknownHome
	}
	found := false
	for _, line := range strings.Split(strings.TrimSpace(string(mapping)), "\n") {
		key, name, ok := strings.Cut(line, "=")
		if !ok || !digitsRe.MatchString(key) || key == uid || (key == strconv.Itoa(active)) != (name == id) {
			return errUnknownHome
		}
		if name == id {
			found = true
		}
	}
	if !found {
		return errUnknownHome
	}
	return nil
}

// The inode count includes the encrypted copies in every driver profile.
// Any unexplained inode keeps the UID reserved.
func quotaInodes(uid int) (int, error) {
	out, err := exec.Command("repquota", "/var/opt").Output()
	if err != nil || !strings.Contains(string(out), "File limits") {
		return 0, errors.New("Cannot read app quotas.")
	}
	for _, line := range strings.Split(string(out), "\n") {
		f := strings.Fields(line)
		if len(f) > 0 && f[0] == "#"+strconv.Itoa(uid) {
			if len(f) != 8 || f[1] != "--" {
				return 0, errors.New("Unrecognized quota record.")
			}
			return strconv.Atoi(f[5])
		}
	}
	return -1, nil
}

func homePaths(uid int) ([]string, error) {
	unavailable := errors.New("The encrypted app or driver profile storage is unavailable.")
	mounts, err := os.ReadFile("/proc/mounts")
	if err != nil {
		return nil, unavailable
	}
	for _, root := range []string{"/var/opt/public", "/var/opt/personal"} {
		if !strings.Contains(string(mounts), " "+root+" ecryptfs ") {
			return nil, unavailable
		}
	}
	profiles, err := os.ReadDir("/var/opt/personal")
	if err != nil || len(profiles) == 0 {
		return nil, unavailable
	}
	var paths []string
	suffix := "/oap_" + strconv.Itoa(uid)
	for _, profile := range profiles {
		dir := "/var/opt/personal/" + profile.Name() + "/oap"
		if !profile.IsDir() || !utf8.ValidString(profile.Name()) || !realDir(dir) {
			return nil, unavailable
		}
		if !missing(dir + suffix) {
			paths = append(paths, dir+suffix)
		}
	}
	paths = append(paths, oap+suffix)
	for _, line := range strings.Split(string(mounts), "\n") {
		f := strings.Fields(line)
		if len(f) > 1 && strings.Contains(f[1], "/oap/") {
			return nil, unavailable
		}
	}
	return paths, nil
}

// The archive is the original tree on the same encrypted volume. Only
// ownership of the quota-bearing entries changes. The private manifest
// records the original owner of those entries.
func scanHome(path string, uid int, now time.Time, archived bool) (homeTree, error) {
	tree := homeTree{Path: path}
	if !realDir(path) {
		return tree, errUnknownHome
	}
	hash := sha256.New()
	var dev uint64
	count := 0
	err := filepath.Walk(path, func(file string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		count++
		st := info.Sys().(*syscall.Stat_t)
		if file == path {
			dev = uint64(st.Dev)
		}
		rel := strings.TrimPrefix(file, path)
		mode := info.Mode()
		owner := int(st.Uid)
		// A partially archived tree has its original owners in the durable plan.
		if archived && owner == 0 {
			owner = uid
		}
		if count > 20000 || !utf8.ValidString(rel) || uint64(st.Dev) != dev ||
			(owner != 12201 && owner != uid) || (int(st.Gid) != 12201 && int(st.Gid) != uid) ||
			(!info.IsDir() && (st.Nlink != 1 || !mode.IsRegular() && !(owner == 12201 && mode&os.ModeSymlink != 0))) ||
			mode&os.ModeSetuid != 0 || mode&os.ModeSetgid != 0 && !info.IsDir() {
			return errUnknownHome
		}
		if now.Sub(info.ModTime()) < 24*time.Hour {
			return errors.New("Files in this home changed within the last day.")
		}
		if int(st.Uid) == uid {
			tree.Owned = append(tree.Owned, rel)
		}
		fmt.Fprintf(hash, "%q %d %d %d %d %d %d\n", rel, st.Ino, info.Size(), info.ModTime().UnixNano(), mode, owner, st.Gid)
		return nil
	})
	tree.Digest = fmt.Sprintf("%x", hash.Sum(nil))
	return tree, err
}

func previewHome(uid int) (homePlan, error) {
	p := homePlan{UID: uid, Boot: bootID(nil), Home: oap + "/oap_" + strconv.Itoa(uid)}
	if p.Boot == "" || uid < 12203 || uid > 12450 {
		return p, errUnknownHome
	}
	paths, err := homePaths(uid)
	if err != nil {
		return p, err
	}
	p.App, err = stockPackage(p.Home, uid)
	if err != nil {
		return p, err
	}
	p.Active, err = homeClaims(manager+"/data/apps", uid, p.App)
	if err != nil {
		return p, err
	}
	if err = p.verify(); err != nil {
		return p, err
	}
	owned := 0
	for _, path := range paths {
		tree, err := scanHome(path, uid, time.Now(), false)
		if err != nil {
			return p, err
		}
		p.Trees = append(p.Trees, tree)
		owned += len(tree.Owned)
	}
	if n, err := quotaInodes(uid); err != nil || owned == 0 || n != owned {
		return p, errors.New("Quota usage does not match the files in this home and its profiles.")
	}
	return p, p.idle(false)
}

func (p homePlan) idle(boot bool) error {
	procs, err := os.ReadDir("/proc")
	if err != nil {
		return errBusyHome
	}
	for _, pid := range procs {
		if !digitsRe.MatchString(pid.Name()) {
			continue
		}
		dir := "/proc/" + pid.Name()
		if p.usesHome(dir, boot) && !missing(dir) {
			return errBusyHome
		}
	}
	return nil
}

func (p homePlan) usesHome(dir string, boot bool) bool {
	status, err := os.ReadFile(dir + "/status")
	if err != nil {
		return true
	}
	for _, line := range strings.Split(string(status), "\n") {
		fields := strings.Fields(line)
		if len(fields) > 1 && (fields[0] == "Uid:" || fields[0] == "Gid:" || fields[0] == "Groups:") &&
			contains(fields[1:], strconv.Itoa(p.UID)) {
			return true
		}
	}
	cmd, err := os.ReadFile(dir + "/cmdline")
	if err != nil || strings.Contains(string(cmd), "/AppManagement/AppManagement") ||
		boot && (strings.Contains(string(cmd), "/oap-mainapp/src/main") || strings.Contains(string(cmd), "/oapcontroller")) {
		return true
	}
	maps, err := os.ReadFile(dir + "/maps")
	if err != nil {
		return true
	}
	fds, err := os.ReadDir(dir + "/fd")
	if err != nil {
		return true
	}
	links := []string{"/cwd", "/root", "/exe"}
	for _, fd := range fds {
		links = append(links, "/fd/"+fd.Name())
	}
	needle := "/oap_" + strconv.Itoa(p.UID)
	if strings.Contains(string(maps), needle) {
		return true
	}
	for _, link := range links {
		target, err := os.Readlink(dir + link)
		if err != nil && !os.IsNotExist(err) || strings.Contains(target, needle) {
			return true
		}
	}
	return false
}

func syncFolder(dir string) error {
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer closeRead(d)
	return d.Sync()
}

func savePlan(path string, p homePlan) error {
	b, err := json.Marshal(p)
	if err != nil {
		return err
	}
	if err = writePrivate(path, b, true); err != nil {
		return err
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != string(b) {
		return errChangedHome
	}
	return syncFolder(filepath.Dir(path))
}

func (p homePlan) vault(t homeTree) string {
	return filepath.Dir(t.Path) + "/.mgu-archive-" + strconv.Itoa(p.UID) + "-" + p.key()[:16]
}

func (p homePlan) archive(t homeTree) error {
	vault := p.vault(t)
	if missing(vault) {
		if err := os.Mkdir(vault, 0700); err != nil {
			return err
		}
	}
	st, err := os.Lstat(vault)
	if err != nil || !st.IsDir() || st.Mode().Perm() != 0700 || st.Sys().(*syscall.Stat_t).Uid != 0 {
		return errChangedHome
	}
	target := vault + "/home"
	if missing(target) {
		current, err := scanHome(t.Path, p.UID, time.Now(), false)
		if err != nil || current.Digest != t.Digest {
			return errChangedHome
		}
		if err = savePlan(vault+"/owners.json", p); err != nil {
			return err
		}
		if err = os.Rename(t.Path, target); err != nil {
			return err
		}
	} else if !missing(t.Path) || !realDir(target) {
		return errChangedHome
	}
	if err = syncFolder(vault); err != nil {
		return err
	}
	if err = syncFolder(filepath.Dir(vault)); err != nil {
		return err
	}
	// A power cut after a rename leaves the original tree and its owner
	// list together. Repeating an ownership change is safe in the vault.
	for _, rel := range t.Owned {
		file := target + rel
		st, err := os.Lstat(file)
		if err != nil || (!st.IsDir() && !st.Mode().IsRegular()) {
			return errChangedHome
		}
		owner := int(st.Sys().(*syscall.Stat_t).Uid)
		if owner == 0 {
			continue
		}
		if owner != p.UID {
			return errChangedHome
		}
		if err = os.Lchown(file, 0, -1); err != nil {
			return err
		}
	}
	return nil
}

func (p homePlan) recover() error {
	if err := p.verify(); err != nil {
		return err
	}
	if len(p.Trees) == 0 || p.Home != oap+"/oap_"+strconv.Itoa(p.UID) {
		return errChangedHome
	}
	paths, err := homePaths(p.UID)
	if err != nil {
		return err
	}
	for _, path := range paths {
		found := false
		for _, tree := range p.Trees {
			if tree.Path == path {
				found = true
			}
		}
		if !found {
			return errChangedHome
		}
	}
	owned := 0
	for _, t := range p.Trees {
		path := t.Path
		vault := p.vault(t)
		archived := !missing(vault + "/home")
		if archived {
			var saved homePlan
			data, e := os.ReadFile(vault + "/owners.json")
			if e != nil || json.Unmarshal(data, &saved) != nil || saved.key() != p.key() || !missing(path) {
				return errChangedHome
			}
			path = vault + "/home"
		} else if path == p.Home {
			if id, err := stockPackage(path, p.UID); err != nil || id != p.App {
				return errChangedHome
			}
		}
		now, err := scanHome(path, p.UID, time.Now(), archived)
		if err != nil || now.Digest != t.Digest {
			return errChangedHome
		}
		owned += len(now.Owned)
	}
	if n, err := quotaInodes(p.UID); err != nil || max(n, 0) != owned {
		return errChangedHome
	}
	if err = p.idle(true); err != nil {
		return err
	}
	for _, t := range p.Trees {
		if err = p.archive(t); err != nil {
			return err
		}
	}
	if n, err := quotaInodes(p.UID); err != nil || n > 0 {
		return errors.New("Files still hold this UID. Quota kept.")
	}
	if err = p.verify(); err != nil {
		return err
	}
	if err = exec.Command("setquota", "-u", strconv.Itoa(p.UID), "0", "0", "0", "0", "/var/opt").Run(); err != nil {
		return err
	}
	if n, err := quotaInodes(p.UID); err != nil || n != -1 {
		return errors.New("Quota release could not be verified.")
	}
	return nil
}

func recoverHomeMain() int {
	var p homePlan
	data, err := os.ReadFile(pendingHome)
	if err != nil || json.Unmarshal(data, &p) != nil || bootID(nil) == "" || p.Boot == "" || p.Boot == bootID(nil) {
		return 1
	}
	if err = finishRecovery(recoveryDir, p, p.recover()); err != nil {
		return 1
	}
	return 0
}

func (p homePlan) started() bool {
	for _, t := range p.Trees {
		if !missing(p.vault(t) + "/home") {
			return true
		}
	}
	return false
}

func finishRecovery(dir string, p homePlan, failure error) error {
	result := fmt.Sprintf("Archived %s and released UID %d.", p.App, p.UID)
	if failure != nil {
		result = fmt.Sprintf("Could not release UID %d. %s", p.UID, failure)
	}
	if err := writeDurable(dir+"/result", result); err != nil {
		return err
	}
	// After the first rename, only the saved plan can find every copy.
	if failure != nil && p.started() {
		return nil
	}
	if err := os.Rename(dir+"/pending.json", dir+"/last.json"); err != nil {
		return err
	}
	return syncFolder(dir)
}

// The service finishes before the updater starts. Safe mode or a timeout
// can leave a request from an earlier boot waiting for another start.
func pendingRequest(file string, req O) (O, error) {
	var p homePlan
	b, err := os.ReadFile(file)
	if err != nil || json.Unmarshal(b, &p) != nil {
		return nil, errChangedHome
	}
	key := p.key()
	result := O{"type": "homes"}
	if req["op"] == "home-cancel" {
		if req["key"] != key {
			return nil, errChangedHome
		}
		if err = os.Remove(file); err != nil {
			return nil, err
		}
		return result, syncFolder(filepath.Dir(file))
	}
	result["key"] = key
	note := fmt.Sprintf("%s (UID %d) will be checked at the next restart.", p.App, p.UID)
	if p.started() {
		note += " Archiving started. Canceling stops retries and leaves archived files in place."
	}
	result["pending"] = note
	return result, nil
}

func homeRequest(req O, uids any) (O, error) {
	if !recoveryLock.TryLock() {
		return nil, errBusyHome
	}
	defer recoveryLock.Unlock()
	result := O{"type": "homes"}
	if !missing(pendingHome) {
		return pendingRequest(pendingHome, req)
	}
	if req["op"] == "home-list" {
		if text, err := os.ReadFile(recoveryDir + "/result"); err == nil {
			result["result"] = string(text)
		}
		var held []O
		for _, v := range arr(obj(uids)["held"]) {
			h := obj(v)
			if h["ours"] == true {
				continue
			}
			name := str(h, "id")
			if !isID(name) {
				name = "Unknown app"
			}
			if h["temporary"] == true {
				name += " (incomplete)"
			}
			held = append(held, O{"uid": h["uid"], "name": name})
		}
		result["held"] = held
		result["available"] = obj(uids) != nil
		return result, nil
	}
	uid, err := strconv.Atoi(str(req, "uid"))
	if err != nil {
		return nil, errChangedHome
	}
	p, err := previewHome(uid)
	if err != nil {
		return nil, err
	}
	if req["op"] == "home-preview" {
		result["key"] = p.key()
		profiles := ""
		if n := len(p.Trees) - 1; n == 1 {
			profiles = ", including data from one driver profile"
		} else if n > 1 {
			profiles = fmt.Sprintf(", including data from %d driver profiles", n)
		}
		result["preview"] = fmt.Sprintf("Keep %s on UID %d. Archive the old files on the head unit%s, then release UID %d.", p.App, p.Active, profiles, uid)
		return result, nil
	}
	if req["op"] != "home-queue" || req["key"] != p.key() {
		return nil, errChangedHome
	}
	if err = mkdirPrivate(recoveryDir); err != nil {
		return nil, err
	}
	return result, savePlan(pendingHome, p)
}

func (u *updater) homes(req O, reply replyFn) any {
	uids := u.appUIDs
	go func() {
		defer logPanic("homes")
		out, err := homeRequest(req, uids)
		if err != nil {
			out = O{"type": "error", "op": req["op"], "error": err.Error()}
		}
		u.locked(func() { reply(out) })
	}()
	return answeredLater
}
