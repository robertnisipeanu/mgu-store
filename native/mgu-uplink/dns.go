package main

import (
	"errors"
	"net"
)

// Only the session loop changes the active lease, including on DHCP renewal.
type dnsChange struct {
	request ctlRequest
	done    chan error
}

// servers expands the dns setting in order, network to the lease's servers.
func (s *service) servers(server string) []string {
	if server == "network" {
		return s.networkDNS
	}
	var out []string
	for _, e := range splitList(server) {
		add := []string{e}
		if e == "network" {
			add = s.networkDNS
		}
		out = union(out, add)
	}
	return out
}

func (s *service) publishDNS(server string) error {
	if s.lease == nil {
		return nil
	}
	s.lease.DNS = s.servers(server)
	if s.dnsRules {
		if _, err := syncRules(s.cfg, s.uids, net.ParseIP(s.lease.IP), s.lease.DNS); err != nil {
			return err
		}
	}
	return s.reconcileAppState(false, false, s.byApp)
}

func (s *service) changeDNS(r ctlRequest) error {
	c := s.cfg
	if err := c.set("dns", r.Server); err != nil {
		return err
	}
	if c.DNS != "network" && (s.lease == nil || s.lease.Updated != r.Lease || r.Lease == "") {
		return errors.New("connection changed")
	}
	s.ctlMu.Lock()
	defer s.ctlMu.Unlock()
	err := s.publishDNS(c.DNS)
	if err == nil {
		err = setSetting(c.Settings, "dns", c.DNS)
	}
	if err != nil {
		return errors.Join(err, s.publishDNS(s.resolver))
	}
	s.resolver = c.DNS
	setStatusDNS(c.DNS)
	return nil
}
