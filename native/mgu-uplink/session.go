package main

// The service: open the uplink, run DHCP on its interface, and keep routing,
// firewall and lease files in line with the lease and the allowed uids. A
// reconcile every few seconds re-resolves app uids (a reinstall can move an
// app to a new uid) and restores anything another component removed (the
// unit's firewall reloads its ruleset at mode changes). With uplink = auto
// the Wi-Fi provider (wifi.go) runs beside it, and ctl.sock (ctl.go) takes
// requests.

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/vishvananda/netlink"
)

const (
	reconcileEvery = 5 * time.Second
	fwCheckEvery   = 30 * time.Second
	appSyncEvery   = 30 * time.Second
)

type service struct {
	cfg     config
	up      Uplink
	self    string
	uids    []int
	byApp   map[string]int
	missing []string
	// badDropIns are the drop-in entries last logged as ignored.
	badDropIns  string
	uidStamp    string // stat stamp of uids.d/, apps.d/, and uids.txt
	link        Link
	dnsRules    bool
	networkDNS  []string
	resolver    string
	dnsChanges  chan dnsChange
	lease       *Lease
	dhcp        *dhcpClient
	lastErr     string
	wifi        *wifiProvider // nil unless uplink = auto
	guards      string        // the interfaces the firewall was last applied for
	fwCheckedAt time.Time     // last healthy firewall apply or check
	appSyncedAt time.Time     // last successful syncAppState
	appLease    *Lease        // lease last written by syncAppState
	kick        chan struct{} // reconcile now
	ctlMu       sync.Mutex    // one request writes settings_conf at a time
}

type openResult struct {
	link Link
	err  error
}

// lock takes the run directory's lock, so only one instance configures the
// unit at a time.
func lock(c config) (*os.File, error) {
	if err := os.MkdirAll(c.RunDir, 0755); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(c.RunDir+"/lock", os.O_CREATE|os.O_RDWR, 0644)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		return nil, fmt.Errorf("mgu-uplink is already running (%s/lock is held)", c.RunDir)
	}
	return f, nil
}

func runService(c config, up Uplink) error {
	// Before anything is configured: a stop during start-up still cleans up.
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	self, err := hookPath()
	if err != nil {
		return fmt.Errorf("own path: %v", err)
	}
	lk, err := lock(c)
	if err != nil {
		return err
	}
	defer lk.Close()
	cleanup(c)
	conn, events, err := listenHook(c.hookSocket())
	if err != nil {
		return fmt.Errorf("hook socket: %v", err)
	}
	s := &service{cfg: c, up: up, self: self, kick: make(chan struct{}, 1)}
	s.dnsChanges = make(chan dnsChange)
	s.resolver = c.DNS
	s.dnsRules = supportsDNSRules(c)
	if !s.dnsRules {
		logf("port-specific routing unavailable; advertising the DNS source address in the lease")
	}
	statusInit(c.statusFile())
	setStatus(nil, stateSearching, "")
	setStatusPreferred(c.Preferred)
	setStatusDNS(c.DNS)
	if su, ok := up.(*scanUplink); ok {
		phones := c.USBPhone
		setStatusUSBPhone(&phones)
		s.wifi = newWiFiProvider(c, filepath.Join(filepath.Dir(self), wpaBin))
		s.wifi.notify = s.kickReconcile
		s.wifi.onAssoc = su.poke
		s.wifi.outranks = func(kind string) bool {
			order := su.order()
			return order.rank(kind) < order.rank(kindWiFi)
		}
		su.wifi = s.wifi
		s.wifi.start()
	}
	var ctl net.Listener
	// shutdown before closing the socket: udhcpc reports its release on it.
	defer func() {
		if ctl != nil {
			ctl.Close()
		}
		s.shutdown()
		conn.Close()
		statusClear(c.statusFile())
	}()
	if ctl, err = listenCtl(c.ctlSocket(), s.request); err != nil {
		return fmt.Errorf("control socket: %v", err)
	}
	logf("mgu-uplink %s: uplink %s, preferred %q, wifi %s, usb_phone %s, apps %v, uids %v, table %d, rules %d-%d",
		version, up, c.Preferred, onOff(c.WiFi), onOff(c.USBPhone), c.Apps, c.UIDs, c.Table, c.Pref, c.Pref+rulePrefs-1)
	s.reconcile(true)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	opened := make(chan openResult, 1)
	opening := false
	open := func() {
		opening = true
		go func() {
			l, err := up.Open(ctx)
			opened <- openResult{l, err}
		}()
	}
	open()
	tick := time.NewTicker(reconcileEvery)
	defer tick.Stop()
	var linkDone, dhcpDone <-chan struct{}
	var reopen, restartDHCP <-chan time.Time
	for {
		select {
		case <-sig:
			logf("stopping")
			cancel()
			if opening {
				if r := <-opened; r.link != nil {
					r.link.Close()
				}
			}
			return nil
		case r := <-opened:
			opening = false
			if r.err != nil {
				logf("open %s: %v", up, r.err)
				setStatus(nil, stateError, r.err.Error())
				reopen = time.After(3 * time.Second)
				continue
			}
			s.link = r.link
			linkDone = r.link.Done()
			logf("uplink up: %s", r.link)
			s.publishStatus()
			dhcpDone = s.startDHCP()
			if dhcpDone == nil {
				restartDHCP = time.After(5 * time.Second)
			}
		case <-reopen:
			reopen = nil
			open()
		case <-linkDone:
			linkErr := s.link.Err()
			logf("uplink down: %s: %v", s.link, linkErr)
			s.detach()
			setLinkNote("")
			setLinkTrust(false, "")
			setStatus(nil, stateSearching, "")
			linkDone, dhcpDone, restartDHCP = nil, nil, nil
			var pe *preferredError
			if errors.As(linkErr, &pe) {
				open()
			} else {
				reopen = time.After(2 * time.Second)
			}
		case <-dhcpDone:
			logf("udhcpc exited: %v; restarting it", s.dhcp.err)
			s.dhcp = nil
			dhcpDone = nil
			s.setLease(nil)
			restartDHCP = time.After(3 * time.Second)
		case <-restartDHCP:
			restartDHCP = nil
			if s.link != nil {
				if dhcpDone = s.startDHCP(); dhcpDone == nil {
					restartDHCP = time.After(5 * time.Second)
				}
			}
		case change := <-s.dnsChanges:
			change.done <- s.changeDNS(change.request)
		case e, ok := <-events:
			if !ok {
				return fmt.Errorf("hook socket closed")
			}
			s.onHook(e)
		case <-tick.C:
			s.reconcile(false)
		case <-s.kick:
			s.reconcile(false)
		}
	}
}

func (s *service) kickReconcile() {
	select {
	case s.kick <- struct{}{}:
	default:
	}
}

func (s *service) startDHCP() <-chan struct{} {
	d, err := startDHCP(s.cfg, s.self, s.link.Ifname())
	if err != nil {
		logf("%v", err)
		return nil
	}
	s.dhcp = d
	return d.done
}

func (s *service) onHook(e hookEvent) {
	if s.link == nil {
		return
	}
	switch e.Event {
	case "bound", "renew":
		l, err := e.lease(s.link.Ifname(), s.dnsRules)
		if err != nil {
			logf("udhcpc %s: %v", e.Event, err)
			s.setLease(nil)
			return
		}
		s.networkDNS = l.DNS
		l.DNS = s.servers(s.resolver)
		s.setLease(l)
	default:
		if s.lease != nil {
			logf("udhcpc %s: lease gone", e.Event)
		}
		s.setLease(nil)
	}
}

// setLease applies a lease (or its loss) to the interface, the table, the
// rules and the files apps read.
func (s *service) setLease(l *Lease) {
	prev := s.lease
	if l != nil && s.link != nil {
		link, err := netlink.LinkByName(s.link.Ifname())
		if err == nil {
			err = setAddress(link, l)
		}
		if err != nil {
			logf("%v", err)
			l = nil
		}
	}
	if l == nil && prev != nil {
		clearAddress(prev.Interface, prev.IP, prev.Prefix)
	}
	s.lease = l
	if s.wifi != nil {
		ip, other := "", ""
		if l != nil && l.Interface == s.wifi.ifname() {
			ip = l.IP
		} else if d, ok := s.link.(deviceLink); ok && l != nil {
			other = d.device().Kind
		}
		s.wifi.setOnline(ip, other)
	}
	s.reconcile(false)
	switch {
	case l != nil && (prev == nil || prev.IP != l.IP || prev.Router != l.Router || strings.Join(prev.DNS, ",") != strings.Join(l.DNS, ",")):
		logf("online: %s/%d via %s, dns %v, lease %ds; uids %v", l.IP, l.Prefix, l.Router, l.DNS, l.LeaseSec, s.uids)
	case l == nil && prev != nil:
		logf("offline")
	}
}

func (s *service) detach() {
	if s.dhcp != nil {
		s.dhcp.stop()
		s.dhcp = nil
	}
	s.setLease(nil)
	if s.link != nil {
		s.link.Close()
		s.link = nil
	}
}

func (s *service) shutdown() {
	s.detach()
	if s.wifi != nil {
		s.wifi.stop()
	}
	cleanup(s.cfg)
}

func statStamp(fi os.FileInfo) string {
	if st, ok := fi.Sys().(*syscall.Stat_t); ok {
		return fmt.Sprintf("%d:%d:%d:%d", fi.Size(), fi.ModTime().UnixNano(), st.Ino, st.Ctim.Nano())
	}
	return fmt.Sprintf("%d:%d", fi.Size(), fi.ModTime().UnixNano())
}

func pathStamp(path string) string {
	fi, err := os.Stat(path)
	if err != nil {
		return "-"
	}
	return statStamp(fi)
}

func dirStamp(dir string) string {
	fi, err := os.Stat(dir)
	if err != nil {
		return "-"
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return "-"
	}
	var b strings.Builder
	b.WriteString(statStamp(fi))
	for _, e := range entries {
		n := e.Name()
		if strings.HasPrefix(n, ".") || strings.HasSuffix(n, ".tmp") || !e.Type().IsRegular() {
			continue
		}
		if info, err := e.Info(); err == nil {
			fmt.Fprintf(&b, ";%s=%s", n, statStamp(info))
		}
	}
	return b.String()
}

func (s *service) refreshUIDs(force bool) (uidsChanged, byAppChanged bool, err error) {
	c := s.cfg
	stamp := dirStamp(c.uidsDir()) + "|" + dirStamp(c.appsDir()) + "|" + pathStamp(c.uidsFile())
	if !force && stamp == s.uidStamp {
		return false, false, nil
	}
	dUIDs, dApps, bad := dropIns(c)
	uids, byApp, missing, err := resolveUIDsWith(c, dUIDs, dApps)
	uidsChanged = !slices.Equal(uids, s.uids) || !slices.Equal(missing, s.missing)
	byAppChanged = !maps.Equal(byApp, s.byApp)
	if uidsChanged {
		logf("allowed uids %v (apps %v; not installed: %v)", uids, byApp, missing)
	}
	if badStr := strings.Join(bad, ", "); badStr != s.badDropIns {
		s.badDropIns = badStr
		if s.badDropIns != "" {
			logf("ignored drop-in entries: %s", s.badDropIns)
		}
	}
	s.uids, s.byApp, s.missing = uids, byApp, missing
	if err != nil {
		// The file may become readable without any change to its stamp.
		s.uidStamp = ""
	} else {
		s.uidStamp = stamp
	}
	return uidsChanged, byAppChanged, err
}

// reconcile brings rules, table, firewall, address and files in line with the
// current uids and lease. force reloads the firewall even when present. Each
// distinct error is logged once.
func (s *service) reconcile(force bool) {
	c := s.cfg
	var errs []string
	fail := func(err error) {
		if err != nil {
			errs = append(errs, err.Error())
		}
	}
	uidsChanged, byAppChanged, uidErr := s.refreshUIDs(force)
	fail(uidErr)
	s.publishStatus()
	var leaseIP net.IP
	var dns []string
	ifindex, linkMTU := 0, 0
	if s.lease != nil && s.link != nil {
		if link, err := netlink.LinkByName(s.link.Ifname()); err == nil {
			ifindex, linkMTU = link.Attrs().Index, link.Attrs().MTU
			leaseIP = net.ParseIP(s.lease.IP)
			if s.dnsRules {
				dns = s.lease.DNS
			}
			if !hasAddress(link, s.lease) {
				fail(setAddress(link, s.lease))
			}
		}
	}
	_, err := syncRoutes(c, ifindex, linkMTU, s.lease)
	fail(err)
	_, err = syncRules(c, s.uids, leaseIP, dns)
	fail(err)
	fail(s.reconcileFirewall(force, uidsChanged, s.uids))
	fail(s.reconcileAppState(force, byAppChanged, s.byApp))
	msg := strings.Join(errs, "; ")
	if msg != "" && msg != s.lastErr {
		logf("%s", msg)
	}
	s.lastErr = msg
}

func (s *service) reconcileFirewall(force, uidsChanged bool, uids []int) error {
	guarded := s.guarded()
	var page pageAccess
	if s.lease != nil && slices.Contains(guarded, s.lease.Interface) {
		page = pageAccess{ifname: s.lease.Interface, from: s.lease.Router, to: s.lease.IP}
	}
	guards := strings.Join(guarded, " ") + " page:" + page.ifname + "/" + page.from + "/" + page.to
	now := time.Now()
	var err error
	switch {
	case force || uidsChanged || guards != s.guards || s.fwCheckedAt.IsZero():
		err = applyFirewall(guarded, uids, page)
	case now.Sub(s.fwCheckedAt) < fwCheckEvery:
		return nil
	case !firewallPresent():
		err = applyFirewall(guarded, uids, page)
	default:
		err = ensureUnitAccept(guarded)
	}
	if err != nil {
		s.fwCheckedAt = time.Time{}
		return err
	}
	s.guards = guards
	s.fwCheckedAt = now
	return nil
}

func (s *service) reconcileAppState(force, byAppChanged bool, byApp map[string]int) error {
	now := time.Now()
	if !force && !byAppChanged && sameLeaseValue(s.lease, s.appLease) &&
		!s.appSyncedAt.IsZero() && now.Sub(s.appSyncedAt) < appSyncEvery {
		return nil
	}
	if err := syncAppState(s.cfg, byApp, s.lease); err != nil {
		s.appSyncedAt = time.Time{}
		return err
	}
	s.appSyncedAt = now
	s.appLease = cloneLease(s.lease)
	return nil
}

// guarded lists the interfaces the firewall guards: the one the uplink
// presents, the link's, and the Wi-Fi interface while the Wi-Fi provider
// has it.
func (s *service) guarded() []string {
	out := []string{Ifname}
	if n, ok := s.up.(*netdevUplink); ok {
		out[0] = n.name
	}
	if s.link != nil && !slices.Contains(out, s.link.Ifname()) {
		out = append(out, s.link.Ifname())
	}
	if s.wifi != nil && s.wifi.guarding() && !slices.Contains(out, s.wifi.ifname()) {
		out = append(out, s.wifi.ifname())
	}
	return out
}

// publishStatus writes status.json for an open link: online with a lease,
// connecting without. While no link is open the uplink's Open reports.
func (s *service) publishStatus() {
	if s.link == nil {
		return
	}
	var dev *statusDevice
	if d, ok := s.link.(deviceLink); ok {
		dd := d.device()
		dev = &dd
	}
	if s.lease != nil {
		setStatus(dev, stateOnline, "")
	} else if trust, msg := linkTrust(); trust {
		setStatus(dev, stateTrustNeeded, msg)
	} else {
		setStatus(dev, stateConnecting, "")
	}
}

func hasAddress(link netlink.Link, lease *Lease) bool {
	addrs, _ := netlink.AddrList(link, netlink.FAMILY_V4)
	for _, a := range addrs {
		prefix, _ := a.Mask.Size()
		if a.IP.String() == lease.IP && prefix == lease.Prefix {
			return true
		}
	}
	return false
}

// cleanup removes everything this tool configures: what a stop leaves behind
// and what a killed instance left.
func cleanup(c config) {
	deleteRules(c)
	flushTable(c)
	deleteFirewall()
	if l := readLease(c.leaseFile()); l != nil {
		clearAddress(l.Interface, l.IP, l.Prefix)
	}
	syncAppState(c, nil, nil)
	deleteVethPair()
	restoreLinkState(c.linkFile())
	killOwnSupplicants("/proc", c.wpaConf())
	if !exists(filepath.Join(sysClassNet, c.WiFiIf)) && exists(filepath.Join(sysClassNet, carIfname)) {
		removeCarNetworks(carIfname)
	}
	restoreWiFi(c.wifiFile(), false)
	os.RemoveAll(c.wpaCtrl())
	os.Remove(c.wpaLocal())
	os.Remove(c.statusFile())
	os.Remove(c.hookSocket())
	os.Remove(c.ctlSocket())
}
