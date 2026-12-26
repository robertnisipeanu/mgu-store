package main

// The codes the owner typed for https sources (README.md, "Codes"):
// credentials/codes.json (root, 0600), by source id:
//
//	{ "s-3f9a": [{ "id": "1a2b3c4d", "code": "K7QF-3MXR-9TDA", "addedAt": 0 }] }
//
// At most codesMax per source. The id is random, never derived from the
// code: clients name a code by it and see only its last 4 characters.

import (
	"errors"
	"fmt"
	"maps"
	"path/filepath"
	"regexp"
	"strings"
)

const codesMax = 16

var codeIDRe = regexp.MustCompile(`^[0-9a-f]{8}$`)

type code struct {
	ID      string `json:"id"`
	Code    string `json:"code"`
	AddedAt any    `json:"addedAt"`
}

type codes struct {
	dir  string
	list map[string][]code
}

func newCodes(dir string) *codes {
	c := &codes{dir: dir}
	c.list = c.read()
	return c
}

func (c *codes) read() map[string][]code {
	out := map[string][]code{}
	doc, err := readJSONObj(filepath.Join(c.dir, "codes.json"))
	if err != nil {
		return out
	}
	for source, v := range doc {
		seen := map[string]bool{}
		var list []code
		for _, x := range arr(v) {
			o := obj(x)
			if o == nil || !codeIDRe.MatchString(str(o, "id")) || !codeRe.MatchString(str(o, "code")) || seen[strings.ToLower(str(o, "code"))] {
				continue
			}
			seen[strings.ToLower(str(o, "code"))] = true
			var added any
			if n, ok := num(o, "addedAt"); ok && n != 0 {
				added = n
			}
			list = append(list, code{ID: str(o, "id"), Code: str(o, "code"), AddedAt: added})
			if len(list) == codesMax {
				break
			}
		}
		if len(list) > 0 {
			out[source] = list
		}
	}
	return out
}

func (c *codes) save(list map[string][]code) error {
	if err := mkdirPrivate(c.dir); err != nil {
		return err
	}
	if err := writePrivate(filepath.Join(c.dir, "codes.json"), []byte(toJSONIndent(list, 2)+"\n"), true); err != nil {
		return err
	}
	c.list = list
	return nil
}

// of: a source's codes, in the order they were added.
func (c *codes) of(source string) []code {
	return append([]code(nil), c.list[source]...)
}

// add: stores code for source, or why it is refused.
func (c *codes) add(source, text string) (string, error) {
	if !codeRe.MatchString(text) {
		return "", errors.New("a code is 4 to 64 letters, digits or -")
	}
	have := c.of(source)
	for _, x := range have {
		if strings.EqualFold(x.Code, text) {
			return "", errors.New("this code is already added")
		}
	}
	if len(have) >= codesMax {
		return "", fmt.Errorf("a source takes at most %d codes", codesMax)
	}
	var id string
	for {
		id = randHex(4)
		dup := false
		for _, x := range have {
			dup = dup || x.ID == id
		}
		if !dup {
			break
		}
	}
	next := maps.Clone(c.list)
	next[source] = append(have, code{ID: id, Code: text, AddedAt: nowMs()})
	if err := c.save(next); err != nil {
		return "", err
	}
	return id, nil
}

// remove: a source's code by its id; false when there is none.
func (c *codes) remove(source, id string) (bool, error) {
	have := c.of(source)
	var left []code
	found := false
	for _, x := range have {
		if x.ID == id {
			found = true
		} else {
			left = append(left, x)
		}
	}
	if !found {
		return false, nil
	}
	next := maps.Clone(c.list)
	if len(left) > 0 {
		next[source] = left
	} else {
		delete(next, source)
	}
	err := c.save(next)
	return err == nil, err
}

// removeSource: every code of a source (the source is removed).
func (c *codes) removeSource(source string) error {
	if _, ok := c.list[source]; ok {
		// The source removal is already committed, even if cleanup fails.
		delete(c.list, source)
		return c.save(c.list)
	}
	return nil
}
