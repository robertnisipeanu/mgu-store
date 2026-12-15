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

func (s *service) servers(server string) []string {
	if server == "network" {
		return s.networkDNS
	}
	return []string{server}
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
	if r.Server != "network" && (s.lease == nil || s.lease.Updated != r.Lease || r.Lease == "") {
		return errors.New("connection changed")
	}
	s.ctlMu.Lock()
	defer s.ctlMu.Unlock()
	err := s.publishDNS(r.Server)
	if err == nil {
		err = setSetting(c.Settings, "dns", r.Server)
	}
	if err != nil {
		return errors.Join(err, s.publishDNS(s.resolver))
	}
	s.resolver = r.Server
	setStatusDNS(r.Server)
	return nil
}
