package main

// The car-supplicant backend of the Wi-Fi provider (wifi.go). On a unit
// without wlan1 (iDrive 7 with the Broadcom BCM4359 chip, bcmdhd), the one
// radio's station interface wlan0 is idle: the car's own wpa_supplicant
// (D-Bus fi.w1.wpa_supplicant1, no config file) keeps it only as the parent
// of the P2P group owners that run the car's hotspot and wireless CarPlay,
// and the chip has no room for another interface. The provider joins
// through that supplicant on wlan0, and the group owners keep running.
//
// Our networks live only in the car's supplicant's memory (AddNetwork),
// tagged id_str="mgu-uplink", and are removed on release; a run that was
// killed has its tagged networks removed by the next start. The saved
// networks are ours, in wpa.conf as the mgu-wpa backend keeps them. A
// network of the car's on wlan0 (connman joining one, or anything else)
// means the car uses wlan0 (carUse); it and the car's other interfaces are
// never touched.

import (
	"bufio"
	"bytes"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	wpaDBus      = "fi.w1.wpa_supplicant1"
	wpaDBusPath  = objPath("/fi/w1/wpa_supplicant1")
	wpaDBusIface = wpaDBus + ".Interface"
	wpaDBusNet   = wpaDBus + ".Network"
	wpaDBusBSS   = wpaDBus + ".BSS"
	wpaDBusP2P   = wpaDBusIface + ".P2PDevice"
	wpaDBusGroup = wpaDBus + ".Group"
	carTag       = "mgu-uplink" // id_str of our networks
	carIfname    = "wlan0"

	backendMGU = "mgu-wpa"
	backendCar = "car-supplicant"

	// carUse's finding when the car's Wi-Fi is switched off: connman takes
	// the interface out of its supplicant and blocks the radio
	carWiFiOff = "the car's Wi-Fi is off"
)

var dbusTimeout = 3 * time.Second // replaced by tests

// savedNet is a saved network in wpa.conf.
type savedNet struct {
	ssid     string
	psk      string // a passphrase; "" with raw or open
	raw      []byte // a 32-byte PSK
	open     bool
	priority int
	band24   bool // joined on 2.4 GHz only: freq_list and scan_freq of the 2.4 GHz channels
}

type carSupplicant struct {
	iface string
	conf  string // the saved networks
	ctrl  string // wpa.conf's ctrl_interface, for the mgu-wpa backend

	mu        sync.Mutex
	bus       *dbusConn
	subPath   objPath // the interface bus is subscribed to (connect), "" none
	path      objPath // the interface object; "" until ensure
	owner     string  // the supplicant's unique bus name when ensure added ours, "" not known
	restarted bool    // checkOwner found it started again: status reports the interface lost once
	at        time.Time
	ours      map[objPath]string // our networks in the car's supplicant: SSID
	pending   *savedNet          // join's network until joined or reload
	joinCode  int32              // the AssocStatusCode of the last association refused since the join started, 0 none
	joinKeys  bool               // the join reached its 4-way handshake
	setAside  bool
	quiet     bool   // our networks are off (hold)
	scanFreq  string // the scan_freq our saved networks get (hold), "" none
	freqOn    map[objPath]string
	noFreq    bool             // the supplicant refused a scan_freq: hold turns ours off instead
	lim       map[objPath]bool // ours on 2.4 GHz only (freq_list)
	noLimit   bool             // the supplicant refused a freq_list: ours on every band
	confCache wpaConfCache
	inTick    bool
	tickProps map[string]any
	tickBSS   map[objPath]map[string]any
}

func newCarSupplicant(iface, conf, ctrl string) *carSupplicant {
	return &carSupplicant{iface: iface, conf: conf, ctrl: ctrl, ours: map[objPath]string{}, freqOn: map[objPath]string{}, lim: map[objPath]bool{}}
}

func (s *carSupplicant) name() string { return backendCar }

func (s *carSupplicant) beginTick() func() {
	s.mu.Lock()
	s.inTick = true
	s.tickProps = nil
	s.tickBSS = nil
	s.mu.Unlock()
	return func() {
		s.mu.Lock()
		s.inTick = false
		s.tickProps = nil
		s.tickBSS = nil
		s.mu.Unlock()
	}
}

// clearTick drops cached D-Bus properties after a state-changing call. With s.mu held.
func (s *carSupplicant) clearTick() {
	s.tickProps = nil
	s.tickBSS = nil
}

// ifaceProps returns Interface properties, reusing the tick's snapshot when active. With s.mu held.
func (s *carSupplicant) ifaceProps() (map[string]any, error) {
	if s.inTick && s.tickProps != nil {
		return s.tickProps, nil
	}
	m, err := s.getAll(s.path, wpaDBusIface)
	if err == nil && s.inTick {
		s.tickProps = m
	}
	return m, err
}

// bssProps returns BSS properties, reusing the tick's snapshot when active. With s.mu held.
func (s *carSupplicant) bssProps(b objPath) (map[string]any, error) {
	if s.inTick && s.tickBSS != nil {
		if bm, ok := s.tickBSS[b]; ok {
			if bm == nil {
				return nil, errors.New("D-Bus: BSS unavailable this tick")
			}
			return bm, nil
		}
	}
	bm, err := s.getAll(b, wpaDBusBSS)
	if err != nil {
		if s.inTick {
			if s.tickBSS == nil {
				s.tickBSS = map[objPath]map[string]any{}
			}
			s.tickBSS[b] = nil
		}
		return nil, err
	}
	if s.inTick {
		if s.tickBSS == nil {
			s.tickBSS = map[objPath]map[string]any{}
		}
		s.tickBSS[b] = bm
	}
	return bm, nil
}

// call is one method call on the car's supplicant, over a connection kept
// between calls and opened again after an error. Once ensure knows the
// supplicant's unique bus name, calls go to that one process: a supplicant
// started again since gets none of them (they fail), whatever object paths
// it reuses. With s.mu held.
func (s *carSupplicant) call(path objPath, iface, member, sig string, args ...any) ([]any, error) {
	if err := s.connect(); err != nil {
		return nil, err
	}
	dest := wpaDBus
	if s.owner != "" {
		dest = s.owner
	}
	r, err := s.bus.call(dest, path, iface, member, sig, args...)
	if err != nil && dbusErrorName(err) == "" {
		s.closeBus()
	}
	return r, err
}

// connect opens the connection to the bus unless one is open and, while
// ensure has our interface, subscribes it to that interface's property
// changes (onSignal): only then, so that a connection that sits unread
// (Wi-Fi switched off while the car used the interface) gets none. A bus
// that refuses the subscription leaves the connection without them:
// failures then name no reason of the supplicant's, and nothing else
// changes. With s.mu held.
func (s *carSupplicant) connect() error {
	if s.bus == nil {
		b, err := dialBus(dbusTimeout)
		if err != nil {
			return err
		}
		b.signal = s.onSignal
		s.bus, s.subPath = b, ""
	}
	if s.path == "" || s.subPath == s.path {
		return nil
	}
	rule := "type='signal',sender='" + wpaDBus + "',interface='org.freedesktop.DBus.Properties',member='PropertiesChanged',path='" +
		string(s.path) + "',arg0='" + wpaDBusIface + "'"
	if _, err := s.bus.call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "AddMatch", "s", rule); err != nil {
		if dbusErrorName(err) == "" {
			s.closeBus()
			return err
		}
		logf("wifi: no property changes from the car's wpa_supplicant: %v", err)
	}
	s.subPath = s.path
	return nil
}

// closeBus ends the connection to the bus, and its subscription with it.
// With s.mu held.
func (s *carSupplicant) closeBus() {
	if s.bus != nil {
		s.bus.close()
		s.bus = nil
	}
}

// onSignal keeps, from our interface's property changes, what failure
// needs: the join reaching its 4-way handshake, and the status code of an
// association refused (the supplicant signals AssocStatusCode at each
// refusal, the same code again included). With s.mu held (connect's
// connection, during any call on it).
func (s *carSupplicant) onSignal(m dbusMsg) {
	if m.member != "PropertiesChanged" || m.path != s.path || len(m.body) < 2 {
		return
	}
	changed, _ := m.body[1].(map[string]any)
	if st, ok := prop[string](changed, "State"); ok && st == "4way_handshake" {
		s.joinKeys = true
	}
	if code, ok := prop[int32](changed, "AssocStatusCode"); ok && code != 0 {
		s.joinCode = code
	}
}

func (s *carSupplicant) getAll(path objPath, iface string) (map[string]any, error) {
	r, err := s.call(path, "org.freedesktop.DBus.Properties", "GetAll", "s", iface)
	if err != nil {
		return nil, err
	}
	if len(r) == 0 {
		return nil, errors.New("D-Bus: GetAll: no reply value")
	}
	m, ok := r[0].(map[string]any)
	if !ok {
		return nil, errors.New("D-Bus: GetAll: not a dictionary")
	}
	return m, nil
}

func prop[T any](m map[string]any, key string) (T, bool) {
	var zero T
	v, ok := m[key].(dbusVariant)
	if !ok {
		return zero, false
	}
	t, ok := v.val.(T)
	return t, ok
}

func paths(m map[string]any, key string) []objPath {
	l, _ := prop[[]any](m, key)
	var out []objPath
	for _, v := range l {
		if p, ok := v.(objPath); ok {
			out = append(out, p)
		}
	}
	return out
}

// ifacePath asks the car's supplicant for the interface's object.
func (s *carSupplicant) ifacePath() (objPath, error) {
	r, err := s.call(wpaDBusPath, wpaDBus, "GetInterface", "s", s.iface)
	if err != nil {
		return "", err
	}
	if len(r) == 0 {
		return "", errors.New("GetInterface: no reply value")
	}
	p, ok := r[0].(objPath)
	if !ok {
		return "", errors.New("GetInterface: not an object path")
	}
	return p, nil
}

// carNetwork: the interface holds a network of the car's (neither ours
// nor tagged). With s.mu held.
func (s *carSupplicant) carNetwork() (bool, error) {
	m, err := s.getAll(s.path, wpaDBusIface)
	if err != nil {
		return false, fmt.Errorf("the car's wpa_supplicant: %v", err)
	}
	for _, n := range paths(m, "Networks") {
		if _, ours := s.ours[n]; !ours && !s.tagged(n) {
			return true, nil
		}
	}
	return false, nil
}

// tagged: the network's properties carry our id_str.
func (s *carSupplicant) tagged(n objPath) bool {
	m, err := s.getAll(n, wpaDBusNet)
	if err != nil {
		return false
	}
	pm, _ := prop[map[string]any](m, "Properties")
	v, _ := pm["id_str"].(dbusVariant)
	str, _ := v.val.(string)
	return strings.Trim(str, `"`) == carTag
}

// carUse says why the car uses the interface ("" when it does not): the
// car's Wi-Fi is off (its supplicant does not have the interface, or has
// it disabled), it holds a network of the car's, or it is joined to one.
// sure: a finding; else a check failed.
func (s *carSupplicant) carUse() (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.checkOwner()
	p, err := s.ifacePath()
	switch dbusErrorName(err) {
	case "":
		if err != nil {
			return fmt.Sprintf("can't ask the car's wpa_supplicant about %s: %v", s.iface, err), false
		}
	case wpaDBus + ".InterfaceUnknown":
		return carWiFiOff, true
	default:
		return fmt.Sprintf("can't ask the car's wpa_supplicant about %s: %v", s.iface, err), false
	}
	m, err := s.getAll(p, wpaDBusIface)
	if err != nil {
		return fmt.Sprintf("can't ask the car's wpa_supplicant about %s: %v", s.iface, err), false
	}
	if st, _ := prop[string](m, "State"); st == "interface_disabled" {
		return carWiFiOff, true
	}
	for _, n := range paths(m, "Networks") {
		if _, ours := s.ours[n]; !ours && !s.tagged(n) {
			return fmt.Sprintf("the car has a network of its own on %s", s.iface), true
		}
	}
	return "", true
}

// ensure finds the interface, removes our networks a killed run left in
// the car's supplicant and adds the saved ones. After checkOwner found the
// supplicant started again it adds nothing: status first reports the
// interface lost, so the car's use of it is looked at before ours go in.
func (s *carSupplicant) ensure(string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.path != "" || s.restarted {
		return nil
	}
	owner, _ := s.nameOwner() // before the interface: a later start is another owner
	p, err := s.ifacePath()
	if err != nil {
		return fmt.Errorf("the car's wpa_supplicant: %v", err)
	}
	m, err := s.getAll(p, wpaDBusIface)
	if err != nil {
		return fmt.Errorf("the car's wpa_supplicant: %v", err)
	}
	s.path, s.at, s.ours, s.freqOn, s.lim, s.pending = p, time.Now(), map[objPath]string{}, map[objPath]string{}, map[objPath]bool{}, nil
	s.noFreq, s.noLimit, s.owner = false, false, owner
	for _, n := range paths(m, "Networks") {
		if s.tagged(n) {
			s.call(p, wpaDBusIface, "RemoveNetwork", "o", n)
		}
	}
	if err := s.addSaved(); err != nil {
		s.dropOurs()
		s.path, s.at, s.owner = "", time.Time{}, ""
		s.closeBus()
		return err
	}
	logf("wifi: using the car's wpa_supplicant on %s", s.iface)
	return nil
}

// nameOwner is the unique bus name of the car's supplicant. With s.mu held.
func (s *carSupplicant) nameOwner() (string, error) {
	if err := s.connect(); err != nil {
		return "", err
	}
	r, err := s.bus.call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "GetNameOwner", "s", wpaDBus)
	if err != nil {
		if dbusErrorName(err) == "" {
			s.closeBus()
		}
		return "", err
	}
	if len(r) == 0 {
		return "", errors.New("GetNameOwner: no reply value")
	}
	name, _ := r[0].(string)
	if name == "" {
		return "", errors.New("GetNameOwner: no name")
	}
	return name, nil
}

// checkOwner looks whether the car's supplicant started again since ensure
// added our networks (another unique bus name). The new one has none of
// ours, and its object paths may name its own networks, so everything
// known of the old one is dropped, never sent to the new one; status then
// reports the interface lost once (the provider looks at the car's use and
// takes the interface again, adding ours anew). A check that fails changes
// nothing. With s.mu held.
func (s *carSupplicant) checkOwner() {
	if s.path == "" {
		return
	}
	owner, err := s.nameOwner()
	switch {
	case err != nil:
	case s.owner == "":
		s.owner = owner
	case owner != s.owner:
		logf("wifi: the car's wpa_supplicant started again (%s, was %s): our networks went with it", owner, s.owner)
		s.path, s.owner, s.pending, s.restarted = "", "", nil, true
		s.closeBus()
		s.ours, s.freqOn, s.lim = map[objPath]string{}, map[objPath]string{}, map[objPath]bool{}
		s.clearTick()
	}
}

// addSaved adds every saved network, enabled, with the scan_freq hold
// gave, and has the supplicant look for them. With s.mu held.
func (s *carSupplicant) addSaved() error {
	nets, err := s.readSaved()
	if err != nil {
		return err
	}
	for _, n := range nets {
		if _, err := s.add(n, !s.quiet, false); err != nil {
			return err
		}
	}
	// Reassociate would put ours ahead of a network the car just added
	if car, err := s.carNetwork(); len(nets) > 0 && !s.quiet && !car && err == nil {
		s.call(s.path, wpaDBusIface, "Reassociate", "")
	}
	return nil
}

// add puts n into the car's supplicant, in its memory only: on 2.4 GHz
// only with n.band24 (freq_list), and with the scan_freq its automatic
// scans keep to (wantScan; asked: a join the owner asked for, whose scans
// cover every channel it may join on). A supplicant that refuses the
// freq_list gets n on every band, and no freq_list again.
func (s *carSupplicant) add(n savedNet, enabled, asked bool) (objPath, error) {
	limit := n.band24 && !s.noLimit
	scanFreq := s.wantScan(limit)
	if asked {
		scanFreq = ""
		if limit {
			scanFreq = freqList(freqs24)
		}
	}
	props := dbusProps{
		{"ssid", dbusVariant{"ay", []byte(n.ssid)}},
		{"scan_ssid", dbusVariant{"u", uint32(1)}}, // hidden and sleeping hotspots answer a directed probe
		{"priority", dbusVariant{"i", int32(n.priority)}},
		{"id_str", dbusVariant{"s", carTag}},
	}
	switch {
	case n.open:
		props = append(props, dbusProp{"key_mgmt", dbusVariant{"s", "NONE"}})
	case n.raw != nil:
		props = append(props, dbusProp{"key_mgmt", dbusVariant{"s", "WPA-PSK"}}, dbusProp{"psk", dbusVariant{"ay", n.raw}})
	default:
		props = append(props, dbusProp{"key_mgmt", dbusVariant{"s", "WPA-PSK"}}, dbusProp{"psk", dbusVariant{"s", n.psk}})
	}
	if enabled {
		props = append(props, dbusProp{"disabled", dbusVariant{"u", uint32(0)}})
	}
	if scanFreq != "" {
		props = append(props, dbusProp{"scan_freq", dbusVariant{"s", scanFreq}})
	}
	if limit {
		props = append(props, dbusProp{"freq_list", dbusVariant{"s", freqList(freqs24)}})
	}
	r, err := s.call(s.path, wpaDBusIface, "AddNetwork", "a{sv}", props)
	if err != nil && limit && dbusErrorName(err) != "" {
		logf("wifi: the car's wpa_supplicant: AddNetwork with freq_list: %v; on every band instead", err)
		s.noLimit = true
		return s.add(n, enabled, asked)
	}
	if err != nil {
		return "", fmt.Errorf("the car's wpa_supplicant: AddNetwork: %v", err)
	}
	var p objPath
	if len(r) > 0 {
		p, _ = r[0].(objPath)
	}
	if p == "" {
		return "", errors.New("the car's wpa_supplicant: AddNetwork: no network")
	}
	s.ours[p], s.freqOn[p], s.lim[p] = n.ssid, scanFreq, limit
	return p, nil
}

// wantScan is the scan_freq a network of ours gets: hold's while the car's
// Wi-Fi is in use, else the 2.4 GHz channels for one on 2.4 GHz only.
// With s.mu held.
func (s *carSupplicant) wantScan(limit bool) string {
	switch {
	case s.scanFreq != "":
		return s.scanFreq
	case limit:
		return freqList(freqs24)
	}
	return ""
}

// dropOurs removes our networks from the car's supplicant. With s.mu held.
func (s *carSupplicant) dropOurs() {
	for n := range s.ours {
		s.call(s.path, wpaDBusIface, "RemoveNetwork", "o", n)
		delete(s.ours, n)
		delete(s.freqOn, n)
		delete(s.lim, n)
	}
}

// stop removes our networks and leaves a network of ours disconnected; a
// network of the car's stays as the car has it.
func (s *carSupplicant) stop() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.checkOwner()
	if s.path != "" {
		cur := objPath("")
		if m, err := s.getAll(s.path, wpaDBusIface); err == nil {
			cur, _ = prop[objPath](m, "CurrentNetwork")
		}
		_, onOurs := s.ours[cur]
		s.dropOurs()
		// a network the car added stays free to join
		if car, err := s.carNetwork(); onOurs && !car && err == nil {
			s.call(s.path, wpaDBusIface, "Disconnect", "")
		}
		logf("wifi: removed our networks from the car's wpa_supplicant on %s", s.iface)
	}
	s.path, s.pending, s.quiet, s.scanFreq = "", nil, false, ""
	s.owner, s.at, s.restarted = "", time.Time{}, false
	s.clearTick()
	s.closeBus()
}

func (s *carSupplicant) isRunning() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.path != ""
}

func (s *carSupplicant) ready() bool { return s.isRunning() }

// upFor is how long since ensure last added our networks to the car's
// supplicant; a supplicant found started again keeps it until stop or the
// next ensure.
func (s *carSupplicant) upFor() time.Duration {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.at.IsZero() {
		return 0
	}
	return time.Since(s.at)
}

func (s *carSupplicant) takeSetAside() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	t := s.setAside
	s.setAside = false
	return t
}

// status is what the supplicant's STATUS gives the provider: wpa_state, and
// the network's ssid on a network of ours.
func (s *carSupplicant) status() map[string]string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.inTick || s.tickProps == nil {
		s.checkOwner()
	}
	if s.path == "" {
		if s.restarted {
			s.restarted = false
			return map[string]string{"wpa_state": "INTERFACE_DISABLED"}
		}
		return map[string]string{}
	}
	m, err := s.ifaceProps()
	if err != nil {
		if dbusErrorName(err) == "org.freedesktop.DBus.Error.UnknownObject" ||
			dbusErrorName(err) == "org.freedesktop.DBus.Error.UnknownMethod" {
			// the car's supplicant let the interface go (driver reloaded)
			return map[string]string{"wpa_state": "INTERFACE_DISABLED"}
		}
		return map[string]string{}
	}
	st, _ := prop[string](m, "State")
	out := map[string]string{"wpa_state": strings.ToUpper(st)}
	cur, _ := prop[objPath](m, "CurrentNetwork")
	if ssid, ok := s.ours[cur]; ok {
		out["ssid"] = ssid
	}
	return out
}

func (s *carSupplicant) signal() (int, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.path == "" {
		return 0, false
	}
	m, err := s.ifaceProps()
	if err != nil {
		return 0, false
	}
	bss, _ := prop[objPath](m, "CurrentBSS")
	if bss == "" || bss == "/" {
		return 0, false
	}
	bm, err := s.bssProps(bss)
	if err != nil {
		return 0, false
	}
	sig, ok := prop[int16](bm, "Signal")
	return int(sig), ok
}

// freq is the frequency (MHz) of the access point the interface is on, 0
// none or not known: CurrentBSS and its Frequency from cached interface/BSS
// properties when available.
func (s *carSupplicant) freq() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.path == "" {
		return 0
	}
	m, err := s.ifaceProps()
	if err != nil {
		return 0
	}
	bss, _ := prop[objPath](m, "CurrentBSS")
	if bss == "" || bss == "/" {
		return 0
	}
	bm, err := s.bssProps(bss)
	if err != nil {
		return 0
	}
	f, _ := prop[uint16](bm, "Frequency")
	return int(f)
}

func (s *carSupplicant) scan() error { return s.scanFor(nil, false) }

// carScanSSIDs saved networks at most get a directed probe in a scan: the
// driver takes a few SSIDs a scan.
const carScanSSIDs = 4

// scanFor asks for a scan of freqs (nil: every channel). directed: with a
// probe for the first saved networks (wpa.conf's order) besides the
// wildcard, as scan_ssid=1 has the supplicant's own scans send.
func (s *carSupplicant) scanFor(freqs []int, directed bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.path == "" {
		return errors.New("the car's wpa_supplicant: not in use")
	}
	args := dbusProps{{"Type", dbusVariant{"s", "active"}}}
	if directed {
		nets, _ := s.readSaved()
		l := [][]byte{{}}
		for i := 0; i < len(nets) && i < carScanSSIDs; i++ {
			l = append(l, []byte(nets[i].ssid))
		}
		args = append(args, dbusProp{"SSIDs", dbusVariant{"aay", l}})
	}
	if len(freqs) > 0 {
		ch := make([][2]uint32, len(freqs))
		for i, f := range freqs {
			ch[i] = [2]uint32{uint32(f), 20}
		}
		args = append(args, dbusProp{"Channels", dbusVariant{"a(uu)", ch}})
	}
	_, err := s.call(s.path, wpaDBusIface, "Scan", "a{sv}", args)
	s.clearTick()
	// rejected: it is scanning anyway
	if err != nil && dbusErrorName(err) != wpaDBusIface+".ScanError" {
		return fmt.Errorf("scan: %v", err)
	}
	return nil
}

// seen is the first saved network (wpa.conf's order) of ours that a scan
// saw within the last age, "" none, and whether the supplicant reports a
// scan under way.
func (s *carSupplicant) seen(age time.Duration) (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.path == "" {
		return "", false
	}
	m, err := s.ifaceProps()
	if err != nil {
		return "", false
	}
	scanning, _ := prop[bool](m, "Scanning")
	have := map[string]bool{}
	for _, b := range paths(m, "BSSs") {
		bm, err := s.bssProps(b)
		if err != nil {
			continue
		}
		ssid, _ := prop[[]byte](bm, "SSID")
		// a supplicant without Age: any BSS it lists
		if a, ok := prop[uint32](bm, "Age"); !ok || time.Duration(a)*time.Second <= age {
			have[string(ssid)] = true
		}
	}
	nets, _ := s.readSaved()
	for _, n := range nets {
		if !have[n.ssid] {
			continue
		}
		for _, name := range s.ours {
			if name == n.ssid {
				return n.ssid, scanning
			}
		}
	}
	return "", scanning
}

// pick selects our network for the saved ssid, as join does but with the
// network kept as it is (its scan_freq too), so that the supplicant joins
// it from the scan just made. Nothing is saved: joined turns the other
// networks of ours on again, reload drops what it set up.
func (s *carSupplicant) pick(ssid string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.path == "" {
		return errors.New("the car's wpa_supplicant: not in use")
	}
	// SelectNetwork would switch off a network the car just added
	if car, err := s.carNetwork(); err != nil || car {
		if err != nil {
			return err
		}
		return fmt.Errorf("the car has a network of its own on %s", s.iface)
	}
	for p, name := range s.ours {
		if name != ssid {
			continue
		}
		if _, err := s.call(s.path, wpaDBusIface, "SelectNetwork", "o", p); err != nil {
			return fmt.Errorf("the car's wpa_supplicant: SelectNetwork: %v", err)
		}
		// signals before its reply were of what the supplicant did before
		s.joinCode, s.joinKeys = 0, false
		s.clearTick()
		s.pending = nil
		return nil
	}
	return fmt.Errorf("%s is not in the car's wpa_supplicant", ssid)
}

// saved maps the saved names to their place in wpa.conf.
func (s *carSupplicant) saved() map[string]int {
	s.mu.Lock()
	defer s.mu.Unlock()
	nets, _ := s.readSaved()
	m := map[string]int{}
	for i, n := range nets {
		m[n.ssid] = i
	}
	return m
}

// networks is the supplicant's newest scan, marked with the saved
// networks, the saved names, and each name's bands in the scan.
func (s *carSupplicant) networks() ([]wifiNetwork, []string, map[string]int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	saved, _ := s.readSaved()
	names := make([]string, 0, len(saved))
	have := map[string]bool{}
	for _, n := range saved {
		names = append(names, n.ssid)
		have[n.ssid] = true
	}
	sort.Strings(names)
	var rows []wifiNetwork
	if s.path != "" {
		if m, err := s.ifaceProps(); err == nil {
			for _, b := range paths(m, "BSSs") {
				bm, err := s.bssProps(b)
				if err != nil {
					continue
				}
				ssid, _ := prop[[]byte](bm, "SSID")
				sig, _ := prop[int16](bm, "Signal")
				privacy, _ := prop[bool](bm, "Privacy")
				freq, _ := prop[uint16](bm, "Frequency")
				rows = append(rows, wifiNetwork{SSID: string(ssid), Signal: int(sig), Secure: privacy, bands: bandBit(int(freq))})
			}
		}
	}
	nets, bands := bestNetworksWithBands(rows)
	for i := range nets {
		nets[i].Saved = have[nets[i].SSID]
	}
	return nets, names, bands
}

// limited is the saved networks joined on 2.4 GHz only.
func (s *carSupplicant) limited() map[string]bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	nets, _ := s.readSaved()
	out := map[string]bool{}
	for _, n := range nets {
		out[n.ssid] = n.band24
	}
	return out
}

// limit puts a saved network on 2.4 GHz only, or on every band, in
// wpa.conf and on our network for it in the car's supplicant (an
// association stays: WPA-PSK keeps no PMKSA for the change to flush). A
// supplicant that refuses the freq_list keeps ours on every band; one that
// refuses to clear it has the network added again, unless it is joined.
// Reports whether it is on 2.4 GHz only now.
func (s *carSupplicant) limit(ssid string, on bool) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	nets, err := s.readSaved()
	if err != nil {
		return false, err
	}
	on = on && !s.noLimit
	found, changed := false, false
	for i := range nets {
		if nets[i].ssid == ssid {
			found, changed = true, changed || nets[i].band24 != on
			nets[i].band24 = on
		}
	}
	if !found {
		return false, fmt.Errorf("%s is not saved", ssid)
	}
	if changed {
		if err := s.writeSaved(nets); err != nil {
			return !on, err
		}
	}
	list := ""
	if on {
		list = freqList(freqs24)
	}
	for p, name := range s.ours {
		if name != ssid || s.lim[p] == on {
			continue
		}
		err := s.setNetProps(p, dbusProps{{"freq_list", dbusVariant{"s", list}}, {"scan_freq", dbusVariant{"s", s.wantScan(on)}}})
		switch {
		case err == nil:
			s.lim[p], s.freqOn[p] = on, s.wantScan(on)
		case on:
			logf("wifi: %v; our networks on every band", err)
			s.noLimit = true
			return false, s.limitOff(nets)
		case !s.onNetwork(p):
			logf("wifi: %v; adding the network again", err)
			s.readd(p)
		}
		break
	}
	return on, nil
}

// limitOff saves every network on every band, after the supplicant
// refused a freq_list. With s.mu held.
func (s *carSupplicant) limitOff(nets []savedNet) error {
	for i := range nets {
		nets[i].band24 = false
	}
	return s.writeSaved(nets)
}

// join adds the network with the password given (or as saved, or open)
// and selects it, which keeps the other networks off until joined or
// reloaded. A network of ours for the same name goes first, so that only
// an association with this password reaches COMPLETED. Nothing is saved
// yet: joined saves, reload drops it.
func (s *carSupplicant) join(ssid, psk string, open, limit24 bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.checkOwner() // a request between ticks: never an old network to a new supplicant
	if s.path == "" {
		return errors.New("the car's wpa_supplicant: not in use")
	}
	// SelectNetwork would switch off a network the car just added
	if car, err := s.carNetwork(); err != nil || car {
		if err != nil {
			return err
		}
		return fmt.Errorf("the car has a network of its own on %s", s.iface)
	}
	saved, err := s.readSaved()
	if err != nil {
		return err
	}
	n := savedNet{ssid: ssid, psk: psk}
	have := false
	for _, x := range saved {
		if x.ssid == ssid {
			have = true
			if psk == "" {
				n = x
			}
		}
	}
	n.band24 = limit24
	if !have && psk == "" {
		if !open {
			return fmt.Errorf("%s needs a password", ssid)
		}
		n.open = true
	}
	// the newest choice first among the saved ones
	n.priority = int(time.Now().Unix() / 60)
	for p, name := range s.ours {
		if name == ssid {
			s.call(s.path, wpaDBusIface, "RemoveNetwork", "o", p)
			delete(s.ours, p)
			delete(s.freqOn, p)
			delete(s.lim, p)
		}
	}
	if err := s.selectNew(n); err != nil {
		return err
	}
	// signals before SelectNetwork's reply were of what the supplicant did before
	s.joinCode, s.joinKeys = 0, false
	return nil
}

// selectNew adds n for a join the owner asked for and selects it. With
// s.mu held.
func (s *carSupplicant) selectNew(n savedNet) error {
	p, err := s.add(n, false, true)
	if err != nil {
		return err
	}
	if _, err := s.call(s.path, wpaDBusIface, "SelectNetwork", "o", p); err != nil {
		return fmt.Errorf("the car's wpa_supplicant: SelectNetwork: %v", err)
	}
	s.clearTick()
	n.band24 = s.lim[p]
	s.pending = &n
	return nil
}

// widen has the join under way go on on every band.
func (s *carSupplicant) widen() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.path == "" || s.pending == nil {
		return nil
	}
	n := *s.pending
	n.band24 = false
	for p, name := range s.ours {
		if name == n.ssid {
			s.call(s.path, wpaDBusIface, "RemoveNetwork", "o", p)
			delete(s.ours, p)
			delete(s.freqOn, p)
			delete(s.lim, p)
		}
	}
	return s.selectNew(n)
}

// failure is why the join under way has not joined, from the supplicant's
// signals since it started (onSignal): a join that reached the 4-way
// handshake without joining had its password refused (the supplicant's own
// WRONG_KEY rule); else the status code of the association refused last.
func (s *carSupplicant) failure() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	switch {
	case s.joinKeys:
		return wrongPassword
	case s.joinCode != 0:
		return fmt.Sprintf("association rejected, status %d", s.joinCode)
	}
	return ""
}

// joined keeps what join set up: every network of ours on again, the
// joined one saved.
func (s *carSupplicant) joined() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for p := range s.ours {
		if err := s.setEnabled(p); err != nil {
			return err
		}
	}
	s.quiet = false
	if s.pending == nil {
		return nil
	}
	n := *s.pending
	s.pending = nil
	nets, err := s.readSaved()
	if err != nil {
		return err
	}
	out := []savedNet{n}
	for _, x := range nets {
		if x.ssid != n.ssid {
			out = append(out, x)
		}
	}
	return s.writeSaved(out)
}

func (s *carSupplicant) setEnabled(p objPath) error { return s.setNetEnabled(p, true) }

func (s *carSupplicant) setNetEnabled(p objPath, on bool) error {
	_, err := s.call(p, "org.freedesktop.DBus.Properties", "Set", "ssv", wpaDBusNet, "Enabled", dbusVariant{"b", on})
	if err != nil {
		return fmt.Errorf("the car's wpa_supplicant: set a network's Enabled: %v", err)
	}
	return nil
}

// hold limits the supplicant's own scans for our networks (wifi.go,
// scanHold). While it only searches and the uplink is online on a device
// that outranks Wi-Fi, or the car's Wi-Fi is in use, ours are off (with
// none enabled the supplicant logs "No enabled networks - do not scan" and
// goes inactive): the chip runs its two cores in RSDB Auto mode, switching
// modes and moving interfaces between cores for a scan, so a scan of the
// band the phone is not on still reaches the car's groups. While the car's
// Wi-Fi is in use and ours are on (joined or joining), their scan_freq
// keeps the supplicant's scans for them to the band the groups are not on
// (with every enabled network carrying one, its automatic scans keep to
// those channels; a scan request and a join the owner asked for still
// cover them all). Only ours, in the supplicant's memory: the car's
// networks and its P2P groups are other objects. A network of ours keeps an
// association while its scan_freq changes (WPA-PSK keeps no PMKSA for the
// change to flush). A supplicant that refuses a scan_freq is not asked
// again; one that refuses to clear it has that network added again, unless
// it is joined (then on a later call). Reports whether ours are off.
func (s *carSupplicant) hold(h scanHold) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.path == "" {
		return false
	}
	want := ""
	if h.inUse && !s.noFreq {
		if other := otherBand(h.band); other != nil {
			want = freqList(append(slices.Clone(other), h.same...))
		}
	}
	if want != s.scanFreq {
		s.scanFreq = want
		if want != "" {
			also := ""
			for _, f := range h.same {
				also += fmt.Sprintf(" and %d MHz", f)
			}
			logf("wifi: automatic scans on %s for a joined network keep to %s%s %s", s.iface, bandName(7-h.band), also, during(h.session))
		} else {
			logf("wifi: automatic scans on %s on every channel", s.iface)
		}
	}
	for p := range s.ours {
		want := s.wantScan(s.lim[p])
		if s.freqOn[p] == want {
			continue
		}
		err := s.setNetProps(p, dbusProps{{"scan_freq", dbusVariant{"s", want}}})
		switch {
		case err == nil:
			s.freqOn[p] = want
			continue
		case s.scanFreq != "":
			logf("wifi: %v; scans for a joined network on every channel %s", err, during(h.session))
			s.noFreq, s.scanFreq = true, ""
		case s.onNetwork(p):
			continue // joined, or can't tell: on a later call
		default:
			logf("wifi: %v; adding the network again", err)
			s.readd(p)
		}
		break
	}
	off := h.idle && (h.other || h.inUse)
	s.setOff(off)
	return s.quiet
}

// onNetwork: the interface is on network p, or the supplicant can't say.
// With s.mu held.
func (s *carSupplicant) onNetwork(p objPath) bool {
	m, err := s.getAll(s.path, wpaDBusIface)
	if err != nil {
		return true
	}
	cur, _ := prop[objPath](m, "CurrentNetwork")
	return cur == p
}

// readd removes one of our networks and adds it again from wpa.conf, as
// addSaved would. With s.mu held.
func (s *carSupplicant) readd(p objPath) {
	ssid := s.ours[p]
	s.call(s.path, wpaDBusIface, "RemoveNetwork", "o", p)
	delete(s.ours, p)
	delete(s.freqOn, p)
	delete(s.lim, p)
	nets, _ := s.readSaved()
	for _, n := range nets {
		if n.ssid == ssid {
			if _, err := s.add(n, !s.quiet, false); err != nil {
				logf("wifi: %v", err)
			}
		}
	}
}

func (s *carSupplicant) setNetProps(p objPath, props dbusProps) error {
	_, err := s.call(p, "org.freedesktop.DBus.Properties", "Set", "ssv", wpaDBusNet, "Properties", dbusVariant{"a{sv}", props})
	if err != nil {
		return fmt.Errorf("the car's wpa_supplicant: set a network's %s: %v", props[0].key, err)
	}
	return nil
}

// During P2P power-up leave the networks' channel settings alone.
func (s *carSupplicant) pauseScans() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.setOff(true)
}

// setOff turns our networks off or back on. A failed Set is tried again on
// the next call. With s.mu held.
func (s *carSupplicant) setOff(on bool) {
	if s.quiet == on || on && len(s.ours) == 0 {
		return
	}
	for p := range s.ours {
		if err := s.setNetEnabled(p, !on); err != nil {
			logf("wifi: %v", err)
			return
		}
	}
	s.quiet = on
	if on {
		logf("wifi: saved networks paused on %s: no automatic scans", s.iface)
	} else {
		logf("wifi: saved networks on again on %s", s.iface)
	}
}

// groupFreq is the frequency (MHz) of the car's P2P group on ifname, from
// the car's supplicant (read only): the group interface's Group, and its
// Frequency.
func (s *carSupplicant) groupFreq(ifname string) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	r, err := s.call(wpaDBusPath, wpaDBus, "GetInterface", "s", ifname)
	if err != nil {
		return 0, err
	}
	var ip objPath
	if len(r) > 0 {
		ip, _ = r[0].(objPath)
	}
	if ip == "" {
		return 0, errors.New("GetInterface: not an object path")
	}
	g, err := s.getProp(ip, wpaDBusP2P, "Group")
	if err != nil {
		return 0, err
	}
	gp, _ := g.(objPath)
	if gp == "" || gp == "/" {
		return 0, fmt.Errorf("%s is in no P2P group", ifname)
	}
	f, err := s.getProp(gp, wpaDBusGroup, "Frequency")
	if err != nil {
		return 0, err
	}
	switch v := f.(type) {
	case uint16:
		return int(v), nil
	case uint32:
		return int(v), nil
	case int32:
		return int(v), nil
	}
	return 0, fmt.Errorf("%s's group: Frequency is %T", ifname, f)
}

// With s.mu held.
func (s *carSupplicant) getProp(path objPath, iface, name string) (any, error) {
	r, err := s.call(path, "org.freedesktop.DBus.Properties", "Get", "ss", iface, name)
	if err != nil {
		return nil, err
	}
	if len(r) == 0 {
		return nil, fmt.Errorf("D-Bus: Get %s: no reply value", name)
	}
	v, ok := r[0].(dbusVariant)
	if !ok {
		return nil, fmt.Errorf("D-Bus: Get %s: not a variant", name)
	}
	return v.val, nil
}

// reload drops what join set up: our networks are the saved ones again.
func (s *carSupplicant) reload() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.checkOwner()
	s.pending = nil
	s.clearTick()
	if s.path == "" {
		return nil
	}
	s.dropOurs()
	return s.addSaved()
}

func (s *carSupplicant) forget(ssid string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.checkOwner() // a request between ticks: never an old network to a new supplicant
	nets, err := s.readSaved()
	if err != nil {
		return err
	}
	var out []savedNet
	for _, n := range nets {
		if n.ssid != ssid {
			out = append(out, n)
		}
	}
	if len(out) == len(nets) {
		return fmt.Errorf("%s is not saved", ssid)
	}
	for p, name := range s.ours {
		if name == ssid {
			s.call(s.path, wpaDBusIface, "RemoveNetwork", "o", p)
			delete(s.ours, p)
			delete(s.freqOn, p)
			delete(s.lim, p)
		}
	}
	return s.writeSaved(out)
}

// ---- wpa.conf ----

// wpaConfCache caches parsed wpa.conf networks keyed by (mtime, size).
type wpaConfCache struct {
	have  bool
	mtime time.Time
	size  int64
	nets  []savedNet
}

type wpaConfParseError struct{ err error }

func (e wpaConfParseError) Error() string { return e.err.Error() }
func (e wpaConfParseError) Unwrap() error { return e.err }

func (c *wpaConfCache) invalidate() {
	c.have = false
	c.nets = nil
}

func (c *wpaConfCache) read(path string) ([]savedNet, error) {
	fi, err := os.Stat(path)
	if err != nil {
		c.invalidate()
		return nil, err
	}
	if c.have && fi.ModTime().Equal(c.mtime) && fi.Size() == c.size {
		return slices.Clone(c.nets), nil
	}
	b, err := os.ReadFile(path)
	if err != nil {
		c.invalidate()
		return nil, err
	}
	nets, err := parseWPAConf(b)
	if err != nil {
		c.invalidate()
		return nil, wpaConfParseError{err}
	}
	c.have, c.mtime, c.size, c.nets = true, fi.ModTime(), fi.Size(), nets
	return slices.Clone(nets), nil
}

// readSaved reads the saved networks, highest priority first. A file it
// can't read is set aside to wpa.conf.bad. With s.mu held.
func (s *carSupplicant) readSaved() ([]savedNet, error) {
	nets, err := s.confCache.read(s.conf)
	if os.IsNotExist(err) {
		return nil, nil
	}
	var pe wpaConfParseError
	if errors.As(err, &pe) {
		if os.Rename(s.conf, s.conf+".bad") == nil {
			logf("wifi: could not read %s (%v); moved to %s.bad", s.conf, pe.err, s.conf)
			s.setAside = true
		}
		return nil, nil
	}
	return nets, err
}

// writeSaved writes wpa.conf as wpa_supplicant's SAVE_CONFIG would, in a
// folder only root can read.
func (s *carSupplicant) writeSaved(nets []savedNet) error {
	dir := filepath.Dir(s.conf)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	if err := os.Chmod(dir, 0700); err != nil {
		return err
	}
	var b bytes.Buffer
	fmt.Fprintf(&b, "ctrl_interface=%s\nupdate_config=1\nap_scan=1\n", s.ctrl)
	for _, n := range nets {
		b.WriteString("\nnetwork={\n")
		fmt.Fprintf(&b, "\tssid=%s\n\tscan_ssid=1\n", confString([]byte(n.ssid)))
		switch {
		case n.open:
			b.WriteString("\tkey_mgmt=NONE\n")
		case n.raw != nil:
			fmt.Fprintf(&b, "\tpsk=%s\n\tkey_mgmt=WPA-PSK WPA-PSK-SHA256 SAE\n\tieee80211w=1\n", hex.EncodeToString(n.raw))
		default:
			fmt.Fprintf(&b, "\tpsk=\"%s\"\n\tkey_mgmt=WPA-PSK WPA-PSK-SHA256 SAE\n\tieee80211w=1\n", n.psk)
		}
		if n.band24 {
			fmt.Fprintf(&b, "\tfreq_list=%s\n\tscan_freq=%s\n", freqList(freqs24), freqList(freqs24))
		}
		fmt.Fprintf(&b, "\tpriority=%d\n}\n", n.priority)
	}
	if err := writeFileDurable(s.conf, b.Bytes(), 0600); err != nil {
		return err
	}
	s.confCache.invalidate()
	return nil
}

// confString is a name as SAVE_CONFIG writes it: printable ASCII quoted,
// anything else in hex.
func confString(b []byte) string {
	for _, c := range b {
		if c < 32 || c > 126 {
			return hex.EncodeToString(b)
		}
	}
	return `"` + string(b) + `"`
}

// parseWPAConf reads the network blocks of a wpa.conf: a line ends at a '#'
// outside quotes (wpa_config_get_line); a quoted value is the text between
// the first and the last '"', any other a hex string.
func parseWPAConf(b []byte) ([]savedNet, error) {
	var nets []savedNet
	var cur map[string]string
	sc := bufio.NewScanner(bytes.NewReader(b))
	for line := 1; sc.Scan(); line++ {
		l := strings.TrimSpace(cutComment(sc.Text()))
		switch {
		case l == "":
		case l == "network={":
			if cur != nil {
				return nil, fmt.Errorf("line %d: network inside a network", line)
			}
			cur = map[string]string{}
		case l == "}":
			if cur == nil {
				return nil, fmt.Errorf("line %d: } outside a network", line)
			}
			n, err := savedFrom(cur)
			if err != nil {
				return nil, fmt.Errorf("line %d: %v", line, err)
			}
			nets = append(nets, n)
			cur = nil
		case cur != nil:
			k, v, ok := strings.Cut(l, "=")
			if !ok {
				return nil, fmt.Errorf("line %d: no =", line)
			}
			cur[strings.TrimSpace(k)] = strings.TrimSpace(v)
		}
	}
	if cur != nil {
		return nil, errors.New("a network without }")
	}
	sort.SliceStable(nets, func(i, j int) bool { return nets[i].priority > nets[j].priority })
	return nets, sc.Err()
}

func cutComment(l string) string {
	quoted := false
	for i := 0; i < len(l); i++ {
		switch {
		case l[i] == '"':
			quoted = !quoted
		case l[i] == '#' && !quoted:
			return l[:i]
		}
	}
	return l
}

func confValue(v string) ([]byte, error) {
	if strings.HasPrefix(v, `"`) {
		end := strings.LastIndex(v, `"`)
		if end == 0 {
			return nil, errors.New("an unclosed quote")
		}
		return []byte(v[1:end]), nil
	}
	return hex.DecodeString(v)
}

func savedFrom(kv map[string]string) (savedNet, error) {
	ssid, err := confValue(kv["ssid"])
	if err != nil || len(ssid) == 0 || len(ssid) > 32 {
		return savedNet{}, errors.New("a network without a valid ssid")
	}
	// either line: an mgu-wpa without wpa-mgu-save-freq-list.patch saved
	// the scan_freq only
	n := savedNet{ssid: string(ssid), band24: only24(kv["freq_list"]) || only24(kv["scan_freq"])}
	n.priority, _ = strconv.Atoi(kv["priority"])
	switch psk := kv["psk"]; {
	case strings.HasPrefix(psk, `"`):
		v, err := confValue(psk)
		if err != nil {
			return savedNet{}, err
		}
		n.psk = string(v)
	case psk != "":
		raw, err := hex.DecodeString(psk)
		if err != nil || len(raw) != 32 {
			return savedNet{}, errors.New("a psk neither a passphrase nor 64 hex digits")
		}
		n.raw = raw
	case kv["key_mgmt"] == "NONE":
		n.open = true
	default:
		return savedNet{}, errors.New("a network without a psk")
	}
	return n, nil
}

// removeCarNetworks removes the networks a killed run tagged as ours from
// the car's supplicant on iface (cleanup at start and stop).
func removeCarNetworks(iface string) {
	s := newCarSupplicant(iface, "", "")
	s.mu.Lock()
	defer s.mu.Unlock()
	defer s.closeBus()
	p, err := s.ifacePath()
	if err != nil {
		return
	}
	m, err := s.getAll(p, wpaDBusIface)
	if err != nil {
		return
	}
	for _, n := range paths(m, "Networks") {
		if s.tagged(n) {
			s.call(p, wpaDBusIface, "RemoveNetwork", "o", n)
			logf("wifi: removed a network a previous run left in the car's wpa_supplicant")
		}
	}
}
