package main

// Gzipped tar in memory, for repo-tree sources.
//
//	untgz(data, maxBytes): the regular files of a .tar.gz (ustar, pax and
//	  GNU long names); links, devices and folders are left out; refuses an
//	  archive that unpacks to more than maxBytes or names a path with `..`
//	  or `/` first
//	tgz(entries, mtime): entries as a gzipped ustar archive in the given
//	  order, owner 0:0, one mtime; fails for a name ustar cannot hold

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
)

type tarFile struct {
	name string
	data []byte
	mode int
}

// errUnpacksOver: an archive that unpacks to more than allowed.
var errUnpacksOver = errors.New("unpacks to more")

type unpacksOver struct{ max int64 }

func (e unpacksOver) Error() string        { return fmt.Sprintf("unpacks to more than %d bytes", e.max) }
func (e unpacksOver) Is(target error) bool { return target == errUnpacksOver }

// gunzipBounded: data unpacked, failing past maxBytes without holding
// more. Members one after another are unpacked in turn; bytes after the
// last that start no member are ignored (Node's zlib ignores trailing
// zeros and refuses other trailing bytes: this takes all it took, and more).
func gunzipBounded(r io.Reader, maxBytes int64) ([]byte, error) {
	br := bufio.NewReader(r)
	z, err := gzip.NewReader(br)
	if err != nil {
		return nil, fmt.Errorf("not a gzip archive (%s)", strings.TrimPrefix(err.Error(), "gzip: "))
	}
	var out bytes.Buffer
	for {
		z.Multistream(false)
		_, err := io.Copy(&out, io.LimitReader(z, maxBytes+1-int64(out.Len())))
		if err != nil {
			return nil, fmt.Errorf("not a gzip archive (%s)", strings.TrimPrefix(err.Error(), "gzip: "))
		}
		if int64(out.Len()) > maxBytes {
			return nil, unpacksOver{maxBytes}
		}
		if next, _ := br.Peek(2); len(next) < 2 || next[0] != 0x1f || next[1] != 0x8b {
			return out.Bytes(), nil
		}
		if err := z.Reset(br); err != nil {
			return nil, fmt.Errorf("not a gzip archive (%s)", strings.TrimPrefix(err.Error(), "gzip: "))
		}
	}
}

func tarField(h []byte) string {
	if i := bytes.IndexByte(h, 0); i >= 0 {
		h = h[:i]
	}
	return string(h)
}

// tarOctal: a number field as parseInt(field, 8) reads it: its leading
// octal digits; ok false when it has none.
func tarOctal(h []byte) (int64, bool) {
	s := strings.TrimSpace(tarField(h))
	if s == "" {
		return 0, true
	}
	neg := s[0] == '-'
	if s[0] == '+' || s[0] == '-' {
		s = s[1:]
	}
	n, digits := int64(0), 0
	for _, c := range s {
		if c < '0' || c > '7' || n > 1<<40 {
			break
		}
		n = n*8 + int64(c-'0')
		digits++
	}
	if digits == 0 {
		return 0, false
	}
	if neg {
		n = -n
	}
	return n, true
}

// leadingInt: the leading decimal digits of s as parseInt reads them; ok false without any.
func leadingInt(s string) (int, bool) {
	n, digits := 0, 0
	for _, c := range s {
		if c < '0' || c > '9' || n > 1<<30 {
			break
		}
		n = n*10 + int(c-'0')
		digits++
	}
	return n, digits > 0
}

// paxPath: the last path record of a pax extended header ("<len> path=<value>\n").
func paxPath(data []byte) string {
	text := string(data)
	found := ""
	i := 0
	for i < len(text) {
		sp := strings.IndexByte(text[i:], ' ')
		if sp < 0 {
			break
		}
		l, ok := leadingInt(text[i : i+sp])
		if !ok || l <= 0 {
			break
		}
		// a record shorter than its own length field, or past the end, holds what is there
		start, end := i+sp+1, i+l-1
		if end > len(text) {
			end = len(text)
		}
		rec := ""
		if start < end {
			rec = text[start:end]
		}
		if eq := strings.IndexByte(rec, '='); eq >= 0 && rec[:eq] == "path" {
			found = rec[eq+1:]
		}
		i += l
	}
	return found
}

func tarMode(h []byte) int {
	m, _ := tarOctal(h)
	return int(m) & 0o777
}

func safeTarName(name string) bool {
	if name == "" || name[0] == '/' || strings.Contains(name, "\\") {
		return false
	}
	for _, p := range strings.Split(name, "/") {
		if p == ".." {
			return false
		}
	}
	return true
}

func untar(t []byte) ([]tarFile, error) {
	var out []tarFile
	off := 0
	longName := ""
	for off+512 <= len(t) {
		h := t[off : off+512]
		if bytes.Count(h, []byte{0}) == 512 {
			break
		}
		size64, ok := tarOctal(h[124:136])
		size := int(size64)
		typ := h[156]
		if typ == 0 {
			typ = '0'
		}
		if !ok || size < 0 || size > len(t) || off+512+size > len(t) {
			return nil, errors.New("the archive ends inside a member")
		}
		data := t[off+512 : off+512+size]
		off += 512 + (size+511)/512*512
		switch typ {
		case 'x':
			longName = paxPath(data)
			continue
		case 'L':
			longName = tarField(data)
			continue
		case 'g':
			continue
		}
		name := longName
		if name == "" {
			if prefix := tarField(h[345:500]); prefix != "" {
				name = prefix + "/" + tarField(h[0:100])
			} else {
				name = tarField(h[0:100])
			}
		}
		longName = ""
		name = strings.TrimPrefix(name, "./")
		if typ != '0' && typ != '7' {
			continue
		}
		if !safeTarName(name) {
			return nil, fmt.Errorf("the archive names %s", name)
		}
		out = append(out, tarFile{name: name, data: data, mode: tarMode(h[100:108])})
	}
	return out, nil
}

func untgz(r io.Reader, maxBytes int64) ([]tarFile, error) {
	t, err := gunzipBounded(r, maxBytes)
	if err != nil {
		return nil, err
	}
	return untar(t)
}

func tarHeader(name string, size, mode int, mtime int64) ([]byte, error) {
	oct := func(v int64, width int) string {
		s := strconv.FormatInt(v, 8)
		for len(s) < width-1 {
			s = "0" + s
		}
		return s + "\x00"
	}
	h := make([]byte, 512)
	prefix, base := "", name
	if len(name) > 100 {
		cut := -1
		for i := strings.IndexByte(name, '/'); i >= 0; {
			if i <= 155 && len(name)-i-1 <= 100 {
				cut = i
				break
			}
			j := strings.IndexByte(name[i+1:], '/')
			if j < 0 {
				break
			}
			i += j + 1
		}
		if cut < 0 {
			return nil, fmt.Errorf("%s: too long a path to pack", name)
		}
		prefix, base = name[:cut], name[cut+1:]
	}
	copy(h[0:100], base)
	copy(h[100:], oct(int64(mode), 8))
	copy(h[108:], oct(0, 8))
	copy(h[116:], oct(0, 8))
	copy(h[124:], oct(int64(size), 12))
	copy(h[136:], oct(mtime, 12))
	copy(h[148:], "        ")
	h[156] = '0'
	copy(h[257:], "ustar\x00")
	copy(h[263:], "00")
	copy(h[345:500], prefix)
	sum := 0
	for _, b := range h {
		sum += int(b)
	}
	copy(h[148:], oct(int64(sum), 7)+" ")
	return h, nil
}

func tgz(entries []tarFile, mtime int64) ([]byte, error) {
	var raw bytes.Buffer
	for _, e := range entries {
		h, err := tarHeader(e.name, len(e.data), e.mode, mtime)
		if err != nil {
			return nil, err
		}
		raw.Write(h)
		raw.Write(e.data)
		if pad := (512 - len(e.data)%512) % 512; pad > 0 {
			raw.Write(make([]byte, pad))
		}
	}
	raw.Write(make([]byte, 1024))
	var out bytes.Buffer
	z, _ := gzip.NewWriterLevel(&out, gzip.BestSpeed)
	z.OS = 3 // Unix
	if _, err := z.Write(raw.Bytes()); err != nil {
		return nil, err
	}
	if err := z.Close(); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}
