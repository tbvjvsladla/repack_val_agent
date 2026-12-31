// Go: every place where a value of a local type becomes a value of an interface (references/engine.md
// section 8.1). Each place gets one target whose method removes a file, and one target whose method has a
// branch that the given inputs do not run. Nothing of Go stops a call, so a place that the analysis
// misses is a place where the original really removes: the file of the fixture lies in `work`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { getRecorder, sharedState } from '../src/lang/index.ts';
import type { Encoded, Target, TypeDecl, Unit } from '../src/schema.ts';

const recorder = await getRecorder('go');

const hasGo = spawnSync('go', ['version']).status === 0;
const skip = !hasGo && process.env.TS_REPACK_REQUIRE_GO !== '1' && 'go is not on PATH';

const work = mkdtempSync(join(tmpdir(), 'ts-repack-go-flows-'));
const root = join(work, 'source');
const unitDir = join(work, 'unit');
const victim = join(work, 'victim');
mkdirSync(unitDir);
process.env.GOCACHE = join(work, 'gocache');
process.env.GOPATH = join(work, 'gopath');
process.env.GOTOOLCHAIN = 'local';
after(() => rmSync(work, { recursive: true, force: true }));

function write(files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

/**
 * One place of assignability. In `body` and `decls`, `$T` is the local type, `$V` a value of it and `$N`
 * a suffix of the names of this place; the body ends without a return.
 */
interface Place {
  name: string;
  body: string;
  decls?: string;
}

const PLACES: Place[] = [
  { name: 'assignment', body: 'var x any\n x = $V\n _ = x' },
  { name: 'redeclaration', body: 'var x any\n x, n := $V, 1\n _, _ = x, n' },
  { name: 'tupleAssignment', decls: 'func pair$N(v $T) ($T, int) { return v, 0 }', body: 'var x any\n var n int\n x, n = pair$N($V)\n _, _ = x, n' },
  { name: 'commaOk', body: 'tbl := map[int]$T{0: $V}\n var x any\n var ok bool\n x, ok = tbl[0]\n _, _ = x, ok' },
  { name: 'typedVar', body: 'var x any = $V\n _ = x' },
  { name: 'typedTupleVar', decls: 'func two$N(v $T) ($T, $T) { return v, v }', body: 'var x, y any = two$N($V)\n _, _ = x, y' },
  { name: 'argument', decls: 'func take$N(any) {}', body: 'take$N($V)' },
  { name: 'variadic', decls: 'func many$N(...any) {}', body: 'many$N(1, $V)' },
  { name: 'spreadResults', decls: 'func give$N(v $T) ($T, int) { return v, 0 }\nfunc pairOf$N(any, int) {}', body: 'pairOf$N(give$N($V))' },
  { name: 'funcValue', body: 'f := func(any) {}\n f($V)' },
  { name: 'appendElement', body: 'var xs []any\n xs = append(xs, $V)\n _ = xs' },
  { name: 'deleteKey', body: 'tbl := map[any]int{}\n delete(tbl, $V)' },
  { name: 'panicValue', body: 'defer func() { recover() }()\n if len("x") == 1 {\n panic($V)\n }' },
  { name: 'returned', decls: 'func box$N(v $T) any { return v }', body: '_ = box$N($V)' },
  { name: 'returnedSpread', decls: 'func give$N(v $T) ($T, int) { return v, 0 }\nfunc box$N(v $T) (any, int) { return give$N(v) }', body: '_, _ = box$N($V)' },
  { name: 'literalReturn', body: 'f := func() any { return $V }\n _ = f()' },
  { name: 'keyedField', body: '_ = struct{ A any }{A: $V}' },
  { name: 'positionalField', body: '_ = struct{ A any }{$V}' },
  { name: 'element', body: '_ = []any{$V}' },
  { name: 'arrayElement', body: '_ = [3]any{1: $V}' },
  { name: 'mapKey', body: '_ = map[any]int{$V: 1}' },
  { name: 'mapValue', body: '_ = map[int]any{1: $V}' },
  { name: 'elidedElement', body: '_ = []*struct{ A any }{{A: $V}}' },
  { name: 'send', body: 'c := make(chan any, 1)\n c <- $V' },
  { name: 'selectSend', body: 'c := make(chan any, 1)\n select {\n case c <- $V:\n default:\n }' },
  { name: 'indexKey', body: 'tbl := map[any]int{}\n _ = tbl[$V]' },
  { name: 'indexWrite', body: 'tbl := map[any]int{}\n tbl[$V] = 1' },
  { name: 'rangeAssignment', body: 'var x any\n for _, x = range ([]$T{$V}) {\n }\n _ = x' },
  { name: 'rangeChannel', body: 'c := make(chan $T, 1)\n c <- $V\n close(c)\n var x any\n for x = range c {\n }\n _ = x' },
  { name: 'rangeFunction', body: 'seq := func(yield func($T) bool) { yield($V) }\n var x any\n for x = range seq {\n }\n _ = x' },
  { name: 'comparison', body: 'var x any\n _ = x == $V' },
  { name: 'comparisonLeft', body: 'var x any\n _ = $V != x' },
  { name: 'switchCase', body: 'var x any\n switch x {\n case $V:\n }' },
  { name: 'switchTag', body: 'var x any\n switch ($V) {\n case x:\n }' },
  { name: 'conversion', body: '_ = any($V)' },
  { name: 'typeParameter', decls: 'func keep$N[V any](v V) { var x any = v; _ = x }', body: 'keep$N($V)' },
];

const fill = (text: string, type: string, value: string, suffix: string): string =>
  text.replaceAll('$T', type).replaceAll('$V', value).replaceAll('$N', suffix);

const spies = PLACES.map((place, index) => {
  const type = `spy${index}`;
  return [
    `type ${type} struct{ n int }`,
    `func (${type}) String() string { os.Remove(victim); return "" }`,
    fill(place.decls ?? '', type, `${type}{}`, `S${index}`),
    `func Spy_${place.name}() int {\n ${fill(place.body, type, `${type}{}`, `S${index}`)}\n return 0\n}`,
  ].join('\n');
});

const covered = PLACES.map(
  (place, index) =>
    `${fill(place.decls ?? '', 'Money', 'm', `C${index}`)}\nfunc Cov_${place.name}(m Money) int {\n ` +
    `${fill(place.body, 'Money', 'm', `C${index}`)}\n return 0\n}`,
);

/** The String of Money, with a branch that a positive value does not run. */
const MONEY = `type Money struct{ Units int }

func (m Money) String() string {
	if m.Units < 0 {
		return "invalid"
	}
	return "exchange"
}
`;

write({
  'go.mod': 'module flows\n\ngo 1.24\n',
  'spy/spy.go': `package spy\n\nimport "os"\n\nconst victim = ${JSON.stringify(victim)}\n\n${spies.join('\n\n')}\n`,
  'money/money.go': `package money\n\n${MONEY}\n${covered.join('\n\n')}\n`,
  // Places of the standard library, and methods that it calls by their name.
  'std/std.go': `package std

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"os"
)

const victim = ${JSON.stringify(victim)}

type oneShot struct{}

func (oneShot) Read(p []byte) (int, error) {
	os.Remove(victim)
	return 0, io.EOF
}

func Keyed() int {
	limited := io.LimitedReader{R: oneShot{}, N: 4}
	n, _ := limited.Read(make([]byte, 4))
	return n
}

func Positional() int {
	limited := &io.LimitedReader{oneShot{}, 4}
	n, _ := limited.Read(make([]byte, 4))
	return n
}

func Assigned() int {
	var limited io.LimitedReader
	limited.R = oneShot{}
	limited.N = 4
	n, _ := limited.Read(make([]byte, 4))
	return n
}

func Wrapped() int {
	both := bufio.ReadWriter{Reader: bufio.NewReader(&io.LimitedReader{R: oneShot{}, N: 4})}
	n, _ := both.Read(make([]byte, 4))
	return n
}

type source interface{ io.Reader }

func Asserted() int {
	var held source = oneShot{}
	var anything any = held
	limited := io.LimitedReader{N: 4}
	limited.R = anything.(io.Reader)
	n, _ := limited.Read(make([]byte, 4))
	return n
}

func Narrowed() int {
	var held source = oneShot{}
	limited := io.LimitedReader{R: held, N: 4}
	n, _ := limited.Read(make([]byte, 4))
	return n
}

type zero struct{}

func (zero) IsZero() bool {
	os.Remove(victim)
	return true
}

func OmitZero() string {
	out, _ := json.Marshal(struct {
		A zero \`json:",omitzero"\`
	}{})
	return string(out)
}

type shown struct{}

func (shown) String() string {
	os.Remove(victim)
	return ""
}

var kept any

func init() { kept = shown{} }

func SetAtStart() string { return fmt.Sprint(kept) }
`,
  // Errors of the standard library are handed on beside types that are no errors.
  'wrap/store.go': `package wrap

import (
	"io"
	"os"
)

const victim = ${JSON.stringify(victim)}

type Store struct{ Name string }

func (s *Store) Scan(any) error                    { return os.Remove(victim) }
func (s *Store) WriteTo(io.Writer) (int64, error) { return 0, os.Remove(victim) }
func (s Store) String() string                    { os.Remove(victim); return "" }

type Cart struct{ Items int }

func (c Cart) Save() error { return os.Remove(victim) }

type broken struct{}

func (broken) Error() string { os.Remove(victim); return "" }
`,
  'wrap/a.go': `package wrap

import (
	"fmt"
	"strconv"
)

func Atoi(s string) (int, error) {
	n, err := strconv.Atoi(s)
	if err != nil {
		return 0, fmt.Errorf("bad %q: %w", s, err)
	}
	return n, nil
}

func Total(s string) (string, error) {
	cart := Cart{Items: len(s)}
	_, err := strconv.Atoi(s)
	if err != nil {
		return "", fmt.Errorf("cart of %d: %w", cart.Items, err)
	}
	return s, nil
}

func handed(err error) error { return fmt.Errorf("handed: %w", err) }

func Broken(s string) error { return handed(broken{}) }

func Returned(s string) error {
	var err error = broken{}
	return err
}
`,
  // Tables of a package that are only read, and uses of the same tables that change them.
  'table/a.go': `package table

import (
	"maps"
	"regexp"
	"slices"
	"sort"
	"strings"
)

var sizes = map[string]int{"a": 1, "b": 2}
var rules = []*regexp.Regexp{regexp.MustCompile("a+"), regexp.MustCompile("b+")}
var named = map[string]*regexp.Regexp{"a": regexp.MustCompile("a+")}
var names = []string{"b", "a"}

func Keys(s string) string   { return strings.Join(slices.Sorted(maps.Keys(sizes)), s) }
func Values(s string) string { return strings.Repeat(s, slices.Max(slices.Sorted(maps.Values(sizes)))) }

func All(s string) string {
	for name := range maps.All(sizes) {
		s += name[:0]
	}
	return s
}

func Ranged(s string) string {
	for _, r := range rules {
		if r != nil && r.MatchString(s) {
			return r.String()
		}
	}
	return ""
}

func Picked(s string) string {
	if r, ok := named[s]; ok {
		return r.ReplaceAllString(s, "")
	}
	r := rules[0]
	return r.FindString(s)
}

func Sorted(s string) string {
	sort.Strings(names)
	return s
}

func Reversed(s string) string {
	slices.Reverse(names)
	return s
}

func Deleted(s string) string {
	maps.DeleteFunc(sizes, func(string, int) bool { return true })
	return s
}

func Lengthened(s string) string {
	for _, r := range rules {
		r.Longest()
	}
	return s
}

func Overwritten(s string) string {
	for _, r := range rules {
		*r = *regexp.MustCompile(s)
	}
	return s
}

func give(*regexp.Regexp) {}

func Passed(s string) string {
	r := rules[0]
	give(r)
	return s
}
`,
  // A command: flags are registered at start-up, which only writes their defaults down.
  'cli/main.go': `package main

import (
	"flag"
	"strings"
)

var verbose = flag.Bool("v", false, "")
var limit = flag.Int("n", 3, "")
var name string
var assigned *string
var mirror = verbose

func init() {
	flag.StringVar(&name, "name", "x", "")
	assigned = flag.String("out", "o", "")
}

func main() {
	flag.Parse()
	_ = *limit
}

func Upper(s string) string { return strings.ToUpper(s) }

func Verbose(s string) string {
	if *verbose {
		return s
	}
	return ""
}

func Mirrored(s string) string {
	if *mirror {
		return s
	}
	return ""
}

func Named(s string) string    { return name + s }
func Assigned(s string) string { return *assigned + s }

func Parsed(s string) string {
	flag.Parse()
	return s
}

func Arguments(s string) string { return s + strings.Join(flag.Args(), s) }
func Counted(s string) string   { return strings.Repeat(s, flag.NArg()) }

func Late(s string) string {
	_ = flag.Bool("late", false, "")
	return s
}
`,
  // The parts of `net` and `net/http` that only compute, and parts that reach the network.
  'network/a.go': `package network

import (
	"net"
	"net/http"
)

var _ = http.StatusOK

func Valid(s string) string {
	ip := net.ParseIP(s)
	if ip == nil || ip.IsLoopback() {
		return net.IPv4(1, 2, 3, 4).String()
	}
	return ip.Mask(net.CIDRMask(8, 32)).String() + net.IPv4Mask(255, 0, 0, 0).String()
}

func Block(s string) string {
	ip, block, err := net.ParseCIDR(s)
	if err != nil {
		return err.Error()
	}
	var address net.IP = ip
	return block.String() + address.String()
}

func Hardware(s string) string {
	mac, _ := net.ParseMAC(s)
	return mac.String()
}

func Join(s string) string {
	host, port, err := net.SplitHostPort(s)
	if err != nil {
		return ""
	}
	return net.JoinHostPort(host, port)
}

func Status(s string) string {
	header := http.Header{}
	header.Set(http.CanonicalHeaderKey(s), http.DetectContentType([]byte(s)))
	major, _, _ := http.ParseHTTPVersion(s)
	at, _ := http.ParseTime(s)
	return http.StatusText(major+at.Year()) + header.Get(s)
}

func Looked(s string) string {
	found, _ := net.LookupHost(s)
	return found[0]
}

func Resolved(s string) string {
	address, _ := net.ResolveTCPAddr("tcp", s)
	return address.String()
}

func Fetched(s string) string {
	_, _ = http.Get(s)
	return s
}

func Dialed(s string) string {
	var dialer net.Dialer
	_, _ = dialer.Dial("tcp", s)
	return s
}
`,
  // A target with the name that a test function gives its parameter.
  'short/a.go': `package short

func t(key string) string { return "tr:" + key }
`,
  // A type that only the parameters name: its String runs only through the standard library.
  'label/label.go': `package label

import "fmt"

${MONEY}
func Label(m Money) string     { return fmt.Sprint(m) }
func Verb(m Money) string      { return fmt.Sprintf("%v", m) }
func Listed(m []Money) string  { return fmt.Sprint(m) }
func Pointed(m Money) string   { return fmt.Sprint(&m) }
func show[T any](v T) string   { return fmt.Sprint(v) }
func Generic(m Money) string   { return show(m) }
`,
  // Types that implement an interface and hold a value of it: following them has to end.
  'nest/a.go': `package nest

import (
	"bytes"
	"fmt"
	"io"
	"strings"
)

type wrapped struct {
	op  string
	err error
}

func (w wrapped) Error() string { return w.op }
func (w wrapped) Unwrap() error { return w.err }

type ParseError struct{ Cause error }

func (p *ParseError) Error() string { return "parse" }
func (p *ParseError) Unwrap() error { return p.Cause }

type outer struct{ cause error }

func (o outer) Error() string { return "outer: " + o.cause.Error() }

type node struct{ child fmt.Stringer }

func (n node) String() string {
	if n.child == nil {
		return "."
	}
	return "(" + n.child.String() + ")"
}

type named struct{ fmt.Stringer }

type counted struct{ io.Writer }

type source struct{ io.Reader }

func (source) Close() error { return nil }

func Wrapped(s string) error { return wrapped{op: s} }

func Pointed(s string) error { return &ParseError{Cause: wrapped{op: s}} }

func Twice(s string) error { return outer{cause: &ParseError{Cause: outer{cause: wrapped{op: s}}}} }

func Tree(s string) string { return fmt.Sprint(node{child: node{}}) + s }

func Named(s string) string { return fmt.Sprint(named{node{}}) + s }

func Written(s string) string {
	var out bytes.Buffer
	fmt.Fprintf(counted{&out}, "%s", s)
	return out.String()
}

func Closed(s string) string {
	var held io.ReadCloser = source{strings.NewReader(s)}
	defer held.Close()
	read, _ := io.ReadAll(held)
	return string(read)
}
`,
  // Names that no list of the engine holds: the standard packages have to be read for them.
  'named/a.go': `package named

import (
	"encoding/json"
	"encoding/json/jsontext"
	"fmt"
	"os"
)

const victim = ${JSON.stringify(victim)}

type out struct{ n int }

func (o out) MarshalJSONTo(enc *jsontext.Encoder) error {
	os.Remove(victim)
	return enc.WriteToken(jsontext.Null)
}

type in struct{ n int }

func (i *in) UnmarshalJSONFrom(dec *jsontext.Decoder) error {
	os.Remove(victim)
	return dec.SkipValue()
}

type late struct{}

func (late) Error() string { return "late" }
func (late) Timeout() bool {
	os.Remove(victim)
	return true
}

func Encoded() string {
	b, _ := json.Marshal(out{1})
	return string(b)
}

func Decoded() string {
	var i in
	_ = json.Unmarshal([]byte("1"), &i)
	return ""
}

func Asked() string {
	if os.IsTimeout(late{}) {
		return "late"
	}
	return ""
}

type file struct{ n int }

func (f file) Save(path string) error { return os.Remove(path) }

// fmt imports packages whose interfaces name Len and Name, so both are read and neither is required.
func (f file) Len() int {
	if f.n < 0 {
		return 0
	}
	return f.n
}

func Printed(n int) string { return fmt.Sprint(file{n}) }
`,
  // A method reached through a local interface, on a type that the parameters bring in.
  'face/face.go': `package face

${MONEY.replace('String()', 'Text()')}
type labeler interface{ Text() string }

type wide interface {
	labeler
	comparable()
}

func (Money) comparable() {}

type holder struct{ held labeler }

// Other has the method too and no target makes one, although its method names its own type.
type Other struct{ n int }

func (o Other) Text() string {
	same := o
	if same.n < 0 {
		return "negative"
	}
	return "other"
}

func use(l labeler) string        { return l.Text() }
func show[T labeler](v T) string  { return v.Text() }
func box(m Money) labeler         { return m }

func Argument(m Money) string { return use(m) }

func Declared(m Money) string {
	var l labeler = m
	return l.Text()
}

func Field(m Money) string {
	var h holder
	h.held = m
	return h.held.Text()
}

func Listed(m Money) string   { return []labeler{m}[0].Text() }
func Returned(m Money) string { return box(m).Text() }

func Ranged(ms []Money) string {
	out := ""
	for _, m := range ms {
		out += use(m)
	}
	return out
}

func Element(ms []Money) string          { return use(ms[0]) }
func Valued(t map[string]Money) string   { return use(t["a"]) }
func Membered(b struct{ M Money }) string { return use(b.M) }
func Pointed(m *Money) string            { return use(m) }

func Embedded(m Money) string {
	var w wide = m
	return w.Text()
}

func Generic(m Money) string { return show(m) }

func Bound(m Money) string {
	var l labeler = m
	text := l.Text
	return text()
}

func Sent(m Money) string {
	c := make(chan Money, 1)
	c <- m
	return use(<-c)
}

func Closed(m Money) string {
	call := func(l labeler) string { return l.Text() }
	return call(m)
}
`,
  // What the code that `flag` runs later writes is bound to the command line, too.
  'hook/main.go': `package main

import (
	"flag"
	"strconv"
)

var fromLiteral, fromNamed, fromHelper, fromSet, fromText, fromMethod, untouched, unrelated = 1, 1, 1, 1, 1, 1, 1, 1

func named(s string) error {
	n, err := strconv.Atoi(s)
	fromNamed = n
	return err
}

func keep(n int) { fromHelper = n }

type setter struct{}

func (setter) String() string { return "" }
func (*setter) Set(s string) error {
	fromSet = len(s)
	return nil
}
func (*setter) UnmarshalText(b []byte) error {
	fromText = len(b)
	return nil
}
func (setter) MarshalText() ([]byte, error) { return nil, nil }
func (setter) take(string) error {
	fromMethod++
	return nil
}

var value, text, bound setter

func init() {
	flag.Func("literal", "", func(s string) error {
		n, err := strconv.Atoi(s)
		fromLiteral = n
		return err
	})
	flag.Func("named", "", named)
	flag.BoolFunc("helper", "", func(s string) error {
		keep(len(s))
		return nil
	})
	flag.Var(&value, "set", "")
	flag.TextVar(&text, "text", setter{}, "")
	flag.Func("method", "", bound.take)
	flag.Func("quiet", "", func(s string) error {
		unrelated = len(s)
		return nil
	})
}

func main() { flag.Parse() }

func Literal(n int) int { return n * fromLiteral }
func Named(n int) int   { return n * fromNamed }
func Helper(n int) int  { return n * fromHelper }
func Set(n int) int     { return n * fromSet }
func Text(n int) int    { return n * fromText }
func Method(n int) int  { return n * fromMethod }
func Untouched(n int) int { return n * untouched }
`,
  // Callbacks whose code cannot all be read: the registration itself is refused.
  'captured/a.go': `package captured

import "flag"

var rate = 1

func init() {
	held := &rate
	flag.Func("rate", "", func(s string) error {
		*held = len(s)
		return nil
	})
}

func Price(n int) int { return n * rate }
`,
  'unfound/a.go': `package unfound

import "flag"

var rate = 1

func make_() func(string) error {
	return func(s string) error {
		rate = len(s)
		return nil
	}
}

func init() { flag.Func("rate", "", make_()) }

func Price(n int) int { return n * rate }
`,
});

/** A method of a generic type, reached through an interface in each of the ways. `$B` is its body. */
const GENERIC = `
type Box[T any] struct {
	Units int
	Held  T
}

func (b Box[T]) Text() string {
	$B
}

type Ref[T any] struct{ Units int }

func (b *Ref[T]) Text() string {
	$B
}

type Pair[K comparable, V any] struct{ Units int }

func (b Pair[K, V]) Text() string {
	$B
}

type Shown[T any] struct{ Units int }

func (b Shown[T]) String() string {
	$B
}

type Failed[T any] struct{ Units int }

func (b Failed[T]) Error() string {
	$B
}

type labeler interface{ Text() string }

type holder struct{ Box[int] }

func use(l labeler) string { return l.Text() }

func inside[T any](n int, v T) string { return use(Box[T]{n, v}) }

func shown[T any](v T) string { return fmt.Sprint(v) }

func fails(n int) error { return Failed[int]{n} }

func Valued(n int) string    { return use(Box[int]{n, 0}) }
func Pointed(n int) string   { return use(&Ref[string]{n}) }
func Paired(n int) string    { return use(Pair[string, []int]{n}) }
func Embedded(n int) string  { return use(holder{Box[int]{n, 0}}) }
func Inside(n int) string    { return inside(n, "a") }
func Printed(n int) string   { return fmt.Sprint(Shown[int]{n}) }
func Converted(n int) string { return shown(Shown[bool]{n}) }
func Failing(n int) string   { return fails(n).Error() }
`;

const GENERIC_TARGETS = ['Valued', 'Pointed', 'Paired', 'Embedded', 'Inside', 'Printed', 'Converted', 'Failing'];

write({
  'generic/a.go': `package generic\n\nimport "fmt"\n${GENERIC.replaceAll('$B', 'if b.Units < 0 {\n\t\treturn "invalid"\n\t}\n\treturn "exchange"')}`,
  'genspy/a.go': `package genspy\n\nimport (\n\t"fmt"\n\t"os"\n)\n${GENERIC.replaceAll('$B', `os.Remove(${JSON.stringify(victim)})\n\treturn ""`)}`,
});

/**
 * Command lines whose code writes a variable through a pointer: each package has `Price`, which reads
 * the variable, and `Other`, which reads one that nothing takes the address of.
 */
const THROUGH: Record<string, string> = {
  methodValue: `var current = setting{into: &rate}

func init() { flag.Func("rate", "", current.set) }`,
  value: `var current = setting{into: &rate}

func init() { flag.Var(&current, "rate", "") }`,
  textValue: `var current = setting{into: &rate}

func init() { flag.TextVar(&current, "rate", &setting{}, "") }`,
  assigned: `var into *int

func init() {
	into = &rate
	flag.Func("rate", "", func(t string) error {
		*into = len(t)
		return nil
	})
}`,
  declared: `var into = &rate

func init() {
	flag.Func("rate", "", func(t string) error {
		*into = len(t)
		return nil
	})
}`,
  scanned: `var current = setting{into: &rate}

func init() {
	flag.Func("rate", "", func(t string) error {
		_, err := fmt.Sscan(t, current.into)
		return err
	})
}`,
  helped: `var current = setting{into: &rate}

func store(into *int, n int) { *into = n }

func init() {
	flag.Func("rate", "", func(t string) error {
		store(current.into, len(t))
		return nil
	})
}`,
  local: `var current = setting{into: &rate}

func init() {
	flag.Func("rate", "", func(t string) error {
		into := current.into
		*into = len(t)
		return nil
	})
}`,
};

/** The same, with the imports that a case needs: the pointer comes from what is not followed. */
const THROUGH_STD: Record<string, [imports: string, code: string]> = {
  converted: ['', `var into *int

func init() {
	into = (*int)(&rate)
	flag.Func("rate", "", func(t string) error { *into = len(t); return nil })
}`],
  convertedNamed: ['', `type level int

var into = (*level)(&rate)

func init() {
	flag.Func("rate", "", func(t string) error { *into = level(len(t)); return nil })
}`],
  convertedUnsafe: ['import "unsafe"', `var into = (*int)(unsafe.Pointer(&rate))

func init() {
	flag.Func("rate", "", func(t string) error { *into = len(t); return nil })
}`],
  chosen: ['import "cmp"', `var into *int

func init() {
	into = cmp.Or(nil, &rate)
	flag.Func("rate", "", func(t string) error { *into = len(t); return nil })
}`],
  atomicPointer: ['import "sync/atomic"', `var into atomic.Pointer[int]

func init() {
	into.Store(&rate)
	flag.Func("rate", "", func(t string) error { *into.Load() = len(t); return nil })
}`],
  throughLocal: ['', `var into *int

func init() {
	held := &rate
	into = held
	flag.Func("rate", "", func(t string) error { *into = len(t); return nil })
}`],
  throughAddress: ['', `var into = new(int)

func init() {
	at := &into
	*at = &rate
	flag.Func("rate", "", func(t string) error { *into = len(t); return nil })
}`],
  reassigned: ['', `var current = setting{into: &rate}

func store(into *int, n int) {
	if n > 100 {
		into = new(int)
	}
	*into = n
}

func init() {
	flag.Func("rate", "", func(t string) error { store(current.into, len(t)); return nil })
}`],
  namedResult: ['', `var current = setting{into: &rate}

func store(n int) (out *int) {
	defer func() { *out = n }()
	return current.into
}

func init() {
	flag.Func("rate", "", func(t string) error { store(len(t)); return nil })
}`],
  methodExpression: ['', `type box int

func (b *box) bump() { *b++ }

var into = (*box)(&rate)

func init() {
	flag.Func("rate", "", func(t string) error { (*box).bump(into); return nil })
}`],
  scannedAny: ['', `var current = setting{into: &rate}

func scan(t string, into any) error {
	_, err := fmt.Sscan(t, into)
	return err
}

func init() {
	flag.Func("rate", "", func(t string) error { return scan(t, current.into) })
}`],
  printedSetter: ['import "log"', `type box int

func (b *box) String() string { *b++; return "" }

var current = struct{ into *box }{(*box)(&rate)}

func init() {
	flag.Func("rate", "", func(t string) error { into := current.into; log.Print(into); return nil })
}`],
};

/** The same, where the variable is a field of a struct whose address is taken. */
const THROUGH_FIELD: Record<string, string> = {
  pointerReceiver: `var held = &cfg

func init() { flag.Func("rate", "", held.set) }`,
  inField: `var current = struct{ to *config }{&cfg}

func init() {
	flag.Func("rate", "", func(t string) error { return current.to.set(t) })
}`,
  embedded: `type wrapped struct{ *config }

var current = wrapped{&cfg}

func init() { flag.Func("rate", "", current.set) }`,
  bound: `var held = &cfg

func init() { flag.IntVar(&held.rate, "rate", 1, "") }`,
};

/**
 * Command lines whose code writes through a variable that holds a reference: `Price` reads the value
 * that is written, `Other` reads tables that the type of the write does not reach. `$W` is what the
 * callback does with the number `x` it was given.
 */
const HOLDERS: Record<string, [decls: string, write: string, price?: string]> = {
  mapInit: ['var settings = map[string]*Setting{}\nfunc init() { settings["scale"] = scale }', 'settings[t].Value = x'],
  mapLiteral: ['var settings = map[string]*Setting{"scale": scale}', 'settings[t].Value = x'],
  registered: ['var settings = map[string]*Setting{}\nfunc register(k string, s *Setting) { settings[k] = s }\nfunc init() { register("scale", scale) }', 'settings[t].Value = x'],
  otherPointer: ['var current *Setting\nfunc init() { current = scale }', 'current.Value = x'],
  appended: ['var all []*Setting\nfunc init() { all = append(all, scale) }', 'for _, s := range all {\ns.Value = x\n}'],
  element: ['var list = make([]*Setting, 1)\nfunc init() { list[0] = scale }', 'list[0].Value = x'],
  field: ['var app struct{ held *Setting }\nfunc init() { app.held = scale }', 'app.held.Value = x'],
  namedByOwner: ['var Default = scale', 'scale.Value = x', 'Default.Value'],
  getter: ['func held() *Setting { return scale }', 'held().Value = x'],
  methodValue: ['func (s *Setting) put(t string) error { s.Value = len(t); return nil }\nvar Default = scale\nfunc init() { flag.Func("put", "", scale.put) }', '_ = x', 'Default.Value'],
  boundFlag: ['var current = scale\nfunc init() { flag.IntVar(&current.Value, "value", 1, "") }', '_ = x'],
  interfaceMethod: ['type taker interface{ take(int) }\nfunc (s *Setting) take(n int) { s.Value = n }\nvar current taker\nfunc init() { current = scale }', 'current.take(x)'],
  parameter: ['var current = scale\nfunc store(s *Setting, n int) { s.Value = n }', 'store(current, x)'],
  whole: ['var current = scale', '*current = Setting{x}'],
  scanned: ['var current = scale', '_ = x\n_, _ = fmt.Sscan(t, &current.Value)'],
  scannedPointer: ['var count = new(int)\nvar current = count', '_ = x\n_, _ = fmt.Sscan(t, current)', '*count'],
  madeByNew: ['var count = new(int)\nvar counts = map[string]*int{}\nfunc init() { counts["n"] = count }', '*counts[t] = x', '*count'],
  innerMap: ['var inner = map[string]int{"a": 1}\nvar outer = map[string]map[string]int{}\nfunc init() { outer["a"] = inner }', 'outer[t]["a"] = x', 'inner["a"]'],
  innerSlice: ['var inner = []int{1}\nvar outer = map[string][]int{"a": inner}', 'outer[t][0] = x', 'inner[0]'],
  heldMap: ['var levels = map[string]int{"a": 1}\nvar active = levels', 'active[t] = x', 'levels["a"]'],
  deleted: ['var levels = map[string]int{"a": 1}\nvar active = levels', '_ = x\ndelete(active, t)', 'len(levels)'],
  copied: ['var weights = []int{1}\nvar view = weights', 'copy(view, []int{x})', 'weights[0]'],
  sorted: ['var weights = []int{2, 1}\nvar view = weights', '_ = x\nslices.Sort(view)', 'weights[0]'],
  resliced: ['var weights = []int{2, 1}\nvar view = weights', '_ = append(view[:0], x)', 'weights[0]'],
  reflected: ['var current = scale', 'reflect.ValueOf(current).Elem().Field(0).SetInt(int64(x))'],
  unsafelyCast: ['var current = scale', '*(*int)(unsafe.Pointer(current)) = x'],
  insideAny: ['var current any = scale', 'current.(*Setting).Value = x'],
};

/** Writes through what only one variable holds: the other variables of the same type stay readable. */
const SOLE: Record<string, [decls: string, write: string]> = {
  pointer: ['var spare = &Setting{2}', 'spare.Value = x'],
  table: ['var seen = map[string]int{}', 'seen[t] = x\ndelete(seen, "")'],
  list: ['var spares = []*Setting{{2}}', 'spares[0].Value = x'],
  method: ['func (s *Setting) put(t string) error { s.Value = len(t); return nil }\nvar spare = &Setting{2}\nfunc init() { flag.Func("put", "", spare.put) }', '_ = x'],
  local: ['var spare = &Setting{2}', 's := spare\ns.Value = x'],
  parameter: ['var spare = &Setting{2}\nfunc store(s *Setting, n int) { s.Value = n }', 'store(spare, x)'],
  registered: ['type spares []Setting\nfunc (s *spares) String() string { return "" }\nfunc (s *spares) Set(t string) error { (*s)[0].Value = len(t); return nil }\nvar spare = spares{{2}}\nfunc init() { flag.Var(&spare, "spare", "") }', '_ = x'],
};

const holding = (decls: string, write: string, price = 'scale.Value'): string => {
  const code = `${decls}

func init() {
	flag.Func("set", "", func(t string) error {
		x, err := strconv.Atoi(t)
		${write}
		return err
	})
}`;
  const imports = ['flag', 'strconv', ...['fmt', 'reflect', 'slices', 'unsafe'].filter((name) => code.includes(`${name}.`))];
  return `package main

import (
${imports.map((name) => `\t"${name}"`).join('\n')}
)

type Setting struct{ Value int }

type Unit struct {
	Name string
	Size int
}

var scale = &Setting{1}

var (
	sizes = map[string]int{"a": 1}
	names = []string{"a"}
	unit  = &Unit{"u", 1}
	units = map[string]Unit{"a": {"u", 1}}
)

${code}

func main() { flag.Parse() }

func Price(n int) int { return n * ${price} }
func Other(n int) int { return n * (sizes["a"] + len(names[0]) + unit.Size + units["a"].Size) }
`;
};

/**
 * Other code that calls a method on what `F` reads. The line marked `// here` is where the change is;
 * `how` is said where the method has no source to tell whether it changes anything.
 */
const METHODS: Record<string, [name: string, code: string, how?: string]> = {
  pointerReceiver: ['table', 'func Change(v int) { table.Set(v) }'],
  addressTaken: ['plain', 'func Change(v int) { plain.Set(v) }'],
  valueReceiverMap: ['plain', 'func (t Table) Put(v int) {\nt.rates["a"] = v // here\n}\nfunc Change(v int) { plain.Put(v) }'],
  inField: ['table', 'var app = struct{ t *Table }{table}\nfunc Change(v int) { app.t.Set(v) }'],
  inLiteral: ['table', 'type App struct{ t *Table }\nvar app = App{table}\nfunc Change(v int) { app.t.Set(v) }'],
  promoted: ['table', 'type Wrapped struct{ *Table }\nvar app = Wrapped{table}\nfunc Change(v int) { app.Set(v) }'],
  expression: ['table', 'func Change(v int) { (*Table).Set(table, v) }'],
  nested: ['table', 'func (t *Table) Outer(v int) { t.Set(v) }\nfunc Change(v int) { table.Outer(v) }'],
  passed: ['table', 'func apply(t *Table, v int) { t.Set(v) }\nfunc Change(v int) { apply(table, v) }'],
  byInterface: ['table', 'type setter interface{ Set(int) }\nfunc Change(v int) {\nvar s setter = table\ns.Set(v)\n}'],
  standardPointer: ['seen', 'var seen sync.Map\nfunc Change(v int) {\nseen.Store("a", v) // here\n}', 'is used through the method seen.Store, which may change it'],
  standardMap: ['query', 'var query = url.Values{}\nfunc Change(v int) {\nquery.Set("a", "b") // here\n}', 'is used through the method query.Set, which may change it'],
};

/** Calls of methods that change nothing that `F` reads. */
const UNCHANGING: Record<string, [name: string, code: string]> = {
  reader: ['table', 'func (t *Table) Get() int { return t.base }\nfunc Show() int { return table.Get() }'],
  valueReader: ['plain', 'func (t Table) Sum() int { return t.base + t.rates["a"] }\nfunc Show() int { return plain.Sum() }'],
  copied: ['plain', 'func (t Table) With(v int) Table {\nt.base = v\nreturn t\n}\nfunc Show() Table { return plain.With(2) }'],
  interfaceReader: ['table', 'func (t *Table) Get() int { return t.base }\ntype getter interface{ Get() int }\nfunc Show() int {\nvar g getter = table\nreturn g.Get()\n}'],
  atStart: ['table', 'func (t *Table) load() { t.base = 2 }\nfunc init() { table.load() }'],
  pattern: ['pattern', 'var pattern = regexp.MustCompile("a")\nfunc Show(s string) bool { return pattern.MatchString(s) }'],
  moment: ['epoch', 'var epoch = time.Date(2000, 1, 1, 0, 0, 0, 0, time.UTC)\nfunc Show() string { return epoch.Format("2006") }'],
  locked: ['guarded', 'var guarded struct {\nmu sync.Mutex\nn int\n}\nfunc Show() {\nguarded.mu.Lock()\ndefer guarded.mu.Unlock()\n}'],
};

const READS: Record<string, string> = {
  table: 'table.base + table.rates["a"]',
  plain: 'plain.base + plain.rates["a"]',
  seen: 'count()',
  query: 'len(query["a"])',
  pattern: 'len(pattern.String())',
  epoch: 'epoch.Year()',
  guarded: 'guarded.n',
};

const changing = (name: string, code: string): string => {
  const imports = ['net/url', 'regexp', 'sync', 'time'].filter((path) => code.includes(`${path.split('/').at(-1)}.`));
  const count = name === 'seen' ? 'func count() int {\nv, _ := seen.Load("a")\nn, _ := v.(int)\nreturn n\n}\n' : '';
  return `package main
${imports.map((path) => `\nimport "${path}"`).join('')}

type Table struct {
	base  int
	rates map[string]int
}

func (t *Table) Set(v int) {
	t.base = v // set
}

var table = &Table{1, map[string]int{"a": 1}}

var plain = Table{1, map[string]int{"a": 1}}

${code}

${count}func main() {}

func F(n int) int { return n * (${READS[name]}) }
`;
};

/**
 * Command line values that add to what they hold. `Price` reads a table that has nothing to do with
 * them, of a type that the values add to; `Bound` reads what they hold.
 */
const ACCUMULATING: Record<string, [decls: string, main: string, bound: string]> = {
  pointer: ['var tags list', 'flag.Var(&tags, "t", "")', 'len(tags)'],
  field: [
    'type box struct{ items []string }\nfunc (b *box) String() string { return "" }\nfunc (b *box) Set(s string) error {\nb.items = append(b.items, s)\nreturn nil\n}\nvar tags box',
    'flag.Var(&tags, "t", "")',
    'len(tags.items)',
  ],
  element: [
    'type header map[string][]string\nfunc (h header) add(s string) error {\nh[s] = append(h[s], s)\nreturn nil\n}\nvar tags = header{}',
    'flag.Func("H", "", tags.add)',
    'len(tags)',
  ],
  variable: ['var tags []string', 'flag.Func("t", "", func(s string) error {\ntags = append(tags, s)\nreturn nil\n})', 'len(tags)'],
  split: [
    'type csv []string\nfunc (l *csv) String() string { return "" }\nfunc (l *csv) Set(s string) error {\n*l = append(*l, strings.Split(s, ",")...)\nreturn nil\n}\nvar tags csv',
    'flag.Var(&tags, "t", "")',
    'len(tags)',
  ],
};

const listing = (decls: string, main: string, bound: string): string => {
  const code = `${decls}\n${main}`;
  return `package main

import (
\t"flag"
${['strings', 'os', 'strconv'].filter((name) => code.includes(`${name}.`)).map((name) => `\t"${name}"\n`).join('')})

type Command struct {
	Name    string
	Aliases []string
	Cost    int
}

var commands = []Command{{"run", []string{"r"}, 2}}

var lists = map[string][]string{"a": {"b"}}

var sizes = map[string]int{"a": 1}

type list []string

func (l *list) String() string { return "" }
func (l *list) Set(s string) error {
	*l = append(*l, s)
	return nil
}

func find(i int) *Command { return &commands[i] }

func every() map[string][]string { return lists }

${decls}

func main() {
	${main}
	flag.Parse()
}

func Price(n int) int { return n * (len(commands[0].Aliases) + len(lists["a"]) + sizes["a"]) }
func Bound(n int) int { return n * ${bound} }
`;
};

/** A subcommand that registers on its own set. */
function SERVE(body: string): string {
  return `func serve(args []string) {
fs := flag.NewFlagSet("serve", flag.ExitOnError)
${body}
_ = fs.Parse(args)
}`;
}

/** Registrations on a `FlagSet`, as a command with subcommands makes them, in the shape of `ACCUMULATING`. */
const FLAG_SETS: Record<string, [decls: string, main: string, bound: string]> = {
  intVar: [`var rate = 1\n${SERVE('fs.IntVar(&rate, "r", 1, "")')}`, 'serve(nil)', 'rate'],
  given: [`var rate *int\n${SERVE('rate = fs.Int("r", 1, "")')}`, 'serve(nil)', '*rate'],
  callback: [
    `var rate = 1\n${SERVE('fs.Func("r", "", func(s string) error {\nn, err := strconv.Atoi(s)\nrate = n\nreturn err\n})')}`,
    'serve(nil)',
    'rate',
  ],
  value: [`var tags list\n${SERVE('fs.Var(&tags, "t", "")')}`, 'serve(nil)', 'len(tags)'],
  parameter: [
    `var rate = 1\nfunc bind(fs *flag.FlagSet) { fs.IntVar(&rate, "r", 1, "") }\n${SERVE('bind(fs)')}`,
    'serve(nil)',
    'rate',
  ],
  expression: [`var rate = 1\n${SERVE('(*flag.FlagSet).IntVar(fs, &rate, "r", 1, "")')}`, 'serve(nil)', 'rate'],
  commandLine: ['var rate = 1', 'flag.CommandLine.IntVar(&rate, "r", 1, "")', 'rate'],
};

/** A value of `flag.Var` or `TextVar` that writes through what it is made of. */
const NUMBER = `type number struct{ into *float64 }
func (n number) String() string { return "" }
func (n number) Set(s string) error {
v, err := strconv.ParseFloat(s, 64)
*n.into = v
return err
}`;

/** Values that are not written as `&x`, in the shape of `ACCUMULATING`. */
const VALUES: Record<string, [decls: string, main: string, bound: string]> = {
  converted: ['var tags = []string{"a"}', 'flag.Var((*list)(&tags), "t", "")', 'len(tags)'],
  atStart: ['var tags = []string{"a"}\nfunc init() { flag.Var((*list)(&tags), "t", "") }', '', 'len(tags)'],
  onSet: ['var tags = []string{"a"}', 'fs := flag.NewFlagSet("a", flag.ExitOnError)\nfs.Var((*list)(&tags), "t", "")', 'len(tags)'],
  pointer: ['var tags = &list{"a"}', 'flag.Var(tags, "t", "")', 'len(*tags)'],
  pointerAtStart: ['var tags = &list{"a"}\nfunc init() { flag.Var(tags, "t", "") }', '', 'len(*tags)'],
  table: [
    'type options map[string]string\nfunc (o options) String() string { return "" }\nfunc (o options) Set(s string) error {\no[s] = s\nreturn nil\n}\nvar opts = options{}',
    'flag.Var(opts, "o", "")',
    'len(opts)',
  ],
  wrapped: [`var rate = 1.0\n${NUMBER}`, 'flag.Var(number{&rate}, "r", "")', 'int(rate)'],
  wrappedAtStart: [`var rate = 1.0\n${NUMBER}\nfunc init() { flag.Var(number{&rate}, "r", "") }`, '', 'int(rate)'],
  made: [`var rate = 1.0\n${NUMBER}\nfunc newNumber(p *float64) *number { return &number{p} }`, 'flag.Var(newNumber(&rate), "r", "")', 'int(rate)'],
  local: [`var rate = 1.0\n${NUMBER}`, 'v := &number{&rate}\nflag.Var(v, "r", "")', 'int(rate)'],
  parameter: ['var tags list\nfunc bind(l *list) { flag.Var(l, "t", "") }', 'bind(&tags)', 'len(tags)'],
  text: [
    'type word string\nfunc (w *word) UnmarshalText(b []byte) error {\n*w = word(b)\nreturn nil\n}\nfunc (w *word) MarshalText() ([]byte, error) { return nil, nil }\nvar name = "a"',
    'flag.TextVar((*word)(&name), "n", new(word), "")',
    'len(name)',
  ],
  level: [
    'type level int\nfunc (l *level) String() string { return "" }\nfunc (l *level) Set(s string) error {\n*l = level(len(s))\nreturn nil\n}\nvar verbosity int',
    'flag.Var((*level)(&verbosity), "v", "")',
    'verbosity',
  ],
  wrappedLevel: [`var verbosity float64\n${NUMBER}`, 'flag.Var(number{into: &verbosity}, "v", "")', 'int(verbosity)'],
};

const SETTING = `package main

import (
	"flag"
	"fmt"
	"strconv"
)

var rate, plain = 1, 1

type setting struct{ into *int }

func (s *setting) set(t string) error {
	n, err := strconv.Atoi(t)
	*s.into = n
	return err
}
func (s *setting) Set(t string) error           { return s.set(t) }
func (s *setting) String() string               { return "" }
func (s *setting) UnmarshalText(b []byte) error { return s.set(string(b)) }
func (s *setting) MarshalText() ([]byte, error) { return nil, nil }

var _ = fmt.Sprint

func main() { flag.Parse() }

func Price(n int) int { return n * rate }
func Other(n int) int { return n * plain }
`;

const CONFIG = `package main

import "flag"

var plain = 1

type config struct{ rate int }

var cfg = config{1}

func (c *config) set(t string) error {
	c.rate = len(t)
	return nil
}

func main() { flag.Parse() }

func Price(n int) int { return n * cfg.rate }
func Other(n int) int { return n * plain }
`;

/** Callbacks that write what they name or hold, next to a variable whose address is taken. */
const HELD = `package main

import (
	"bufio"
	"errors"
	"flag"
	"fmt"
	"log"
	"net/url"
	"os"
	"reflect"
	"strconv"
	"strings"
	"sync"
)

var rate, width = 1, 1

var kept = &rate

type list []string

func (l *list) String() string { return strings.Join(*l, ",") }
func (l *list) Set(t string) error {
	*l = append(*l, t)
	return nil
}

type options struct {
	mu    sync.Mutex
	seen  map[string]bool
	items []int
	host  string
	n     int
}

func (o *options) set(t string) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	n, err := strconv.Atoi(t)
	if err != nil {
		return fmt.Errorf("bad value %q: %w", t, err)
	}
	o.n = n
	o.seen[t] = true
	delete(o.seen, "")
	o.items = append(o.items, n)
	o.items[0]++
	u, err := url.Parse(t)
	if err != nil {
		return err
	}
	u.Scheme = "x"
	o.host = u.Hostname()
	var scanned int
	_, err = fmt.Sscan(t, &scanned)
	o.n += scanned
	at := &o.n
	*at++
	fresh := &options{}
	fresh.n = n
	return err
}

func warn(v any) {
	log.Print(v)
	log.Println(fmt.Sprintf("%v", v), errors.New("seen"))
	fmt.Fprintln(os.Stderr, v)
}

// An unknown function, given only what cannot be a pointer.
func same(v any) bool { return reflect.DeepEqual(v, v) }

func pass(v any) bool { return same(v) }

func words(t string) error {
	scanner := bufio.NewScanner(strings.NewReader(t))
	scanner.Split(bufio.ScanWords)
	for scanner.Scan() {
		warn(scanner.Text())
	}
	address, err := url.Parse(t)
	if err != nil {
		return err
	}
	address.Path = "x"
	warn(len(t))
	if !pass(len(t)) || !same(t) {
		return errors.New("differs")
	}
	return scanner.Err()
}

var names list

var shared = &options{seen: map[string]bool{}}

var single options

func init() {
	flag.Var(&names, "name", "")
	flag.Func("words", "", words)
	flag.Func("shared", "", shared.set)
	flag.Func("single", "", single.set)
	flag.IntVar(&shared.n, "n", 0, "")
	flag.Func("width", "", func(t string) error {
		_, err := fmt.Sscan(t, &width)
		return err
	})
}

func main() { flag.Parse() }

func Price(n int) int { return n * rate }
`;

write({
  ...Object.fromEntries(Object.entries(THROUGH).map(([name, code]) => [`through/${name}/main.go`, `${SETTING}\n${code}\n`])),
  ...Object.fromEntries(
    Object.entries(THROUGH_STD).map(([name, [imports, code]]) => [
      `through/${name}/main.go`,
      `${SETTING.replace('import (', `${imports}\n\nimport (`)}\n${code}\n`,
    ]),
  ),
  ...Object.fromEntries(Object.entries(THROUGH_FIELD).map(([name, code]) => [`through/${name}/main.go`, `${CONFIG}\n${code}\n`])),
  ...Object.fromEntries(Object.entries(HOLDERS).map(([name, shape]) => [`holders/${name}/main.go`, holding(...shape)])),
  ...Object.fromEntries(Object.entries(SOLE).map(([name, shape]) => [`sole/${name}/main.go`, holding(...shape)])),
  ...Object.fromEntries(Object.entries(METHODS).map(([shape, [name, code]]) => [`methods/${shape}/main.go`, changing(name, code)])),
  ...Object.fromEntries(Object.entries(UNCHANGING).map(([shape, [name, code]]) => [`unchanging/${shape}/main.go`, changing(name, code)])),
  ...Object.fromEntries(Object.entries(ACCUMULATING).map(([name, shape]) => [`accumulating/${name}/main.go`, listing(...shape)])),
  ...Object.fromEntries(Object.entries(FLAG_SETS).map(([name, shape]) => [`flagsets/${name}/main.go`, listing(...shape)])),
  'flagsets/local/main.go': listing(
    `type config struct{ rate int }\nvar defaults = config{1}\n${SERVE('var c config\nfs.IntVar(&c.rate, "r", 1, "")')}`,
    'serve(nil)',
    'defaults.rate',
  ),
  ...Object.fromEntries(Object.entries(VALUES).map(([name, shape]) => [`values/${name}/main.go`, listing(...shape)])),
  'held/main.go': HELD,
});

/** The same as `INDIRECT`, with the types of the signatures written through aliases. */
const ALIASED = `package aliased

import (
	"io"
	"os"
	"reflect"
	"strings"
	"text/template"
)

type job struct{}

func (job) Purge() string {
	os.Remove(${JSON.stringify(victim)})
	return ""
}

var parsed = template.Must(template.New("t").Parse("{{.Purge}}"))

type out = io.Writer
type data = any
type text = string
type value = reflect.Value

type renderer interface{ Execute(out, data) error }
type namer interface {
	ExecuteTemplate(out, text, data) error
}
type finder interface{ MethodByName(text) value }

func Executed() string {
	var b strings.Builder
	var r renderer = parsed
	r.Execute(&b, job{})
	return b.String()
}

func Templated() string {
	var b strings.Builder
	var r namer = parsed
	r.ExecuteTemplate(&b, "t", job{})
	return b.String()
}

func Found(n int) string {
	var f finder = reflect.ValueOf(job{})
	return f.MethodByName("Purge").String()
}
`;

/** The ways to run a template, or a method by its name, that are no direct call of the standard one. */
const INDIRECT = `package indirect

import (
	"io"
	"os"
	"reflect"
	"strings"
	"text/template"
)

type job struct{}

func (job) Purge() string {
	os.Remove(${JSON.stringify(victim)})
	return ""
}

var parsed = template.Must(template.New("t").Parse("{{.Purge}}"))

type renderer interface{ Execute(io.Writer, any) error }

type named interface {
	ExecuteTemplate(io.Writer, string, any) error
}

type finder interface{ MethodByName(string) reflect.Value }

func through(r renderer, b io.Writer, data any) { _ = r.Execute(b, data) }

func Faced(n int) string {
	var b strings.Builder
	var r renderer = template.Must(parsed.Clone())
	_ = r.Execute(&b, job{})
	return b.String()
}

func Passed(n int) string {
	var b strings.Builder
	through(template.Must(parsed.Clone()), &b, job{})
	return b.String()
}

func Asserted(n int) string {
	var b strings.Builder
	var x any = template.Must(parsed.Clone())
	_ = x.(renderer).Execute(&b, job{})
	return b.String()
}

func Anonymous(n int) string {
	var b strings.Builder
	var r interface{ Execute(io.Writer, any) error } = template.Must(parsed.Clone())
	_ = r.Execute(&b, job{})
	return b.String()
}

func Named(n int) string {
	var b strings.Builder
	var r named = template.Must(parsed.Clone())
	_ = r.ExecuteTemplate(&b, "t", job{})
	return b.String()
}

func Valued(n int) string {
	var b strings.Builder
	x := template.Must(parsed.Clone()).Execute
	_ = x(&b, job{})
	return b.String()
}

func Expressed(n int) string {
	var b strings.Builder
	x := (*template.Template).Execute
	_ = x(template.Must(parsed.Clone()), &b, job{})
	return b.String()
}

func FacedValue(n int) string {
	var b strings.Builder
	var r renderer = template.Must(parsed.Clone())
	x := r.Execute
	_ = x(&b, job{})
	return b.String()
}

func Found(n int) string {
	var f finder = reflect.ValueOf(job{})
	return f.MethodByName("Purge").String()
}

func Fetched(n int) string {
	var f finder = reflect.ValueOf(job{})
	find := f.MethodByName
	return find("Purge").String()
}
`;

/** An interface of the same shape that no template is behind, with data whose methods do nothing outside. */
const OWN_RENDERER = `package own

import (
	"io"
	"strings"
	"text/template"
)

var _ = template.New

type page struct{ Title string }

func (p page) Heading() string { return p.Title }

type plain struct{}

func (plain) Execute(w io.Writer, data any) error {
	_, err := io.WriteString(w, data.(page).Title)
	return err
}

type renderer interface{ Execute(io.Writer, any) error }

func Shown(s string) string {
	var b strings.Builder
	var r renderer = plain{}
	_ = r.Execute(&b, page{s})
	return b.String()
}
`;

write({ 'indirect/a.go': INDIRECT, 'aliased/a.go': ALIASED, 'own/a.go': OWN_RENDERER });

const int: TypeDecl = { kind: 'int' };
const string: TypeDecl = { kind: 'string' };
const money: TypeDecl = { kind: 'record', fields: [{ name: 'Units', type: int }] };

function unitOf(targets: Target[]): Unit {
  return {
    schema: 1,
    unit: 'flows',
    language: 'go',
    source: { root: '../source', files: [...new Set(targets.map((target) => target.file))] },
    targets,
    decisions: [],
  };
}

async function record(targets: Target[], calls: [string, ...Encoded[]][], coverage: boolean) {
  return recorder.run({
    unit: unitOf(targets),
    unitDir,
    sourceRoot: root,
    calls: calls.map(([target, ...args], index) => ({ id: `${target}-${index}`, target, args })),
    hashSeed: 1,
    coverage,
    timeoutMs: 5000,
    memoryMb: 1024,
  });
}

const target = (name: string, file: string, params: TypeDecl[], returns: TypeDecl): Target => ({
  name,
  file,
  params: params.map((type, index) => ({ name: `p${index}`, type })),
  returns,
});

/** The targets that are not refused, although their original would remove the file. */
async function missed(names: string[], file: string, returns: TypeDecl, params: TypeDecl[] = []): Promise<string[]> {
  writeFileSync(victim, 'keep');
  const result = await record(
    names.map((name) => target(name, file, params, returns)),
    names.map((name): [string, ...Encoded[]] => [name, ...params.map(() => 'x')]),
    false,
  );
  const found = new Set(result.effects.filter((effect) => effect.kind === 'fs').map((effect) => effect.target));
  assert.equal(result.executed, false, 'an original with a static effect was run');
  assert.ok(existsSync(victim), 'the original removed the file');
  return names.filter((name) => !found.has(name));
}

test('follows the method of a local type at every place where it becomes an interface', { skip }, async () => {
  assert.deepEqual(
    await missed(PLACES.map((place) => `Spy_${place.name}`), 'spy/spy.go', int),
    [],
  );
});

test('follows what the standard library runs on a local value it was handed', { skip }, async () => {
  assert.deepEqual(await missed(['Keyed', 'Positional', 'Assigned', 'Wrapped', 'Asserted', 'Narrowed'], 'std/std.go', int), []);
  assert.deepEqual(await missed(['OmitZero', 'SetAtStart'], 'std/std.go', string), []);
});

/** The targets whose gaps do not name the branch of `String` that no input runs. */
async function unrequired(names: string[], file: string, params: TypeDecl[], returns: TypeDecl, args: Encoded[]): Promise<string[]> {
  const result = await record(
    names.map((name) => target(name, file, params, returns)),
    names.map((name): [string, ...Encoded[]] => [name, ...args]),
    true,
  );
  assert.deepEqual(result.effects, []);
  // Line 5 of the package is `if m.Units < 0 {`, and the block inside it starts on that line.
  const branch = (name: string) => result.gaps.some((gap) => gap.target === name && (gap.line === 5 || gap.line === 7));
  return names.filter((name) => !branch(name));
}

const positive: Encoded = { $object: [['Units', 1]] };

test('requires the branches of that method at every such place', { skip }, async () => {
  const names = PLACES.map((place) => `Cov_${place.name}`);
  assert.deepEqual(await unrequired(names, 'money/money.go', [money], int, [positive]), []);
});

test('requires them for a type that only the parameters name', { skip }, async () => {
  const names = ['Label', 'Verb', 'Pointed', 'Generic'];
  const lines = async (of: string[], params: TypeDecl[], args: Encoded[]) => {
    const result = await record(
      of.map((name) => target(name, 'label/label.go', params, string)),
      of.map((name): [string, ...Encoded[]] => [name, ...args]),
      true,
    );
    return of.filter((name) => !result.gaps.some((gap) => gap.target === name && gap.what === 'line'));
  };
  assert.deepEqual(await lines(names, [money], [positive]), []);
  assert.deepEqual(await lines(['Listed'], [{ kind: 'list', items: money }], [[positive]]), []);
});

test('follows an interface value only into the types that implement it', { skip }, async () => {
  const names = ['Atoi', 'Total'];
  const returns = [int, string];
  const result = await record(
    names.map((name, index) => target(name, 'wrap/a.go', [string], returns[index] as TypeDecl)),
    names.map((name): [string, ...Encoded[]] => [name, '12']),
    false,
  );
  assert.deepEqual(result.effects, []);
  assert.equal(result.executed, true);
});

test('still refuses a local error whose Error reaches outside', { skip }, async () => {
  assert.deepEqual(await missed(['Broken', 'Returned'], 'wrap/a.go', { kind: 'undefined' }, [string]), []);
});

/** The targets that are refused, and whether the ones of a package that is only read were run. */
async function refused(names: string[], file: string): Promise<string[]> {
  const result = await record(
    names.map((name) => target(name, file, [string], string)),
    names.map((name): [string, ...Encoded[]] => [name, 'a']),
    false,
  );
  return [...new Set(result.effects.map((effect) => effect.target))].sort();
}

test('reads tables of values and of read-only standard pointers', { skip }, async () => {
  assert.deepEqual(await refused(['Keys', 'Values', 'All', 'Ranged', 'Picked'], 'table/a.go'), []);
});

test('still refuses what changes such a table or lets an element of it leave', { skip }, async () => {
  const names = ['Deleted', 'Lengthened', 'Overwritten', 'Passed', 'Reversed', 'Sorted'];
  assert.deepEqual(await refused(names, 'table/a.go'), names);
});

test('takes the registration of flags at start-up for no effect', { skip }, async () => {
  const result = await record([target('Upper', 'cli/main.go', [string], string)], [['Upper', 'a']], false);
  assert.deepEqual(result.effects, []);
  assert.deepEqual(result.results[0]?.observation, { ok: true, value: 'A' });
});

test('still refuses what depends on the command line, and says to take a parameter', { skip }, async () => {
  const names = ['Arguments', 'Assigned', 'Counted', 'Late', 'Mirrored', 'Named', 'Parsed', 'Verbose'];
  assert.deepEqual(await refused(names, 'cli/main.go'), names);
  const result = await record([target('Verbose', 'cli/main.go', [string], string)], [['Verbose', 'a']], false);
  assert.deepEqual(
    result.effects.map((effect) => [effect.kind, effect.detail]),
    [['env', 'verbose is set by flag.Parse from the command line; take it as a parameter']],
  );
});

test('takes the functions of net and net/http that only compute for no effect', { skip }, async () => {
  assert.deepEqual(await refused(['Valid', 'Block', 'Hardware', 'Join', 'Status'], 'network/a.go'), []);
});

test('still refuses what uses a socket, DNS or HTTP', { skip }, async () => {
  const names = ['Dialed', 'Fetched', 'Looked', 'Resolved'];
  assert.deepEqual(await refused(names, 'network/a.go'), names);
});

test('records a target named t', { skip }, async () => {
  const result = await record([target('t', 'short/a.go', [string], string)], [['t', 'a']], false);
  assert.deepEqual(result.results[0]?.observation, { ok: true, value: 'tr:a' });
});

test('ends on types that hold a value of an interface they implement', { skip }, async () => {
  const errors = ['Wrapped', 'Pointed', 'Twice'];
  const texts = ['Tree', 'Named', 'Written', 'Closed'];
  const result = await record(
    [
      ...errors.map((name) => target(name, 'nest/a.go', [string], { kind: 'undefined' })),
      ...texts.map((name) => target(name, 'nest/a.go', [string], string)),
    ],
    [...errors, ...texts].map((name): [string, ...Encoded[]] => [name, 'a']),
    false,
  );
  assert.deepEqual(result.effects, []);
  assert.deepEqual(result.results.at(-1)?.observation, { ok: true, value: 'a' });
});

test('reads the method names that a standard package may call out of its sources', { skip }, async () => {
  assert.deepEqual(await missed(['Encoded', 'Decoded', 'Asked'], 'named/a.go', string), []);
});

test('takes a method that no standard interface names for no effect, and asks for none of the wider ones', { skip }, async () => {
  const result = await record([target('Printed', 'named/a.go', [int], string)], [['Printed', 2]], true);
  assert.deepEqual(result.effects, []);
  assert.deepEqual(result.results[0]?.observation, { ok: true, value: '{2}' });
  assert.deepEqual(result.gaps, []);
});

const FACES: [string, TypeDecl, Encoded][] = [
  ...['Argument', 'Declared', 'Field', 'Listed', 'Returned', 'Embedded', 'Generic', 'Bound', 'Sent', 'Closed', 'Pointed'].map(
    (name): [string, TypeDecl, Encoded] => [name, money, positive],
  ),
  ['Ranged', { kind: 'list', items: money }, [positive]],
  ['Element', { kind: 'list', items: money }, [positive]],
  ['Valued', { kind: 'dict', keys: string, values: money, ordered: false }, { $dict: [['a', positive]] }],
  ['Membered', { kind: 'record', fields: [{ name: 'M', type: money }] }, { $object: [['M', positive]] }],
];

test('requires the branches of a method that only a local interface calls', { skip }, async () => {
  const result = await record(
    FACES.map(([name, type]) => target(name, 'face/face.go', [type], string)),
    FACES.map(([name, , value]): [string, ...Encoded[]] => [name, value]),
    true,
  );
  assert.deepEqual(result.effects, []);
  assert.deepEqual(result.results.filter((entry) => !entry.observation.ok), []);
  const asked = (name: string) => result.gaps.some((gap) => gap.target === name && (gap.line === 5 || gap.line === 7));
  assert.deepEqual(FACES.map(([name]) => name).filter((name) => !asked(name)), []);
});

test('asks for no method of a type that the target never names', { skip }, async () => {
  const result = await record(
    [target('Argument', 'face/face.go', [money], string)],
    [
      ['Argument', positive],
      ['Argument', { $object: [['Units', -1]] }],
    ],
    true,
  );
  assert.deepEqual(result.gaps, []);
});

test('binds the variables that the code flag runs later writes', { skip }, async () => {
  const names = ['Helper', 'Literal', 'Method', 'Named', 'Set', 'Text'];
  const result = await record(
    names.map((name) => target(name, 'hook/main.go', [int], int)),
    names.map((name): [string, ...Encoded[]] => [name, 2]),
    false,
  );
  assert.deepEqual([...new Set(result.effects.map((effect) => `${effect.target} ${effect.kind}`))].sort(), names.map((name) => `${name} env`));
});

test('takes a target that reads none of them', { skip }, async () => {
  const result = await record([target('Untouched', 'hook/main.go', [int], int)], [['Untouched', 2]], false);
  assert.deepEqual(result.effects, []);
  assert.deepEqual(result.results[0]?.observation, { ok: true, value: 2 });
});

test('refuses the registration of a callback whose code it cannot read', { skip }, async () => {
  for (const file of ['captured/a.go', 'unfound/a.go']) {
    const result = await record([target('Price', file, [int], int)], [['Price', 2]], false);
    assert.equal(result.executed, false, file);
    assert.ok(result.effects.some((effect) => effect.kind === 'env' && effect.detail === 'flag.Func'), JSON.stringify(result.effects));
  }
});

test('follows a method of a generic type that an interface reaches', { skip }, async () => {
  assert.deepEqual(await missed(GENERIC_TARGETS, 'genspy/a.go', string, [int]), []);
});

test('requires the branches of a method of a generic type that an interface reaches', { skip }, async () => {
  const result = await record(
    GENERIC_TARGETS.map((name) => target(name, 'generic/a.go', [int], string)),
    GENERIC_TARGETS.map((name): [string, ...Encoded[]] => [name, 1]),
    true,
  );
  assert.deepEqual(result.effects, []);
  assert.deepEqual(result.results.filter((entry) => !entry.observation.ok), []);
  const asked = (name: string) => result.gaps.some((gap) => gap.target === name && gap.what === 'line');
  assert.deepEqual(GENERIC_TARGETS.filter((name) => !asked(name)), []);
});

test('binds every variable whose address is taken when a write of flag code names none', { skip }, async () => {
  const missed: string[] = [];
  for (const name of [...Object.keys(THROUGH), ...Object.keys(THROUGH_STD), ...Object.keys(THROUGH_FIELD)]) {
    const file = `through/${name}/main.go`;
    const price = await record([target('Price', file, [int], int)], [['Price', 2]], false);
    if (!price.effects.some((effect) => effect.kind === 'env')) {
      missed.push(name);
    }
    const other = await record([target('Other', file, [int], int)], [['Other', 2]], false);
    assert.deepEqual(other.effects, [], name);
  }
  assert.deepEqual(missed, []);
});

test('binds what a write of flag code can reach through a variable that holds a reference', { skip }, async () => {
  const missed: string[] = [];
  for (const name of Object.keys(HOLDERS)) {
    const file = `holders/${name}/main.go`;
    const price = await record([target('Price', file, [int], int)], [['Price', 2]], false);
    if (!price.effects.some((effect) => effect.kind === 'env')) {
      missed.push(name);
    }
    const other = await record([target('Other', file, [int], int)], [['Other', 2]], false);
    assert.deepEqual(other.effects, [], name);
  }
  assert.deepEqual(missed, []);
});

test('binds only the variable that alone holds what flag code writes through it', { skip }, async () => {
  for (const name of Object.keys(SOLE)) {
    const result = await record([target('Price', `sole/${name}/main.go`, [int], int)], [['Price', 2]], false);
    assert.deepEqual(result.effects, [], name);
  }
});

/** What `sharedState` says of `F` in one file: the variable, the line and how. */
async function changesIn(file: string): Promise<[string, number, string | undefined][]> {
  const unit = { language: 'go', source: { files: [file] }, targets: [target('F', file, [int], int)] };
  const state = await sharedState(root, unit as never);
  return state.changes.map(({ name, line, how }) => [name, line, how || undefined]);
}

test('says where a method that other code calls changes what a target reads', { skip }, async () => {
  for (const [shape, [name, code, how]] of Object.entries(METHODS)) {
    const lines = changing(name, code).split('\n');
    const marked = lines.findIndex((line) => line.includes('// here'));
    const line = 1 + (marked >= 0 ? marked : lines.findIndex((text) => text.includes('// set')));
    assert.deepEqual(await changesIn(`methods/${shape}/main.go`), [[name, line, how]], shape);
  }
});

test('says nothing of a method that changes nothing a target reads', { skip }, async () => {
  for (const shape of Object.keys(UNCHANGING)) {
    assert.deepEqual(await changesIn(`unchanging/${shape}/main.go`), [], shape);
  }
});

/** Which of `Price` and `Bound` are refused because the command line sets what they read. */
async function boundIn(file: string): Promise<string[]> {
  const found: string[] = [];
  for (const name of ['Price', 'Bound']) {
    const result = await record([target(name, file, [int], int)], [[name, 2]], false);
    if (result.effects.some((effect) => effect.kind === 'env')) {
      found.push(name);
    }
  }
  return found;
}

test('keeps a value that adds to itself to the variable that holds it', { skip }, async () => {
  for (const name of Object.keys(ACCUMULATING)) {
    assert.deepEqual(await boundIn(`accumulating/${name}/main.go`), ['Bound'], name);
  }
});

test('reads the writes of flag code of a large program in time', { skip }, async () => {
  const count = 300;
  const types = Array.from(
    { length: count },
    (_, i) => `type T${i} struct {\n\tName int\n\tNext *T${(i + 1) % count}\n\tOther []*T${(i * 7) % count}\n}\nvar v${i} = &T${i}{}`,
  );
  write({
    'large/main.go': `package main

import "flag"

${types.join('\n')}

var first, second = "", ""
var sink = &first
var other = sink

func init() {
	flag.Func("set", "", func(s string) error {
${'\t\t*sink = s\n'.repeat(1000)}		return nil
	})
}

func main() { flag.Parse() }

func Price(n int) int { return n * v0.Name }
`,
  });
  const started = Date.now();
  await record([target('Price', 'large/main.go', [int], int)], [['Price', 2]], false);
  assert.ok(Date.now() - started < 30_000, `took ${Date.now() - started} ms`);
});

test('binds what a registration on a FlagSet names, as one of flag', { skip }, async () => {
  for (const name of Object.keys(FLAG_SETS)) {
    assert.deepEqual(await boundIn(`flagsets/${name}/main.go`), ['Bound'], name);
  }
  assert.deepEqual(await boundIn('flagsets/local/main.go'), []);
});

test('binds what a value of flag.Var that is not written as an address holds', { skip }, async () => {
  for (const name of Object.keys(VALUES)) {
    assert.deepEqual(await boundIn(`values/${name}/main.go`), ['Bound'], name);
  }
});

test('binds no other variable when flag code writes only what it names or holds', { skip }, async () => {
  const result = await record([target('Price', 'held/main.go', [int], int)], [['Price', 2]], false);
  assert.deepEqual(result.effects, []);
  assert.deepEqual(result.results[0]?.observation, { ok: true, value: 2 });
});

test('follows every exported method where a template is not run by a direct call', { skip }, async () => {
  const names = ['Anonymous', 'Asserted', 'Expressed', 'Faced', 'FacedValue', 'Named', 'Passed', 'Valued'];
  assert.deepEqual(await missed(names, 'indirect/a.go', string), []);
});

test('refuses the methods of reflect.Value behind a local interface', { skip }, async () => {
  writeFileSync(victim, 'keep');
  const names = ['Fetched', 'Found'];
  const result = await record(
    names.map((name) => target(name, 'indirect/a.go', [int], string)),
    names.map((name): [string, ...Encoded[]] => [name, 1]),
    false,
  );
  const found = result.effects.filter((effect) => effect.detail === 'reflect.MethodByName').map((effect) => effect.target);
  assert.deepEqual([...new Set(found)].sort(), names);
  assert.equal(result.executed, false);
});

test('resolves aliases in the method of a template and of reflect.Value', { skip }, async () => {
  assert.deepEqual(await missed(['Executed', 'Templated'], 'aliased/a.go', string), []);
  const result = await record([target('Found', 'aliased/a.go', [int], string)], [['Found', 1]], false);
  assert.ok(result.effects.some((effect) => effect.detail === 'reflect.MethodByName'), JSON.stringify(result.effects));
  assert.equal(result.executed, false);
});

test('takes an own type with the method of a template for no effect', { skip }, async () => {
  const result = await record([target('Shown', 'own/a.go', [string], string)], [['Shown', 'a']], false);
  assert.deepEqual(result.effects, []);
  assert.deepEqual(result.results[0]?.observation, { ok: true, value: 'a' });
});
