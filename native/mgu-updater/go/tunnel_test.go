package main

import "testing"

func TestParseProxy(t *testing.T) {
	a, err := parseProxy("socks5://user:p%40ss@192.168.8.1:7891")
	if err != nil || a.Kind != "socks5" || a.Host != "192.168.8.1" || a.Port != 7891 || a.User != "user" || a.Pass != "p@ss" || a.Label != "192.168.8.1:7891" {
		t.Errorf("socks5 with a user name and password: %+v %v", a, err)
	}
	b, err := parseProxy("http://proxy.lan:7890")
	if err != nil || b.Kind != "http" || b.Host != "proxy.lan" || b.Port != 7890 || b.User != "" {
		t.Errorf("http, a host name: %+v %v", b, err)
	}
	c, _ := parseProxy("socks5h://10.0.0.1")
	d, _ := parseProxy("http://10.0.0.1")
	if c == nil || c.Port != 1080 || c.Kind != "socks5" || d == nil || d.Port != 80 {
		t.Errorf("socks5h is socks5, default ports: %+v %+v", c, d)
	}
	if e, _ := parseProxy("http://[fd00::1]:3128"); e == nil || e.Label != "[fd00::1]:3128" {
		t.Errorf("an IPv6 address: %+v", e)
	}
	if _, err := parseProxy("socks5://u:p%zz@h:1"); err == nil || err.Error() != "a % in a user name or password is written %25" {
		t.Errorf("a bare %%: %v", err)
	}
	for _, bad := range []string{"", "ftp://h:1", "https://h:1", "socks4://h:1", "http://h:1/path", "http://h:1?x", "http://h:99999", "h:1", "http://h :1", "http://h:1\nx = y"} {
		if p, err := parseProxy(bad); err == nil {
			t.Errorf("%q taken: %+v", bad, p)
		}
	}
	if _, err := parseProxy("socks4://127.0.0.1:1"); err == nil || err.Error() != "a proxy address starts with http:// or socks5://" {
		t.Errorf("socks4: %v", err)
	}
}

func TestIsPublic(t *testing.T) {
	if !isPublic("140.82.121.4") {
		t.Error("140.82.121.4")
	}
	for _, ip := range []string{"127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.0.1", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "example.com"} {
		if isPublic(ip) {
			t.Error(ip)
		}
	}
}
