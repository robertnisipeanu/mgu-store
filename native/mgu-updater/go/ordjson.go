package main

// JSON objects with their keys in JavaScript's order, for what is hashed
// as JSON.stringify writes it (a repo component's listing, contentSpec):
// array-index keys first in ascending order, then the others as they came.

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

type kv struct {
	k string
	v any
}

// ordObj: an object; values are ordObj, []any, string, float64, bool or nil.
type ordObj []kv

func (o ordObj) get(k string) (any, bool) {
	for _, e := range o {
		if e.k == k {
			return e.v, true
		}
	}
	return nil, false
}

func isIndexKey(k string) bool {
	if k == "" || (len(k) > 1 && k[0] == '0') {
		return false
	}
	n, err := strconv.ParseUint(k, 10, 32)
	return err == nil && n < math.MaxUint32
}

// set: Object.assign of one key: an existing key keeps its place.
func (o ordObj) set(k string, v any) ordObj {
	for i, e := range o {
		if e.k == k {
			o[i].v = v
			return o
		}
	}
	o = append(o, kv{k, v})
	return o.order()
}

func (o ordObj) order() ordObj {
	sort.SliceStable(o, func(i, j int) bool {
		a, b := isIndexKey(o[i].k), isIndexKey(o[j].k)
		if a && b {
			x, _ := strconv.ParseUint(o[i].k, 10, 32)
			y, _ := strconv.ParseUint(o[j].k, 10, 32)
			return x < y
		}
		return a && !b
	})
	return o
}

func (o ordObj) copy() ordObj { return append(ordObj(nil), o...) }

func parseOrdered(b []byte) (any, error) {
	d := json.NewDecoder(bytes.NewReader(b))
	d.UseNumber()
	v, err := ordValue(d)
	if err != nil {
		return nil, err
	}
	if _, err := d.Token(); err != io.EOF {
		return nil, fmt.Errorf("trailing data")
	}
	return v, nil
}

func ordValue(d *json.Decoder) (any, error) {
	t, err := d.Token()
	if err != nil {
		return nil, err
	}
	switch x := t.(type) {
	case json.Delim:
		if x == '{' {
			var o ordObj
			for d.More() {
				kt, err := d.Token()
				if err != nil {
					return nil, err
				}
				v, err := ordValue(d)
				if err != nil {
					return nil, err
				}
				k := kt.(string)
				found := false
				for i := range o {
					if o[i].k == k {
						o[i].v = v
						found = true
					}
				}
				if !found {
					o = append(o, kv{k, v})
				}
			}
			if _, err := d.Token(); err != nil {
				return nil, err
			}
			if o == nil {
				o = ordObj{}
			}
			return o.order(), nil
		}
		a := []any{}
		for d.More() {
			v, err := ordValue(d)
			if err != nil {
				return nil, err
			}
			a = append(a, v)
		}
		if _, err := d.Token(); err != nil {
			return nil, err
		}
		return a, nil
	case json.Number:
		f, err := x.Float64()
		return f, err
	default:
		return x, nil
	}
}

// generic: the value as the rest of the updater reads JSON.
func generic(v any) any {
	switch x := v.(type) {
	case ordObj:
		o := O{}
		for _, e := range x {
			o[e.k] = generic(e.v)
		}
		return o
	case []any:
		a := make([]any, len(x))
		for i, e := range x {
			a[i] = generic(e)
		}
		return a
	}
	return v
}

func jsNumberText(f float64) string {
	if math.IsInf(f, 0) || math.IsNaN(f) {
		return "null"
	}
	a := math.Abs(f)
	if a == 0 {
		return "0"
	}
	if a >= 1e-6 && a < 1e21 {
		return strconv.FormatFloat(f, 'f', -1, 64)
	}
	s := strconv.FormatFloat(f, 'e', -1, 64)
	mant, exp, _ := strings.Cut(s, "e")
	n, _ := strconv.Atoi(exp)
	if n >= 0 {
		return mant + "e+" + strconv.Itoa(n)
	}
	return mant + "e" + strconv.Itoa(n)
}

func jsQuote(s string) string {
	var b strings.Builder
	b.WriteByte('"')
	for i := 0; i < len(s); {
		r, size := utf8.DecodeRuneInString(s[i:])
		switch {
		case r == '"':
			b.WriteString(`\"`)
		case r == '\\':
			b.WriteString(`\\`)
		case r == '\b':
			b.WriteString(`\b`)
		case r == '\f':
			b.WriteString(`\f`)
		case r == '\n':
			b.WriteString(`\n`)
		case r == '\r':
			b.WriteString(`\r`)
		case r == '\t':
			b.WriteString(`\t`)
		case r < 0x20:
			fmt.Fprintf(&b, `\u%04x`, r)
		default:
			b.WriteString(s[i : i+size])
		}
		i += size
	}
	b.WriteByte('"')
	return b.String()
}

// jsStringify: JSON.stringify(v) of an ordered value.
func jsStringify(v any) string {
	switch x := v.(type) {
	case nil:
		return "null"
	case bool:
		if x {
			return "true"
		}
		return "false"
	case float64:
		return jsNumberText(x)
	case string:
		return jsQuote(x)
	case []any:
		parts := make([]string, len(x))
		for i, e := range x {
			parts[i] = jsStringify(e)
		}
		return "[" + strings.Join(parts, ",") + "]"
	case ordObj:
		parts := make([]string, 0, len(x))
		for _, e := range x {
			parts = append(parts, jsQuote(e.k)+":"+jsStringify(e.v))
		}
		return "{" + strings.Join(parts, ",") + "}"
	}
	return "null"
}

// jsStringifyIndent: JSON.stringify(v, null, 2) of an ordered value.
func jsStringifyIndent(v any, indent string) string {
	var write func(v any, pre string) string
	write = func(v any, pre string) string {
		switch x := v.(type) {
		case []any:
			if len(x) == 0 {
				return "[]"
			}
			in := pre + indent
			parts := make([]string, len(x))
			for i, e := range x {
				parts[i] = in + write(e, in)
			}
			return "[\n" + strings.Join(parts, ",\n") + "\n" + pre + "]"
		case ordObj:
			if len(x) == 0 {
				return "{}"
			}
			in := pre + indent
			parts := make([]string, len(x))
			for i, e := range x {
				parts[i] = in + jsQuote(e.k) + ": " + write(e.v, in)
			}
			return "{\n" + strings.Join(parts, ",\n") + "\n" + pre + "}"
		}
		return jsStringify(v)
	}
	return write(v, "")
}

// del: the object without key k.
func (o ordObj) del(k string) ordObj {
	out := o[:0:0]
	for _, e := range o {
		if e.k != k {
			out = append(out, e)
		}
	}
	return out
}
