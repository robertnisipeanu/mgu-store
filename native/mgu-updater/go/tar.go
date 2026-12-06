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

// gunzipBounded: data unpacked, failing past maxBytes without holding more.
func gunzipBounded(r io.Reader, maxBytes int64) ([]byte, error) {
	z, err := gzip.NewReader(r)
	if err != nil {
		return nil, fmt.Errorf("not a gzip archive (%s)", strings.TrimPrefix(err.Error(), "gzip: "))
	}
	var out bytes.Buffer
	n, err := io.Copy(&out, io.LimitReader(z, maxBytes+1))
	if err != nil {
		return nil, fmt.Errorf("not a gzip archive (%s)", strings.TrimPrefix(err.Error(), "gzip: "))
	}
	if n > maxBytes {
		return nil, fmt.Errorf("unpacks to more than %d bytes", maxBytes)
	}
	return out.Bytes(), nil
}

func tarField(h []byte) string {
	if i := bytes.IndexByte(h, 0); i >= 0 {
		h = h[:i]
	}
	return string(h)
}

func tarOctal(h []byte) int64 {
	s := strings.TrimSpace(tarField(h))
	if s == "" {
		return 0
	}
	n, _ := strconv.ParseInt(s, 8, 64)
	return n
}

func paxPath(data []byte) string {
	text := string(data)
	found := ""
	i := 0
	for i < len(text) {
		sp := strings.IndexByte(text[i:], ' ')
		if sp < 0 {
			break
		}
		l, err := strconv.Atoi(text[i : i+sp])
		if err != nil || l <= 0 || i+l > len(text) {
			break
		}
		rec := text[i+sp+1 : i+l-1]
		if eq := strings.IndexByte(rec, '='); eq >= 0 && rec[:eq] == "path" {
			found = rec[eq+1:]
		}
		i += l
	}
	return found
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
		size := int(tarOctal(h[124:136]))
		typ := h[156]
		if typ == 0 {
			typ = '0'
		}
		if size < 0 || off+512+size > len(t) {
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
		out = append(out, tarFile{name: name, data: data, mode: int(tarOctal(h[100:108])) & 0o777})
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
