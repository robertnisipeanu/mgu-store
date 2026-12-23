package main

// Which radio a network interface is on, and when the car has set up its
// own Wi-Fi on the radio the provider takes (wifi.go).
//
// A radio the car also uses (the car's wlan0 on the Broadcom units, or our
// interface on the same wiphy as an interface of the car's that is not
// switched down) is taken, after the unit starts, only once the car has its
// Wi-Fi up there: one of its P2P groups (its hotspot, wireless CarPlay or
// Android Auto) is on the radio, or the unit's start-up is over (systemd's
// boot job queue has emptied). A phone does not have to be connected.
// Joining and scanning on the radio while the car is still setting its
// groups up can keep them from coming up. Once taken, the radio is never
// held back again by this; carBack holds every take of it until the car's
// P2P is powered.

import (
	"bufio"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

// carWiFiStarting is the reason Wi-Fi shows while the car sets its Wi-Fi up.
const carWiFiStarting = "waiting for the car's Wi-Fi to start"

const (
	connmanDBus    = "net.connman"
	connmanP2PPath = "/net/connman/technology/p2p"
)

var errWaitingForWFD = errors.New(carWiFiStarting)

// NXP gives the station and wfd0 different radios but connman reports one
// Wi-Fi power state. Unblocking the station first can report Wi-Fi on while
// the car's Wi-Fi Direct radio is still blocked. Allow the car its startup
// check (about 12 s after resume), including when Wi-Fi is saved off.
// Bound the wait so a car with Wi-Fi off can still get Store updates.
func (p *wifiProvider) waitForWFD(station string) bool {
	const limit = 15 * time.Second
	if time.Since(p.nxpStart) >= limit {
		return false
	}
	radio := phyOf(p.sys, "wfd0")
	if radio == "" || radio == phyOf(p.sys, p.iface) {
		return false
	}
	switches, _ := filepath.Glob(filepath.Join(radio, "rfkill*"))
	for _, r := range switches {
		if v, _ := readSysctl(filepath.Join(r, "soft")); v == "1" {
			if !p.nxpLogged {
				p.nxpLogged = true
				logf("wifi: %s: wfd0 (%s) and %s (%s) blocked, startup window %s",
					carWiFiStarting, filepath.Base(r), p.iface, filepath.Base(station), limit)
			}
			return true
		}
	}
	return false
}

// wifiBackMax: carBack holds the radio no longer than this, even when
// connman never reports its P2P powered (replaced by tests).
var wifiBackMax = 2 * time.Minute

// wifiStartMax: Wi-Fi is not held back by carStarting once the unit has been
// up this long (the service this long, when the uptime can't be read), even
// when neither of the car's signs came (replaced by tests).
var wifiStartMax = 4 * time.Minute

// phyOf is the wiphy that the network interface name is on (its resolved
// sysfs path), "" when it can't be read.
func phyOf(sys, name string) string {
	p, err := filepath.EvalSymlinks(filepath.Join(sys, name, "phy80211"))
	if err != nil {
		return ""
	}
	return p
}

// sharesRadio: an interface of ifaces is on the radio of iface. seen, when
// not nil, keeps each one's radio while it can be read, for an interface
// gone since. A radio that can't be read counts as shared, and so does an
// empty list.
func sharesRadio(sys, iface string, ifaces []string, seen map[string]string) bool {
	own := phyOf(sys, iface)
	if own == "" || len(ifaces) == 0 {
		return true
	}
	shared := false
	for _, n := range ifaces {
		ph := phyOf(sys, n)
		switch {
		case ph != "" && seen != nil:
			seen[n] = ph
		case ph == "":
			ph = seen[n]
		}
		shared = shared || ph == "" || ph == own
	}
	return shared
}

// radioMates are the other network interfaces on iface's radio that may be
// the car's: all but those switched down. The NXP driver makes an access
// point and a P2P interface (muap0, mwfd0) on wlan1's radio that the car
// never brings up; its own Wi-Fi is all on the other radio.
func radioMates(sys, iface string) []string {
	own := phyOf(sys, iface)
	if own == "" {
		return nil
	}
	ents, _ := os.ReadDir(sys)
	var out []string
	for _, e := range ents {
		if n := e.Name(); n != iface && phyOf(sys, n) == own && !ifaceDown(sys, n) {
			out = append(out, n)
		}
	}
	return out
}

// ifaceDown: the network interface name is switched down (its sysfs flags
// without IFF_UP); one whose flags can't be read is not.
func ifaceDown(sys, name string) bool {
	b, err := os.ReadFile(filepath.Join(sys, name, "flags"))
	if err != nil {
		return false
	}
	f, err := strconv.ParseUint(strings.TrimSpace(string(b)), 0, 32)
	return err == nil && f&unix.IFF_UP == 0
}

// carGroup is a P2P group interface of the car's on iface's radio ("" none):
// p2p-<name>-<n> (not the P2P device, p2p-dev-<name>) on the same radio, or
// named after iface when its radio can't be read.
func carGroup(sys, iface string) string {
	own := phyOf(sys, iface)
	ents, _ := os.ReadDir(sys)
	for _, e := range ents {
		n := e.Name()
		if n == iface || !strings.HasPrefix(n, "p2p-") || strings.HasPrefix(n, "p2p-dev-") {
			continue
		}
		ph := phyOf(sys, n)
		if own != "" && ph == own || (own == "" || ph == "") && strings.HasPrefix(n, "p2p-"+iface+"-") {
			return n
		}
	}
	return ""
}

// systemdBooted asks systemd whether the unit's start-up is over: its boot
// job queue has emptied (FinishTimestampMonotonic is set).
func systemdBooted() (bool, error) {
	b, err := dialBus(dbusTimeout)
	if err != nil {
		return false, err
	}
	defer b.close()
	r, err := b.call("org.freedesktop.systemd1", "/org/freedesktop/systemd1", "org.freedesktop.DBus.Properties", "Get", "ss",
		"org.freedesktop.systemd1.Manager", "FinishTimestampMonotonic")
	if err != nil {
		return false, err
	}
	if len(r) == 0 {
		return false, errors.New("systemd: FinishTimestampMonotonic: no reply value")
	}
	v, _ := r[0].(dbusVariant)
	t, ok := v.val.(uint64)
	if !ok {
		return false, errors.New("systemd: FinishTimestampMonotonic: not a uint64")
	}
	return t != 0, nil
}

// uptimeOf is how long the unit has been up, from <proc>/uptime.
func uptimeOf(proc string) (time.Duration, error) {
	f, err := os.Open(filepath.Join(proc, "uptime"))
	if err != nil {
		return 0, err
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	if !sc.Scan() {
		return 0, errors.New("uptime: empty")
	}
	field, _, _ := strings.Cut(sc.Text(), " ")
	s, err := strconv.ParseFloat(field, 64)
	if err != nil {
		return 0, fmt.Errorf("uptime: %v", err)
	}
	return time.Duration(s * float64(time.Second)), nil
}

// carStarting says why the radio is not taken yet ("" when it may be). It
// holds back only a radio the car shares, and only until the car has a P2P
// group up on it or the unit's start-up is over; a check that fails holds
// nothing back that time. Once the car's group or the end of start-up let
// the radio be taken, it never holds it back again. With reqMu held.
func (p *wifiProvider) carStarting() string {
	if p.started {
		return ""
	}
	if p.wpa != wifiBackend(p.car) {
		if mates := radioMates(p.sys, p.iface); len(mates) == 0 {
			return "" // nothing of the car's on this radio now
		}
	}
	why := ""
	if g := carGroup(p.sys, p.iface); g != "" {
		why = fmt.Sprintf("%s is up", g)
	} else if done, err := p.booted(); err != nil {
		// not known (the system bus may not be up yet): this time the radio
		// may be taken, and the next time it is asked again
		if !p.startErr {
			logf("wifi: can't ask systemd whether the unit has started: %v", err)
			p.startErr = true
		}
		return ""
	} else if done {
		why = "the unit has started"
	} else if up, err := uptimeOf(p.proc); err == nil && up >= wifiStartMax {
		why = fmt.Sprintf("the unit has been up %s", humanDuration(up))
	} else if err != nil && time.Since(p.created) >= wifiStartMax {
		why = fmt.Sprintf("Wi-Fi has waited %s (the unit's uptime: %v)", humanDuration(time.Since(p.created)), err)
	}
	if why == "" {
		if !p.startWait {
			logf("wifi: %s: waiting for the car's Wi-Fi on %s", carWiFiStarting, p.iface)
			p.startWait = true
		}
		// connman's signal reaches only who asked for it before (connmanP2P)
		p.p2pPowered()
		return carWiFiStarting
	}
	if p.startWait {
		logf("wifi: taking %s: %s", p.iface, why)
	}
	p.started = true
	return ""
}

// connmanP2P follows whether connman has finished powering the car's P2P.
// Its Powered property is true from the moment connman starts to, before any
// P2P group is up; the signal that Powered changed to true comes once every
// group is.
type connmanP2P struct {
	bus     *dbusConn // subscribed to the P2P technology's property changes; nil: not connected
	done    bool      // the signal came
	since   time.Time // Powered has read true since then; zero: it has not
	refused bool      // logged that connman's signals can't be had
}

// p2pStartMax: Powered read as true for this long without the signal means
// the signal came before the subscription. connman gives up starting P2P
// after 5 s, and on a busy unit the car switches it off a little later
// (replaced by tests).
var p2pStartMax = 10 * time.Second

func (c *connmanP2P) reset() { c.done, c.since = false, time.Time{} }

func (c *connmanP2P) close() {
	if c.bus != nil {
		c.bus.close()
		c.bus = nil
	}
	c.reset()
}

func (c *connmanP2P) connect() error {
	if c.bus != nil {
		return nil
	}
	b, err := dialBus(dbusTimeout)
	if err != nil {
		return err
	}
	b.signal = c.onSignal
	c.bus = b
	rule := "type='signal',sender='" + connmanDBus + "',interface='" + connmanDBus + ".Technology',member='PropertyChanged',path='" +
		connmanP2PPath + "',arg0='Powered'"
	_, err = b.call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "AddMatch", "s", rule)
	if err != nil && dbusErrorName(err) != "" {
		if !c.refused {
			logf("wifi: no signals from connman: %v", err)
			c.refused = true
		}
		return nil
	}
	return err
}

func (c *connmanP2P) onSignal(m dbusMsg) {
	if m.member != "PropertyChanged" || m.path != connmanP2PPath || len(m.body) < 2 || m.body[0] != "Powered" {
		return
	}
	v, _ := m.body[1].(dbusVariant)
	if on, _ := v.val.(bool); on {
		c.done = true
	} else {
		c.reset()
	}
}

// powered asks connman whether P2P is powered with its groups up. A P2P
// technology not there yet is not, and neither is one of a connman too busy
// to answer.
func (c *connmanP2P) powered() (bool, error) {
	on, err := c.read()
	if err != nil && dbusErrorName(err) == "" {
		c.close()
	}
	switch {
	case errors.Is(err, errDBusNoAnswer):
		return false, nil
	case err != nil || !on:
		c.reset()
		return false, err
	case c.since.IsZero():
		c.since = time.Now()
	}
	return c.done || time.Since(c.since) >= p2pStartMax, nil
}

// read is the P2P technology's Powered property.
func (c *connmanP2P) read() (bool, error) {
	if err := c.connect(); err != nil {
		return false, err
	}
	r, err := c.bus.call(connmanDBus, connmanP2PPath, connmanDBus+".Technology", "GetProperties", "")
	switch dbusErrorName(err) {
	case "org.freedesktop.DBus.Error.UnknownObject", "org.freedesktop.DBus.Error.UnknownMethod":
		// connman registers P2P once the car's supplicant has a P2P device
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if len(r) == 0 {
		return false, errors.New("connman: GetProperties: no reply value")
	}
	m, _ := r[0].(map[string]any)
	on, ok := prop[bool](m, "Powered")
	if !ok {
		return false, errors.New("connman: P2P technology without Powered")
	}
	return on, nil
}

// carBack says why the radio is not taken yet ("" when it may be): on each
// Wi-Fi power-on (start-up, wake, the car's Wi-Fi switched on) the car's
// devicemanager has connman power its Wi-Fi and P2P, and switches the car's
// Wi-Fi off when either fails. connman gives P2P 5 s; groups that come up
// later leave it unable to power P2P again until the unit restarts. Joining
// and scanning on the radio meanwhile can delay them. So a radio the car
// shares is taken only once connman has powered P2P (connmanP2P), or after
// wifiBackMax of holding it; when connman can't be asked it is taken at
// once. With reqMu held.
func (p *wifiProvider) carBack() string {
	why := ""
	if p.wpa != wifiBackend(p.car) && len(radioMates(p.sys, p.iface)) == 0 {
		why = "nothing of the car's on this radio"
	} else if on, err := p.p2pPowered(); err != nil {
		why = fmt.Sprintf("can't ask connman about P2P: %v", err)
	} else if on {
		why = "the car's P2P is powered"
	} else if p.backAt.IsZero() {
		p.backAt = time.Now()
	} else if d := time.Since(p.backAt); d >= wifiBackMax {
		why = fmt.Sprintf("Wi-Fi has waited %s for the car's P2P", humanDuration(d))
	}
	if why == "" {
		if !p.backWait {
			logf("wifi: %s: waiting for connman to power P2P", carWiFiStarting)
			p.backWait = true
		}
		p.backHeld = true
		return carWiFiStarting
	}
	if p.backWait {
		logf("wifi: taking %s: %s", p.iface, why)
	}
	p.backAt, p.backWait = time.Time{}, false
	return ""
}
