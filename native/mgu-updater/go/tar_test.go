package main

import (
	"bytes"
	"compress/gzip"
	"strings"
	"testing"
)

// rawTar: one member, its header's fields set over as given (offset -> text), then its data.
func rawTar(t *testing.T, name string, typ byte, data []byte, set map[int]string) []byte {
	t.Helper()
	h, err := tarHeader(name, len(data), 0o644, 0)
	if err != nil {
		t.Fatal(err)
	}
	h[156] = typ
	for off, text := range set {
		copy(h[off:], text)
	}
	out := append([]byte(nil), h...)
	out = append(out, data...)
	if pad := (512 - len(data)%512) % 512; pad > 0 {
		out = append(out, make([]byte, pad)...)
	}
	return out
}

func gz(b []byte) []byte {
	var out bytes.Buffer
	z := gzip.NewWriter(&out)
	_, _ = z.Write(b)
	_ = z.Close()
	return out.Bytes()
}

func TestPaxPath(t *testing.T) {
	for _, c := range []struct{ in, want string }{
		{"20 path=dir/file.js\n", "dir/file.js"},
		{"1 path=x", ""},               // shorter than its own length field
		{"0 path=x\n", ""},             // no length
		{"x path=x\n", ""},             // not a number
		{"99 path=short\n", "short\n"}, // past the end: what is there, as Node reads it
		{"11 mtime=1\n20 path=dir/file.js\n", "dir/file.js"},
		{"8 path=\n", ""},
		{"", ""},
	} {
		got := ""
		func() {
			defer func() {
				if p := recover(); p != nil {
					t.Errorf("%q: %v", c.in, p)
				}
			}()
			got = paxPath([]byte(c.in))
		}()
		if got != c.want {
			t.Errorf("%q: %q, not %q", c.in, got, c.want)
		}
	}
}

func TestMalformedTar(t *testing.T) {
	file := rawTar(t, "a.txt", '0', []byte("hello"), nil)
	big := rawTar(t, "b.bin", '0', bytes.Repeat([]byte("x"), 1000), nil)
	end := make([]byte, 1024)
	cases := []struct {
		what string
		tar  []byte
		ok   bool
	}{
		{"a file", append(append([]byte(nil), file...), end...), true},
		{"a pax header shorter than its record, then a file", append(append(rawTar(t, "pax", 'x', []byte("1 path=x"), nil), file...), end...), true},
		{"a size that is no number", append(rawTar(t, "a.txt", '0', []byte("hello"), map[int]string{124: "zzzzzzzzzzz\x00"}), end...), false},
		{"a negative size", append(rawTar(t, "a.txt", '0', []byte("hello"), map[int]string{124: "-0000000001\x00"}), end...), false},
		{"a size that is a sign alone", append(rawTar(t, "a.txt", '0', []byte("hello"), map[int]string{124: "+\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00"}), end...), false},
		{"a size past the end", append(rawTar(t, "a.txt", '0', []byte("hello"), map[int]string{124: "77777777777\x00"}), end...), false},
		{"cut inside a member's data", big[:700], false},
		{"cut inside a member's padding", file[:600], true},
		{"cut inside a header", file[:300], true},
		{"a path with ..", append(rawTar(t, "../x", '0', []byte("x"), nil), end...), false},
	}
	for _, c := range cases {
		var err error
		func() {
			defer func() {
				if p := recover(); p != nil {
					t.Errorf("%s: %v", c.what, p)
				}
			}()
			_, err = untgz(bytes.NewReader(gz(c.tar)), 1<<20)
		}()
		if (err == nil) != c.ok {
			t.Errorf("%s: %v", c.what, err)
		}
	}
}

func TestGzipMembers(t *testing.T) {
	a, b := gz([]byte("first ")), gz([]byte("second"))
	got, err := gunzipBounded(bytes.NewReader(append(append([]byte(nil), a...), b...)), 100)
	if err != nil || string(got) != "first second" {
		t.Errorf("members one after another: %q %v", got, err)
	}
	got, err = gunzipBounded(bytes.NewReader(append(append([]byte(nil), a...), "not a member"...)), 100)
	if err != nil || string(got) != "first " {
		t.Errorf("bytes after the last member that start none are ignored: %q %v", got, err)
	}
	if _, err := gunzipBounded(bytes.NewReader(append(append([]byte(nil), a...), b...)), 8); err == nil || !strings.Contains(err.Error(), "more than") {
		t.Errorf("members past maxBytes together: %v", err)
	}
	if _, err := gunzipBounded(bytes.NewReader(a[:len(a)-4]), 100); err == nil {
		t.Error("a member cut short is refused")
	}
	if _, err := gunzipBounded(strings.NewReader("not gzip"), 100); err == nil {
		t.Error("not gzip is refused")
	}
}

// FuzzUntgz: no archive, however malformed, faults the reader.
func FuzzUntgz(f *testing.F) {
	file := func(name string, typ byte, data string) []byte {
		h, _ := tarHeader(name, len(data), 0o644, 0)
		h[156] = typ
		return append(append(h, data...), make([]byte, (512-len(data)%512)%512)...)
	}
	f.Add(gz(append(file("a", '0', "x"), make([]byte, 1024)...)))
	f.Add(gz(append(file("p", 'x', "1 path=x"), file("a", '0', "x")...)))
	f.Add(gz(file("L", 'L', "long/name")))
	f.Add(append(gz([]byte("a")), 0x1f, 0x8b, 0))
	f.Fuzz(func(t *testing.T, data []byte) {
		_, _ = untgz(bytes.NewReader(data), 1<<20)
		_, _ = untar(data)
		_ = paxPath(data)
	})
}
