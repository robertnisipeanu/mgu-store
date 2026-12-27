package main

import (
	"bufio"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeCar is the car's D-Bus wpa_supplicant with one station interface:
// networks as wpa_supplicant keeps them (quoted strings, hex SSIDs), a
// scan list, and an association to the best enabled network in range whose
// password is right, made when the interface is looked at.
type fakeCar struct {
	mu           sync.Mutex
	iface        string
	path         objPath
	has          bool
	disabled     bool // interface_disabled
	nets         map[objPath]map[string]string
	next         int
	current      objPath
	disconnected bool
	bss          []fakeBSS
	calls        []string
	scans        []string // each Scan's arguments
	state        string
	groups       map[string]fakeGroup // the P2P group interfaces, by name
	refuse       string               // a network property Set refuses
	autoStart    []string             // calls sent without NO_AUTO_START
	slowGet      time.Duration        // a BSS's Frequency answers this late
	bssAge       map[int]uint32       // optional Age property per BSS index
	owner        string               // the supplicant's unique bus name
	restartOnTag bool
	failEnabled  int         // fail the nth Enabled write
	starting     bool        // systemd: the unit's start-up is not over
	handshake    bool        // a network in range with another password stays in its 4-way handshake
	signals      []dbusProps // property changes not sent yet, to connections subscribed to the interface's path
	refuseMatch  bool        // AddMatch answers with an error
	// connman's P2P technology: "on", "starting" (Powered reads true, its
	// groups are not up), "off", "absent", "busy" (connman does not answer),
	// "" no connman on the bus. Powered is signalled when "on" comes or goes.
	p2p string
}

// fakeGroup is a P2P group interface of the car's supplicant.
type fakeGroup struct {
	path objPath
	freq uint16
}

type fakeBSS struct {
	ssid   string
	signal int16
	psk    string // "" open
	freq   uint16 // MHz; 0: not reported (2437 for a freq_list)
}

func (f *fakeCar) bssPath(i int) objPath { return objPath(fmt.Sprintf("%s/BSSs/%d", f.path, i)) }

// associate joins the best enabled network in range, as the supplicant's
// scans would, or leaves the current one when it is gone or disabled.
func (f *fakeCar) associate() {
	if f.current != "" {
		if n, ok := f.nets[f.current]; !ok || n["disabled"] == "1" || f.inRange(n) < 0 {
			f.current = ""
		}
	}
	if f.current != "" || f.disconnected {
		f.setState()
		return
	}
	var ids []objPath
	for p := range f.nets {
		ids = append(ids, p)
	}
	sort.Slice(ids, func(i, j int) bool { return prio(f.nets[ids[i]]) > prio(f.nets[ids[j]]) })
	for _, p := range ids {
		if n := f.nets[p]; n["disabled"] != "1" && f.inRange(n) >= 0 {
			f.current = p
			break
		}
	}
	f.setState()
}

func prio(n map[string]string) int {
	var v int
	fmt.Sscan(n["priority"], &v)
	return v
}

func (f *fakeCar) setState() {
	was := f.state
	defer func() {
		if f.state != was {
			f.signals = append(f.signals, dbusProps{{"State", dbusVariant{"s", f.state}}})
		}
	}()
	enabled := false
	for _, n := range f.nets {
		enabled = enabled || n["disabled"] != "1"
	}
	switch {
	case f.disabled:
		f.state = "interface_disabled"
	case f.current != "":
		f.state = "completed"
	case f.handshake && f.passwordRefused():
		f.state = "4way_handshake"
	case enabled && !f.disconnected:
		f.state = "scanning"
	default:
		f.state = "disconnected"
	}
}

// passwordRefused: an enabled network is in range with another password.
func (f *fakeCar) passwordRefused() bool {
	for _, n := range f.nets {
		ssid, _ := hex.DecodeString(n["ssid"])
		for _, b := range f.bss {
			if n["disabled"] != "1" && b.ssid == string(ssid) && b.psk != "" && n["psk"] != `"`+b.psk+`"` {
				return true
			}
		}
	}
	return false
}

// inRange is the BSS the network can join (its name, and the right
// password or none), -1 none.
func (f *fakeCar) inRange(n map[string]string) int {
	ssid, _ := hex.DecodeString(n["ssid"])
	for i, b := range f.bss {
		if b.ssid != string(ssid) {
			continue
		}
		if fl := n["freq_list"]; fl != "" {
			freq := b.freq
			if freq == 0 {
				freq = 2437
			}
			if !slices.Contains(strings.Fields(fl), fmt.Sprint(freq)) {
				continue
			}
		}
		if b.psk == "" && n["key_mgmt"] == "NONE" || b.psk != "" && n["psk"] == `"`+b.psk+`"` {
			return i
		}
	}
	return -1
}

func (f *fakeCar) netPaths() []objPath {
	var out []objPath
	for p := range f.nets {
		out = append(out, p)
	}
	sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
	return out
}

// add puts a network in, as AddNetwork does: disabled unless the
// properties say otherwise.
func (f *fakeCar) add(props map[string]any) objPath {
	n := map[string]string{"disabled": "1"}
	for k, v := range props {
		switch x := v.(dbusVariant).val.(type) {
		case []byte:
			n[k] = hex.EncodeToString(x)
		case string:
			if k == "key_mgmt" || k == "scan_freq" || k == "freq_list" {
				n[k] = x
			} else {
				n[k] = `"` + x + `"`
			}
		default:
			n[k] = fmt.Sprint(x)
		}
	}
	f.next++
	p := objPath(fmt.Sprintf("%s/Networks/%d", f.path, f.next))
	f.nets[p] = n
	return p
}

func (f *fakeCar) reply(m dbusMsg) (string, string, []any) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, m.member)
	// the bus itself and systemd: calls that can't start the supplicant
	switch {
	case m.iface == "org.freedesktop.DBus" && m.member == "GetNameOwner":
		if f.owner == "" {
			return "org.freedesktop.DBus.Error.NameHasNoOwner", "", nil
		}
		return "", "s", []any{f.owner}
	case m.path == "/org/freedesktop/systemd1":
		if m.member != "Get" || m.body[1] != "FinishTimestampMonotonic" {
			return "org.freedesktop.DBus.Error.UnknownMethod", "", nil
		}
		done := uint64(12345678)
		if f.starting {
			done = 0
		}
		return "", "v", []any{dbusVariant{"t", done}}
	}
	if strings.HasPrefix(string(m.path), "/net/connman") {
		if m.flags&dbusNoAutoStart == 0 {
			f.autoStart = append(f.autoStart, "connman "+m.member)
		}
		switch {
		case f.p2p == "":
			return "org.freedesktop.DBus.Error.ServiceUnknown", "", nil
		case f.p2p == "absent":
			return "org.freedesktop.DBus.Error.UnknownObject", "", nil
		case m.path != "/net/connman/technology/p2p" || m.iface != connmanDBus+".Technology" || m.member != "GetProperties":
			return "org.freedesktop.DBus.Error.UnknownMethod", "", nil
		}
		return "", "a{sv}", []any{dbusProps{{"Powered", dbusVariant{"b", f.p2p == "on" || f.p2p == "starting"}}, {"Type", dbusVariant{"s", "p2p"}}}}
	}
	if strings.HasPrefix(m.dest, ":") && m.dest != f.owner {
		return "org.freedesktop.DBus.Error.ServiceUnknown", "", nil
	}
	if m.flags&dbusNoAutoStart == 0 {
		f.autoStart = append(f.autoStart, m.member)
	}
	unknown := func() (string, string, []any) { return "org.freedesktop.DBus.Error.UnknownObject", "", nil }
	switch m.member {
	case "GetInterface":
		if g, ok := f.groups[m.body[0].(string)]; ok {
			return "", "o", []any{g.path}
		}
		if !f.has || m.body[0] != f.iface {
			return wpaDBus + ".InterfaceUnknown", "", nil
		}
		return "", "o", []any{f.path}
	case "GetAll":
		switch {
		case m.path == f.path && f.has:
			f.associate()
			cur, bss := objPath("/"), objPath("/")
			if f.current != "" {
				cur, bss = f.current, f.bssPath(f.inRange(f.nets[f.current]))
			}
			var bsss []objPath
			for i := range f.bss {
				bsss = append(bsss, f.bssPath(i))
			}
			return "", "a{sv}", []any{dbusProps{
				{"State", dbusVariant{"s", f.state}},
				{"Networks", dbusVariant{"ao", f.netPaths()}},
				{"CurrentNetwork", dbusVariant{"o", cur}},
				{"CurrentBSS", dbusVariant{"o", bss}},
				{"BSSs", dbusVariant{"ao", bsss}},
			}}
		case f.nets[m.path] != nil:
			var props dbusProps
			for k, v := range f.nets[m.path] {
				props = append(props, dbusProp{k, dbusVariant{"s", v}})
			}
			if f.restartOnTag {
				f.owner, f.restartOnTag = ":1.99", false
				f.nets[m.path] = map[string]string{"disabled": "1"}
			}
			return "", "a{sv}", []any{dbusProps{
				{"Properties", dbusVariant{"a{sv}", props}},
				{"Enabled", dbusVariant{"b", f.nets[m.path]["disabled"] != "1"}},
			}}
		}
		for i, b := range f.bss {
			if m.path == f.bssPath(i) {
				props := dbusProps{
					{"SSID", dbusVariant{"ay", []byte(b.ssid)}},
					{"Signal", dbusVariant{"n", b.signal}},
					{"Privacy", dbusVariant{"b", b.psk != ""}},
				}
				if b.freq != 0 {
					props = append(props, dbusProp{"Frequency", dbusVariant{"q", b.freq}})
				}
				if age, ok := f.bssAge[i]; ok {
					props = append(props, dbusProp{"Age", dbusVariant{"u", age}})
				}
				return "", "a{sv}", []any{props}
			}
		}
		return unknown()
	case "Set":
		n := f.nets[m.path]
		if n == nil {
			return unknown()
		}
		if m.body[1] == "Enabled" {
			if f.failEnabled > 0 {
				f.failEnabled--
				if f.failEnabled == 0 {
					return wpaDBus + ".InvalidArgs", "", nil
				}
			}
			n["disabled"] = map[bool]string{true: "0", false: "1"}[m.body[2].(dbusVariant).val == true]
		}
		if m.body[1] == "Properties" {
			for k, v := range m.body[2].(dbusVariant).val.(map[string]any) {
				if k == f.refuse {
					return wpaDBus + ".InvalidArgs", "", nil
				}
				n[k] = v.(dbusVariant).val.(string)
			}
		}
		return "", "", nil
	case "Get":
		for _, g := range f.groups {
			switch {
			case m.path == g.path && m.body[0] == wpaDBusP2P && m.body[1] == "Group":
				return "", "v", []any{dbusVariant{"o", g.path + "/Groups/1"}}
			case m.path == g.path+"/Groups/1" && m.body[0] == wpaDBusGroup && m.body[1] == "Frequency":
				return "", "v", []any{dbusVariant{"q", g.freq}}
			}
		}
		return unknown()
	case "AddNetwork":
		if _, ok := m.body[0].(map[string]any)[f.refuse]; ok {
			return wpaDBus + ".InvalidArgs", "", nil
		}
		return "", "o", []any{f.add(m.body[0].(map[string]any))}
	case "RemoveNetwork":
		p := m.body[0].(objPath)
		if f.nets[p] == nil {
			return wpaDBus + ".NetworkUnknown", "", nil
		}
		delete(f.nets, p)
		return "", "", nil
	case "SelectNetwork":
		p := m.body[0].(objPath)
		if f.nets[p] == nil {
			return wpaDBus + ".NetworkUnknown", "", nil
		}
		for q, n := range f.nets {
			n["disabled"] = map[bool]string{true: "0", false: "1"}[q == p]
		}
		f.current, f.disconnected = "", false
		return "", "", nil
	case "Reassociate":
		f.disconnected = false
		return "", "", nil
	case "Disconnect":
		f.current, f.disconnected = "", true
		return "", "", nil
	case "Scan":
		if m.path != f.path || !f.has {
			return unknown()
		}
		f.scans = append(f.scans, fmt.Sprint(m.body))
		return "", "", nil
	}
	return "org.freedesktop.DBus.Error.UnknownMethod", "", nil
}

// serve answers calls on the fake system bus socket.
func (f *fakeCar) serve(t *testing.T) {
	t.Helper()
	sock := filepath.Join(t.TempDir(), "bus")
	l, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	old := systemBusSocket
	systemBusSocket = sock
	t.Cleanup(func() { systemBusSocket = old })
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go f.conn(c)
		}
	}()
}

func (f *fakeCar) conn(c net.Conn) {
	defer c.Close()
	r := bufio.NewReader(c)
	r.ReadByte()
	r.ReadString('\n')
	c.Write([]byte("OK 0123456789abcdef0123456789abcdef\r\n"))
	r.ReadString('\n')
	var serial uint32 = 100
	matched := false
	p2pMatched, p2pOn := false, false // subscribed to connman's P2P; Powered as last signalled
	for {
		m, err := dbusRead(r)
		if err != nil {
			return
		}
		serial++
		switch m.member {
		case "Hello":
			c.Write(fakeReply(serial, m.serial, "", "s", ":1.42"))
			continue
		case "AddMatch":
			f.mu.Lock()
			refuse := f.refuseMatch
			rule, _ := m.body[0].(string)
			if strings.Contains(rule, wpaDBus) {
				f.calls = append(f.calls, m.member)
			}
			matched = matched || !refuse && strings.Contains(rule, "path='"+string(f.path)+"'")
			if !refuse && strings.Contains(rule, "path='"+connmanP2PPath+"'") {
				p2pMatched, p2pOn = true, f.p2p == "on"
			}
			f.mu.Unlock()
			if refuse {
				c.Write(fakeReply(serial, m.serial, "org.freedesktop.DBus.Error.AccessDenied", "s", "refused"))
			} else {
				c.Write(fakeReply(serial, m.serial, "", ""))
			}
			continue
		}
		errName, sig, vals := f.reply(m)
		f.mu.Lock()
		if matched {
			for _, props := range f.signals {
				serial++
				b, _ := dbusMessage(serial, "", f.path, "org.freedesktop.DBus.Properties", "PropertiesChanged", "sa{sv}", []any{wpaDBusIface, props})
				b[1] = dbusSignal
				c.Write(b)
			}
			f.signals = nil
		}
		if on := f.p2p == "on"; p2pMatched && on != p2pOn {
			p2pOn = on
			serial++
			b, _ := dbusMessage(serial, "", connmanP2PPath, connmanDBus+".Technology", "PropertyChanged", "sv", []any{"Powered", dbusVariant{"b", on}})
			b[1] = dbusSignal
			c.Write(b)
		}
		busy := f.p2p == "busy" && m.path == connmanP2PPath
		var slow time.Duration
		if (m.member == "Get" && len(m.body) > 1 && m.body[1] == "Frequency") ||
			(m.member == "GetAll" && len(m.body) > 0 && m.body[0] == wpaDBusBSS) {
			slow = f.slowGet
		}
		f.mu.Unlock()
		time.Sleep(slow)
		if busy {
			continue
		}
		if errName != "" {
			c.Write(fakeReply(serial, m.serial, errName, "s", "failed"))
		} else {
			c.Write(fakeReply(serial, m.serial, "", sig, vals...))
		}
	}
}

// fakeReply is a method return (or an error) with vals encoded as sig.
func fakeReply(serial, replyTo uint32, errName, sig string, vals ...any) []byte {
	var body dbusEnc
	rest := sig
	for _, v := range vals {
		n := sigNext(rest)
		if err := body.value(rest[:n], v); err != nil {
			panic(err)
		}
		rest = rest[n:]
	}
	h := dbusEnc{b: make([]byte, 16)}
	field := func(code byte, s string, v any) {
		h.pad(8)
		h.b = append(h.b, code)
		h.value("g", s)
		h.value(s, v)
	}
	field(dbusFieldReplySerial, "u", replyTo)
	typ := byte(dbusMethodReturn)
	if errName != "" {
		typ = dbusError
		field(dbusFieldErrorName, "s", errName)
	}
	if sig != "" {
		field(dbusFieldSignature, "g", sig)
	}
	m := h.b
	copy(m, []byte{'l', typ, 0, 1})
	binary.LittleEndian.PutUint32(m[4:], uint32(len(body.b)))
	binary.LittleEndian.PutUint32(m[8:], serial)
	binary.LittleEndian.PutUint32(m[12:], uint32(len(m)-16))
	return append(dbusPad(m, 8), body.b...)
}

func (f *fakeCar) do(fn func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	fn()
}

// ours and theirs: the networks tagged as ours and the others.
func (f *fakeCar) count() (ours, theirs int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, n := range f.nets {
		if n["id_str"] == `"`+carTag+`"` {
			ours++
		} else {
			theirs++
		}
	}
	return
}

func (f *fakeCar) called(member string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, c := range f.calls {
		if c == member {
			n++
		}
	}
	return n
}

// carProvider is a provider on a unit without its own radio: the car's
// Broadcom station wlanc0 and the fake car supplicant.
func carProvider(t *testing.T) (*wifiProvider, config, *fakeCar) {
	fastWiFi(t)
	old := dbusTimeout
	dbusTimeout = time.Second
	t.Cleanup(func() { dbusTimeout = old })
	dir := t.TempDir()
	c := defaults()
	c.RunDir, c.StateDir, c.WiFiIf = filepath.Join(dir, "run"), filepath.Join(dir, "state"), "wlant1"
	os.MkdirAll(c.RunDir, 0755)
	p := newWiFiProvider(c, os.Args[0])
	p.sys, p.proc, p.connmanConf = filepath.Join(dir, "sys"), filepath.Join(dir, "proc"), filepath.Join(dir, "main.conf")
	p.carIf, p.bcmdhd = "wlanc0", filepath.Join(dir, "module", "bcmdhd")
	p.car = newCarSupplicant("wlanc0", c.wpaConf(), c.wpaCtrl())
	p.groupFreq = p.car.groupFreq
	os.MkdirAll(p.proc, 0755)
	os.MkdirAll(p.bcmdhd, 0755)
	writeFile(t, filepath.Join(p.sys, "wlanc0", "ifindex"), "26\n")
	// the car's radio: connman runs (it manages wlanc0), the D-Bus supplicant too
	writeFile(t, filepath.Join(p.proc, "50", "cmdline"), "/usr/sbin/connmand\x00-n\x00")
	writeFile(t, filepath.Join(p.proc, "51", "cmdline"), "/usr/sbin/wpa_supplicant\x00-u\x00-s\x00")
	writeFile(t, filepath.Join(p.sys, "wlanc0", "phy80211", "rfkill6", "soft"), "0\n")
	// the car's wlan0 is never brought up or down by the provider
	p.linkUp = func(iface string) (linkState, error) {
		if iface == p.carIf {
			t.Errorf("brought the car's %s up", iface)
			return linkState{}, errors.New("not the provider's to bring up")
		}
		return linkState{}, nil
	}
	p.linkKeep = func(iface string) (linkState, error) {
		v, _ := readSysctl(filepath.Join(p.sys, iface, "ifindex"))
		var idx int
		fmt.Sscan(v, &idx)
		return linkState{Index: idx, Name: iface, OrigName: iface, WasUp: true}, nil
	}
	p.iftype = func(string) (uint32, error) { return nl80211Station, nil }
	p.dbusHas = func(string) (bool, error) { t.Error("asked about the D-Bus supplicant as a user"); return false, nil }
	f := &fakeCar{owner: ":1.7", iface: "wlanc0", path: "/fi/w1/wpa_supplicant1/Interfaces/13", has: true, nets: map[objPath]map[string]string{},
		bss: []fakeBSS{{"Robert’s iPhone", -44, "rightpass1", 0}, {"Cafe", -60, "", 0}, {"DIGI-m8Yj", -84, "x", 0}}}
	f.serve(t)
	return p, c, f
}

// The car-supplicant backend: networks from the car's supplicant's scan,
// a wrong password not saved and its network gone, the right one joined
// and saved in our wpa.conf, only tagged networks of ours in the car's
// supplicant, and all of them removed when the provider stops.
func TestCarWiFi(t *testing.T) {
	p, c, f := carProvider(t)
	p.start()
	stopped := false
	defer func() {
		if !stopped {
			p.stop()
		}
	}()
	waitWiFi(t, p, "off", func(st wifiStatus) bool { return st.Link == "off" })
	if f.called("GetInterface") != 0 {
		t.Fatal("asked the car's supplicant while off")
	}
	p.setEnabled(true)
	st := waitWiFi(t, p, "idle with 3 networks", func(st wifiStatus) bool { return st.Link == "idle" && len(st.Networks) == 3 })
	if st.Backend != backendCar || p.ifname() != "wlanc0" || !p.guarding() {
		t.Fatalf("backend %q on %s, guarding %v", st.Backend, p.ifname(), p.guarding())
	}
	if n := st.Networks[0]; n.SSID != "Robert’s iPhone" || n.Signal != -44 || !n.Secure || st.Networks[1].Secure {
		t.Fatalf("networks %+v", st.Networks)
	}
	if v, _ := readSysctl(filepath.Join(p.sys, "wlanc0", "phy80211", "rfkill6", "soft")); v != "0" {
		t.Fatal("touched the car's rfkill")
	}
	// one scan for switching on, one for the request
	waitWiFi(t, p, "the switch-on scan", func(wifiStatus) bool { return f.called("Scan") == 1 })
	if err := p.scan(); err != nil || f.called("Scan") != 2 {
		t.Fatalf("scan: %v, %d scans", err, f.called("Scan"))
	}

	f.do(func() { f.handshake = true })
	if err := p.connect("Robert’s iPhone", "wrongpass9"); err != nil {
		t.Fatal(err)
	}
	waitWiFi(t, p, "connecting", func(st wifiStatus) bool { return st.Link == "connecting" && len(st.Saved) == 0 })
	waitWiFi(t, p, "join failed", func(st wifiStatus) bool {
		return st.Error != nil && *st.Error == "could not join Robert’s iPhone (wrong password)" && len(st.Saved) == 0
	})
	f.do(func() { f.handshake = false })
	if ours, theirs := f.count(); ours != 0 || theirs != 0 || exists(c.wpaConf()) {
		t.Fatalf("after a wrong password: %d ours, %d theirs, wpa.conf %v", ours, theirs, exists(c.wpaConf()))
	}

	if err := p.connect("Robert’s iPhone", "rightpass1"); err != nil {
		t.Fatal(err)
	}
	st = waitWiFi(t, p, "joined", func(st wifiStatus) bool {
		return st.Link == "connected" && st.SSID == "Robert’s iPhone" && reflect.DeepEqual(st.Saved, []string{"Robert’s iPhone"})
	})
	if st.Signal == nil || *st.Signal != -44 || !st.Networks[0].Current || !st.Networks[0].Saved {
		t.Fatalf("joined: %+v", st)
	}
	b, _ := os.ReadFile(c.wpaConf())
	if !strings.Contains(string(b), "ssid="+hex.EncodeToString([]byte("Robert’s iPhone"))) || !strings.Contains(string(b), `psk="rightpass1"`) {
		t.Fatalf("wpa.conf:\n%s", b)
	}
	if fi, err := os.Stat(filepath.Dir(c.wpaConf())); err != nil || fi.Mode().Perm() != 0700 {
		t.Fatalf("wpa.conf's folder: %v %v", fi, err)
	}
	if fi, err := os.Stat(c.wpaConf()); err != nil || fi.Mode().Perm() != 0600 {
		t.Fatalf("wpa.conf: %v %v", fi, err)
	}
	if ours, theirs := f.count(); ours != 1 || theirs != 0 {
		t.Fatalf("in the car's supplicant: %d ours, %d theirs", ours, theirs)
	}
	l := p.openLink("Robert’s iPhone")
	if l.Ifname() != "wlanc0" {
		t.Fatalf("link on %s", l.Ifname())
	}
	p.setOnline("172.20.10.4", "")
	waitWiFi(t, p, "online", func(st wifiStatus) bool { return st.Link == "online" })

	// An open network, then forgetting it: back on the saved one.
	if err := p.connect("Cafe", ""); err != nil {
		t.Fatal(err)
	}
	waitWiFi(t, p, "on Cafe", func(st wifiStatus) bool { return st.Link != "connecting" && st.SSID == "Cafe" })
	waitDone(t, l, "joined Cafe instead")
	if err := p.forget("Cafe"); err != nil {
		t.Fatal(err)
	}
	waitWiFi(t, p, "back on the iPhone", func(st wifiStatus) bool {
		return st.Link != "connecting" && st.SSID == "Robert’s iPhone" && reflect.DeepEqual(st.Saved, []string{"Robert’s iPhone"})
	})

	stopped = true
	p.stop()
	if ours, theirs := f.count(); ours != 0 || theirs != 0 || f.called("Disconnect") != 1 || p.guarding() {
		t.Fatalf("after stop: %d ours, %d theirs, %d disconnects", ours, theirs, f.called("Disconnect"))
	}
	f.do(func() {
		if len(f.autoStart) > 0 {
			t.Errorf("calls that could start the car's supplicant: %v", f.autoStart)
		}
	})
}

// A join whose association is refused names the status code the car's
// supplicant signals for it, the same code again included; a later join
// that is refused nothing does not keep it.
func TestCarWiFiRejected(t *testing.T) {
	p, _, f := carProvider(t)
	p.setEnabled(true)
	p.start()
	defer p.stop()
	waitWiFi(t, p, "idle", func(st wifiStatus) bool { return st.Link == "idle" && len(st.Networks) == 3 })
	f.do(func() { f.bss[0].psk = "otherpass1" })
	for range 2 {
		if err := p.connect("Robert’s iPhone", "rightpass1"); err != nil {
			t.Fatal(err)
		}
		waitWiFi(t, p, "connecting", func(st wifiStatus) bool { return st.Link == "connecting" && st.Error == nil })
		f.do(func() { f.signals = append(f.signals, dbusProps{{"AssocStatusCode", dbusVariant{"i", int32(17)}}}) })
		waitWiFi(t, p, "rejected", func(st wifiStatus) bool {
			return st.Error != nil && *st.Error == "could not join Robert’s iPhone (association rejected, status 17)"
		})
	}
	f.do(func() { f.bss = f.bss[1:] }) // Robert’s iPhone gone
	if err := p.connect("Robert’s iPhone", "rightpass1"); err != nil {
		t.Fatal(err)
	}
	waitWiFi(t, p, "not found", func(st wifiStatus) bool {
		return st.Error != nil && *st.Error == "could not join Robert’s iPhone (not found)"
	})
}

// A network the latest scan has that does not join and names no reason has
// timed out, also with a bus that refuses the subscription, which changes
// nothing else.
func TestCarWiFiTimedOut(t *testing.T) {
	p, _, f := carProvider(t)
	f.do(func() { f.refuseMatch = true })
	p.setEnabled(true)
	p.start()
	defer p.stop()
	waitWiFi(t, p, "idle", func(st wifiStatus) bool { return st.Link == "idle" && len(st.Networks) == 3 })
	if err := p.connect("Robert’s iPhone", "otherpass1"); err != nil {
		t.Fatal(err)
	}
	waitWiFi(t, p, "timed out", func(st wifiStatus) bool {
		return st.Error != nil && *st.Error == "could not join Robert’s iPhone (timed out)"
	})
	if err := p.connect("Robert’s iPhone", "rightpass1"); err != nil {
		t.Fatal(err)
	}
	waitWiFi(t, p, "joined", func(st wifiStatus) bool { return st.Link == "connected" && st.SSID == "Robert’s iPhone" })
	if n := f.called("AddMatch"); n != 1 {
		t.Fatalf("%d AddMatch, want the one refused", n)
	}
}

func TestCarWiFiOwnerRequired(t *testing.T) {
	p, _, f := carProvider(t)
	defer p.car.stop()
	f.do(func() {
		f.owner = ""
		f.add(map[string]any{"id_str": dbusVariant{"s", carTag}})
	})
	if err := p.car.writeSaved([]savedNet{{ssid: "Cafe", open: true}}); err != nil {
		t.Fatal(err)
	}
	removeCarNetworks(p.carIf)
	if err := p.car.ensure(p.proc); err == nil || f.called("GetInterface") != 0 {
		t.Fatalf("used an unpinned supplicant: %v, %v", err, f.calls)
	}
	f.do(func() { f.owner = ":1.8" })
	if err := p.car.ensure(p.proc); err != nil || f.called("RemoveNetwork") != 1 || f.called("AddNetwork") != 1 {
		t.Fatalf("retry: %v, %v", err, f.calls)
	}
}

func TestCarWiFiCleanupAcrossRestart(t *testing.T) {
	p, _, f := carProvider(t)
	f.do(func() {
		f.add(map[string]any{"id_str": dbusVariant{"s", carTag}})
		f.restartOnTag = true
	})
	removeCarNetworks(p.carIf)
	if ours, theirs := f.count(); ours != 0 || theirs != 1 || f.called("RemoveNetwork") != 1 {
		t.Fatalf("cleanup on a reused path: ours %d, theirs %d, calls %v", ours, theirs, f.calls)
	}
}

func TestCarWiFiReversePartialHold(t *testing.T) {
	p, _, f := carProvider(t)
	defer p.car.stop()
	if err := p.car.writeSaved([]savedNet{{ssid: "A", open: true}, {ssid: "B", open: true}}); err != nil {
		t.Fatal(err)
	}
	if err := p.car.ensure(p.proc); err != nil {
		t.Fatal(err)
	}
	for _, paused := range []bool{false, true} {
		p.car.hold(scanHold{idle: true, other: paused})
		f.do(func() { f.failEnabled = 2 })
		p.car.hold(scanHold{idle: true, other: !paused})
		if on, all := f.enabledOurs(); on != 1 || all != 2 {
			t.Fatalf("partial hold: %d of %d enabled", on, all)
		}
		p.car.hold(scanHold{idle: true, other: paused})
		if on, all := f.enabledOurs(); all != 2 || paused && on != 0 || !paused && on != all {
			t.Fatalf("paused %v: %d of %d enabled", paused, on, all)
		}
	}
}

func TestCarWiFiSaveRetry(t *testing.T) {
	p, c, f := carProvider(t)
	defer p.release(errors.New("stopped"), false)
	const name = `Home\nNet`
	f.do(func() { f.bss[0].ssid = name })
	p.enabled = true
	p.tick()
	if err := p.connect(name, "rightpass1"); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(c.wpaConf(), 0700); err != nil {
		t.Fatal(err)
	}
	p.tick()
	if st := p.status(); st.Link != "connected" || st.SSID != name || st.Error == nil || len(st.Saved) != 0 {
		t.Fatalf("save failed: %+v", st)
	}
	if err := os.Remove(c.wpaConf()); err != nil {
		t.Fatal(err)
	}
	p.saveRetry = time.Now().Add(-time.Second)
	p.tick()
	if st := p.status(); st.Error != nil || st.SSID != name || !reflect.DeepEqual(p.car.saved(), map[string]int{name: 0}) || f.called("SelectNetwork") != 1 {
		t.Fatalf("save retry: %+v, saved %v", st, p.car.saved())
	}
}

func TestCarWiFiSupersededSave(t *testing.T) {
	p, _, f := carProvider(t)
	defer p.release(errors.New("stopped"), false)
	p.enabled = true
	p.tick()
	if err := p.connect("Robert’s iPhone", "rightpass1"); err != nil {
		t.Fatal(err)
	}
	f.do(func() { f.failEnabled = 1 })
	p.tick()
	if st := p.status(); st.Link != "connected" || st.Error == nil {
		t.Fatalf("enable failed: %+v", st)
	}
	if err := p.connect("Cafe", ""); err != nil {
		t.Fatal(err)
	}
	p.tick()
	if st := p.status(); st.Error != nil || st.SSID != "Cafe" || !reflect.DeepEqual(p.car.saved(), map[string]int{"Cafe": 0}) {
		t.Fatalf("replacement join: %+v, saved %v", st, p.car.saved())
	}
}

// Saved networks come back after a restart; a network a killed run left
// in the car's supplicant is removed first; switching off removes ours.
func TestCarWiFiSaved(t *testing.T) {
	p, _, f := carProvider(t)
	if err := p.car.writeSaved([]savedNet{{ssid: "Robert’s iPhone", psk: "rightpass1", priority: 5}}); err != nil {
		t.Fatal(err)
	}
	f.do(func() {
		f.add(map[string]any{"ssid": dbusVariant{"ay", []byte("Old")}, "id_str": dbusVariant{"s", carTag}})
	})
	p.setEnabled(true)
	p.start()
	defer p.stop()
	waitWiFi(t, p, "joined the saved network", func(st wifiStatus) bool {
		return st.Link == "connected" && st.SSID == "Robert’s iPhone"
	})
	if ours, _ := f.count(); ours != 1 {
		t.Fatalf("%d networks of ours, want the saved one only", ours)
	}
	p.setEnabled(false)
	waitWiFi(t, p, "off", func(st wifiStatus) bool { return st.Link == "off" && !p.guarding() })
	if ours, _ := f.count(); ours != 0 {
		t.Fatalf("%d networks of ours after off", ours)
	}
}

// The car starts using wlan0 (a network of its own): ours are removed, its
// own stays, and Wi-Fi is unavailable until it is gone again; then the
// saved network is joined again.
func TestCarWiFiTakenBack(t *testing.T) {
	p, _, f := carProvider(t)
	p.car.writeSaved([]savedNet{{ssid: "Robert’s iPhone", psk: "rightpass1", priority: 5}})
	p.setEnabled(true)
	p.start()
	defer p.stop()
	waitWiFi(t, p, "joined", func(st wifiStatus) bool { return st.Link == "connected" })
	var carNet objPath
	f.do(func() {
		carNet = f.add(map[string]any{"ssid": dbusVariant{"ay", []byte("Cafe")}, "key_mgmt": dbusVariant{"s", "NONE"}})
		for q, n := range f.nets {
			n["disabled"] = map[bool]string{true: "0", false: "1"}[q == carNet]
		}
		f.current = ""
	})
	waitWiFi(t, p, "unavailable", func(st wifiStatus) bool {
		return st.Link == "unavailable" && st.Error != nil && strings.Contains(*st.Error, "a network of its own on wlanc0")
	})
	if ours, theirs := f.count(); ours != 0 || theirs != 1 || p.guarding() || f.called("Disconnect") != 0 {
		t.Fatalf("after the car took wlanc0: %d ours, %d theirs, guarding %v, %d disconnects", ours, theirs, p.guarding(), f.called("Disconnect"))
	}
	f.do(func() { delete(f.nets, carNet) })
	waitWiFi(t, p, "joined again", func(st wifiStatus) bool { return st.Link == "connected" && st.SSID == "Robert’s iPhone" })
}

// The car switches its Wi-Fi off under us, as connman does it (the
// interface disabled, or taken out of the supplicant and back under a new
// object): unavailable, given back (not a failure), and joined again once
// it is back on, without a give-back's wait.
func TestCarWiFiSwitchedOff(t *testing.T) {
	p, _, f := carProvider(t)
	wifiRetake = time.Hour
	p.car.writeSaved([]savedNet{{ssid: "Robert’s iPhone", psk: "rightpass1", priority: 5}})
	p.setEnabled(true)
	p.start()
	defer p.stop()
	waitWiFi(t, p, "joined", func(st wifiStatus) bool { return st.Link == "connected" })
	for i, off := range []func(){
		func() { f.disabled = true },
		func() { f.has = false },
	} {
		f.do(off)
		waitWiFi(t, p, "unavailable", func(st wifiStatus) bool {
			return st.Link == "unavailable" && st.Error != nil && *st.Error == carWiFiOff
		})
		if ours, _ := f.count(); ours != 0 || p.guarding() {
			t.Fatalf("after the car's Wi-Fi went off: %d ours, guarding %v", ours, p.guarding())
		}
		f.do(func() {
			f.disabled, f.has = false, true
			f.path, f.nets, f.current = objPath(fmt.Sprintf("/fi/w1/wpa_supplicant1/Interfaces/%d", 20+i)), map[objPath]map[string]string{}, ""
		})
		waitWiFi(t, p, "joined again", func(st wifiStatus) bool { return st.Link == "connected" })
	}
}

// The driver reloads (suspend): wlan0 comes back with a new index and the
// car's supplicant has it under a new object; the provider takes it again
// and joins the saved network.
func TestCarWiFiResume(t *testing.T) {
	p, _, f := carProvider(t)
	p.car.writeSaved([]savedNet{{ssid: "Robert’s iPhone", psk: "rightpass1", priority: 5}})
	p.setEnabled(true)
	p.start()
	defer p.stop()
	waitWiFi(t, p, "joined", func(st wifiStatus) bool { return st.Link == "connected" })
	f.do(func() {
		f.path, f.nets, f.current = "/fi/w1/wpa_supplicant1/Interfaces/14", map[objPath]map[string]string{}, ""
	})
	writeFile(t, filepath.Join(p.sys, "wlanc0", "ifindex"), "27\n")
	waitWiFi(t, p, "joined after the reload", func(st wifiStatus) bool {
		p.mu.Lock()
		defer p.mu.Unlock()
		return st.Link == "connected" && st.SSID == "Robert’s iPhone" && p.ownedIdx == 27
	})
}

// enabledOurs counts our networks in the car's supplicant that are enabled.
func (f *fakeCar) enabledOurs() (on, all int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, n := range f.nets {
		if n["id_str"] == `"`+carTag+`"` {
			all++
			if n["disabled"] != "1" {
				on++
			}
		}
	}
	return
}

// While the uplink is online on a device that outranks Wi-Fi, our networks
// are off (no station scans), except for a scan request; on again when it
// is not; an association and a device Wi-Fi outranks are left alone; stop
// and off remove them as before.
func TestCarWiFiQuiet(t *testing.T) {
	p, _, f := carProvider(t)
	shown := scanShown
	scanShown = 300 * time.Millisecond
	t.Cleanup(func() { scanShown = shown })
	p.outranks = func(kind string) bool { return kind == kindIPhone }
	p.car.writeSaved([]savedNet{{ssid: "Home", psk: "homepass1", priority: 5}})
	p.setEnabled(true)
	p.start()
	stopped := false
	defer func() {
		if !stopped {
			p.stop()
		}
	}()
	enabled := func(want int) func(wifiStatus) bool {
		return func(wifiStatus) bool { on, all := f.enabledOurs(); return all == 1 && on == want }
	}
	waitWiFi(t, p, "scanning for Home", func(st wifiStatus) bool { return st.Link == "scanning" && enabled(1)(st) })
	reassoc := f.called("Reassociate")

	// online on a device Wi-Fi outranks: nothing changes
	p.setOnline("", kindUSB)
	time.Sleep(10 * wifiEvery)
	if st := p.status(); st.Link != "scanning" || !enabled(1)(st) {
		t.Fatalf("under a usb uplink Wi-Fi outranks: %+v", st)
	}

	p.setOnline("", kindIPhone)
	waitWiFi(t, p, "paused under the iPhone", func(st wifiStatus) bool { return st.Link == "idle" && enabled(0)(st) })

	// a connect request while paused joins, then out of range: paused again
	f.do(func() { f.bss = append(f.bss, fakeBSS{"Home", -50, "homepass1", 0}) })
	if err := p.connect("Home", ""); err != nil {
		t.Fatal(err)
	}
	waitWiFi(t, p, "joined Home while paused", func(st wifiStatus) bool { return st.Link == "connected" && enabled(1)(st) })
	f.do(func() { f.bss = f.bss[:len(f.bss)-1] })
	waitWiFi(t, p, "paused again", func(st wifiStatus) bool { return st.Link == "idle" && enabled(0)(st) })

	// a scan request: on for the scan, then off again
	if err := p.scan(); err != nil {
		t.Fatal(err)
	}
	waitWiFi(t, p, "on for the scan", enabled(1))
	waitWiFi(t, p, "paused after the scan", func(st wifiStatus) bool { return st.Link == "idle" && !st.Scanning && enabled(0)(st) })

	// a supplicant retake (reload) while paused adds ours off, no Reassociate
	if err := p.car.reload(); err != nil {
		t.Fatal(err)
	}
	if on, all := f.enabledOurs(); on != 0 || all != 1 || f.called("Reassociate") != reassoc {
		t.Fatalf("reload while paused: %d of %d on, %d reassociates", on, all, f.called("Reassociate")-reassoc)
	}

	// the iPhone goes: on again, as before
	p.setOnline("", "")
	waitWiFi(t, p, "scanning again", func(st wifiStatus) bool { return st.Link == "scanning" && enabled(1)(st) })

	// joined Home, then the iPhone online: the association stays
	f.do(func() { f.bss = append(f.bss, fakeBSS{"Home", -50, "homepass1", 0}) })
	waitWiFi(t, p, "joined Home", func(st wifiStatus) bool { return st.Link == "connected" && st.SSID == "Home" })
	p.setOnline("", kindIPhone)
	time.Sleep(10 * wifiEvery)
	if st := p.status(); st.Link != "connected" || !enabled(1)(st) {
		t.Fatalf("joined under the iPhone: %+v", st)
	}

	// out of range again: paused; switched off: ours removed as before
	f.do(func() { f.bss = f.bss[:len(f.bss)-1] })
	waitWiFi(t, p, "paused out of range", func(st wifiStatus) bool { return st.Link == "idle" && enabled(0)(st) })
	p.setEnabled(false)
	waitWiFi(t, p, "off", func(st wifiStatus) bool { return st.Link == "off" && !p.guarding() })
	if _, all := f.enabledOurs(); all != 0 || p.car.quiet {
		t.Fatalf("after off: %d of ours, quiet %v", all, p.car.quiet)
	}
	// on again with the iPhone still online: added on, then paused
	p.setEnabled(true)
	waitWiFi(t, p, "paused after on", func(st wifiStatus) bool { return st.Link == "idle" && enabled(0)(st) })
	stopped = true
	p.stop()
	if _, all := f.enabledOurs(); all != 0 || p.car.quiet {
		t.Fatalf("after stop: %d of ours, quiet %v", all, p.car.quiet)
	}
}

// Without wlan1 the car's wlan0 is used only with the Broadcom driver; with
// neither, Wi-Fi is unavailable and nothing is asked; with wlan1, wlan1.
func TestWiFiPick(t *testing.T) {
	p, _, f := carProvider(t)
	os.RemoveAll(p.bcmdhd)
	p.setEnabled(true)
	p.start()
	waitWiFi(t, p, "no radio", func(st wifiStatus) bool {
		return st.Link == "unavailable" && st.Error != nil && *st.Error == "no Wi-Fi radio (wlant1)" && st.Backend == ""
	})
	p.stop()
	if f.called("GetInterface") != 0 || p.guarding() {
		t.Fatal("used wlan0 without the Broadcom driver")
	}

	p, _, f = carProvider(t)
	f.do(func() { f.has = false })
	p.setEnabled(true)
	p.start()
	waitWiFi(t, p, "the car's supplicant lacks wlan0", func(st wifiStatus) bool {
		return st.Link == "unavailable" && st.Error != nil && *st.Error == carWiFiOff
	})
	p.stop()

	p, _, f = carProvider(t)
	writeFile(t, filepath.Join(p.sys, "wlant1", "phy80211", "rfkill1", "soft"), "0\n")
	os.RemoveAll(filepath.Join(p.proc, "50")) // connman leaves wlan1 alone
	p.dbusHas = func(string) (bool, error) { return false, nil }
	t.Setenv(fakeWPAEnv, filepath.Join(t.TempDir(), "scan"))
	p.setEnabled(true)
	p.start()
	defer p.stop()
	waitWiFi(t, p, "wlan1 through mgu-wpa", func(st wifiStatus) bool { return st.Link == "idle" && st.Backend == backendMGU })
	if f.called("GetInterface") != 0 || p.ifname() != "wlant1" {
		t.Fatalf("on %s, %d calls to the car's supplicant", p.ifname(), f.called("GetInterface"))
	}
}

func TestWPAConf(t *testing.T) {
	dir := t.TempDir()
	s := newCarSupplicant("wlan0", filepath.Join(dir, "wifi", "wpa.conf"), "/run/mgu-uplink/wpa")
	in := []savedNet{
		{ssid: "Home", psk: `pa"ss"#1x`, priority: 9},
		{ssid: "Robert’s iPhone", psk: "rightpass1", priority: 7},
		{ssid: "Cafe", open: true, priority: 3},
		{ssid: "Raw", raw: make([]byte, 32), priority: 1},
	}
	if err := s.writeSaved(in); err != nil {
		t.Fatal(err)
	}
	got, err := s.readSaved()
	if err != nil || !reflect.DeepEqual(got, in) {
		t.Fatalf("read back %+v %v", got, err)
	}
	// as SAVE_CONFIG writes it, with a comment
	writeFile(t, s.conf, "ctrl_interface=/x\nnetwork={\n\tssid=\"Home\" # mine\n\tpsk=\"abc#defgh\"\n\tpriority=2\n}\n")
	if got, _ := s.readSaved(); len(got) != 1 || got[0].psk != "abc#defgh" || got[0].priority != 2 {
		t.Fatalf("SAVE_CONFIG's file: %+v", got)
	}
	writeFile(t, s.conf, "network={\n\tssid=\"Home\"\n")
	if got, _ := s.readSaved(); got != nil || !s.takeSetAside() || !exists(s.conf+".bad") {
		t.Fatalf("unreadable file: %+v", got)
	}
}

// Values of every kind the car's supplicant sends come back as sent.
func TestDBusCodec(t *testing.T) {
	var e dbusEnc
	props := dbusProps{
		{"State", dbusVariant{"s", "completed"}},
		{"BSSs", dbusVariant{"ao", []objPath{"/a", "/b"}}},
		{"SSID", dbusVariant{"ay", []byte("x\x00y")}},
		{"Signal", dbusVariant{"n", int16(-44)}},
		{"Privacy", dbusVariant{"b", true}},
		{"Properties", dbusVariant{"a{sv}", dbusProps{{"id_str", dbusVariant{"s", `"mgu-uplink"`}}}}},
	}
	if err := e.value("a{sv}", props); err != nil {
		t.Fatal(err)
	}
	m := append(make([]byte, 16), e.b...)
	d := &dbusDec{b: m, i: 16, o: binary.LittleEndian}
	v, err := d.value("a{sv}")
	if err != nil {
		t.Fatal(err)
	}
	got := v.(map[string]any)
	if s, _ := prop[string](got, "State"); s != "completed" {
		t.Errorf("State %v", got["State"])
	}
	if p := paths(got, "BSSs"); !reflect.DeepEqual(p, []objPath{"/a", "/b"}) {
		t.Errorf("BSSs %v", p)
	}
	if b, _ := prop[[]byte](got, "SSID"); string(b) != "x\x00y" {
		t.Errorf("SSID %q", b)
	}
	if n, _ := prop[int16](got, "Signal"); n != -44 {
		t.Errorf("Signal %v", n)
	}
	inner, _ := prop[map[string]any](got, "Properties")
	if s, _ := inner["id_str"].(dbusVariant).val.(string); s != `"mgu-uplink"` {
		t.Errorf("Properties %v", inner)
	}
	if d.i != len(m) {
		t.Errorf("read %d of %d bytes", d.i, len(m))
	}
	if err := e.value("a{sv}", map[string]string{}); err == nil {
		t.Error("sent a value of the wrong type")
	}
	if _, err := (&dbusDec{b: m[:20], i: 16, o: binary.LittleEndian}).value("a{sv}"); err == nil {
		t.Error("read a cut message")
	}
}

func TestWPAConfCache(t *testing.T) {
	s := newCarSupplicant("wlan0", filepath.Join(t.TempDir(), "wifi", "wpa.conf"), "/run/mgu-uplink/wpa")
	in := []savedNet{{ssid: "Home", psk: "homepass1", priority: 5, band24: true}}
	if err := s.writeSaved(in); err != nil {
		t.Fatal(err)
	}
	got, err := s.readSaved()
	if err != nil || !reflect.DeepEqual(got, in) || !s.confCache.have {
		t.Fatalf("first read: %+v %v have=%v", got, err, s.confCache.have)
	}
	// Mutating the returned slice must not corrupt the cache.
	got[0].band24 = false
	got2, err := s.readSaved()
	if err != nil || len(got2) != 1 || !got2[0].band24 {
		t.Fatalf("cache mutated through caller slice: %+v %v", got2, err)
	}
	// Only the modification time distinguishes this external edit.
	b, err := os.ReadFile(s.conf)
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, s.conf, strings.Replace(string(b), "Home", "Work", 1))
	when := time.Unix(1600000000, 0)
	if err := os.Chtimes(s.conf, when, when); err != nil {
		t.Fatal(err)
	}
	if got, err := s.readSaved(); err != nil || len(got) != 1 || got[0].ssid != "Work" {
		t.Fatalf("after equal-size external edit: %+v %v", got, err)
	}
	in2 := []savedNet{{ssid: "Office", psk: "officepass1", priority: 9}}
	if err := s.writeSaved(in2); err != nil {
		t.Fatal(err)
	}
	got3, err := s.readSaved()
	if err != nil || !reflect.DeepEqual(got3, in2) {
		t.Fatalf("after writeSaved: %+v %v", got3, err)
	}
	// Removing file invalidates cache.
	os.Remove(s.conf)
	got4, err := s.readSaved()
	if err != nil || got4 != nil || s.confCache.have {
		t.Fatalf("after remove: %+v %v have=%v", got4, err, s.confCache.have)
	}
}

// A connection opened while the backend has no interface (the car's use
// looked at) is subscribed to nothing; once ensure has the interface, every
// connection the backend opens is subscribed to its property changes, the
// one checkOwner opens first included.
func TestCarSupplicantSubscribed(t *testing.T) {
	p, _, f := carProvider(t)
	if use, sure := p.car.carUse(); use != "" || !sure || f.called("AddMatch") != 0 {
		t.Fatalf("car use %q %v, %d AddMatch", use, sure, f.called("AddMatch"))
	}
	if err := p.car.ensure(p.proc); err != nil {
		t.Fatal(err)
	}
	defer p.car.stop()
	s := p.car
	s.mu.Lock()
	defer s.mu.Unlock()
	s.bus.close()
	s.bus = nil
	s.checkOwner()
	f.do(func() { f.signals = append(f.signals, dbusProps{{"AssocStatusCode", dbusVariant{"i", int32(17)}}}) })
	if _, err := s.ifaceProps(); err != nil || s.joinCode != 17 {
		t.Fatalf("status code %d after a connection opened again: %v", s.joinCode, err)
	}
	// the supplicant started again: the interface and its subscription go
	f.do(func() { f.owner = ":1.9" })
	s.checkOwner()
	if s.path != "" || s.bus != nil {
		t.Fatalf("after a restart of the supplicant: path %q, connection kept %v", s.path, s.bus != nil)
	}
}

func TestCarSupplicantTickReuse(t *testing.T) {
	p, _, f := carProvider(t)
	f.do(func() { f.bss[0].freq = 5745 })
	if err := p.car.writeSaved([]savedNet{{ssid: "Robert’s iPhone", psk: "rightpass1", priority: 5}}); err != nil {
		t.Fatal(err)
	}
	if err := p.car.ensure(p.proc); err != nil {
		t.Fatal(err)
	}
	defer p.car.stop()

	f.do(func() { f.calls = nil })
	end := p.car.beginTick()
	ws := p.car.status()
	nets, saved, _ := p.car.networks()
	sig, ok := p.car.signal()
	freq := p.car.freq()
	end()

	if ws["wpa_state"] != "COMPLETED" || ws["ssid"] != "Robert’s iPhone" || len(nets) != 3 || len(saved) != 1 || !ok || sig != -44 || freq != 5745 {
		t.Fatalf("tick results: ws=%v nets=%d saved=%d sig=%d/%v freq=%d", ws, len(nets), len(saved), sig, ok, freq)
	}
	// 1 GetAll for interface + 3 GetAll for the 3 BSSs = 4 total (not 3x interface + duplicate CurrentBSS).
	if n := f.called("GetAll"); n != 4 {
		t.Fatalf("GetAll called %d times, want 4 (1 iface + 3 BSSs): %v", n, f.calls)
	}
	// 0 Get calls: Frequency is read from the tick's BSS properties.
	if n := f.called("Get"); n != 0 {
		t.Fatalf("Get called %d times, want 0: %v", n, f.calls)
	}
}

func TestCarSupplicantSeenReadsFreshBSSAge(t *testing.T) {
	p, _, f := carProvider(t)
	f.do(func() {
		f.disconnected = true
		f.bssAge = map[int]uint32{0: 45}
	})
	if err := p.car.writeSaved([]savedNet{{ssid: "Robert’s iPhone", psk: "rightpass1", priority: 5}}); err != nil {
		t.Fatal(err)
	}
	if err := p.car.ensure(p.proc); err != nil {
		t.Fatal(err)
	}
	defer p.car.stop()

	seen := func() string {
		defer p.car.beginTick()()
		p.car.networks()
		ssid, _ := p.car.seen(2 * time.Second)
		return ssid
	}
	if ssid := seen(); ssid != "" {
		t.Fatalf("seen at age 45 s: %q", ssid)
	}
	f.do(func() { f.bssAge[0] = 0 })
	if ssid := seen(); ssid != "Robert’s iPhone" {
		t.Fatalf("seen at age 0: %q", ssid)
	}
}
