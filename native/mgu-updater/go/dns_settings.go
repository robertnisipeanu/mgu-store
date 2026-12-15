package main

import (
	"errors"
	"net/netip"
	"time"
)

var dnsProviders = map[string]string{"google": "8.8.8.8", "cloudflare": "1.1.1.1", "quad9": "9.9.9.9"}

func dnsName(server string) string {
	for name, addr := range dnsProviders {
		if server == addr {
			return name
		}
	}
	return server
}

func dnsAddress(server string) string {
	if server == "network" {
		return server
	}
	if addr := dnsProviders[server]; addr != "" {
		return addr
	}
	ip, err := netip.ParseAddr(server)
	if err != nil || !ip.Is4() || !ip.IsGlobalUnicast() || ip.As4()[0] == 0 || ip.As4()[0] >= 224 {
		return ""
	}
	return server
}

// Probe as the download uid, binding DNS to the lease address even on kernels
// with port rules: the candidate has no rule until the uplink accepts it.
func (f *fetcher) testDNS(path, server string) (string, error) {
	lease, err := readJSONObj(path)
	if err != nil {
		return "", err
	}
	source := str(lease, "ip")
	stamp := str(lease, "updated")
	servers := strList(lease["dns"])
	if server != "" {
		servers = []string{server}
	}
	ip, err := netip.ParseAddr(source)
	if err != nil || !ip.Is4() || stamp == "" || len(servers) == 0 {
		return "", errors.New("no usable lease")
	}
	w, err := f.workerFor()
	if err != nil {
		return "", err
	}
	job := O{"probeSource": source, "dns": servers, "ca": f.ca}
	done := make(chan error, 1)
	worker, id, err := runOn(w, f.workerFor, O{"job": job}, func(O) {}, func(ev O, err error) {
		if err == nil && ev["done"] != true {
			err = errors.New(orStr(str(ev, "error"), "DNS check failed"))
		}
		done <- err
	})
	if err != nil {
		return "", err
	}
	select {
	case err := <-done:
		return stamp, err
	case <-time.After(10 * time.Second):
		worker.drop(id)
		return "", errors.New("DNS check timed out")
	}
}
