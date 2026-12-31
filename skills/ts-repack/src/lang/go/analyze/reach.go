package main

import (
	"go/ast"
	"go/constant"
	"go/token"
	"go/types"
	"math"
	"strings"
)

type effect struct {
	Kind   string `json:"kind"`
	Detail string `json:"detail"`
	File   string `json:"file"`
	Line   int    `json:"line"`
}

// span is the lines of one function that a target reaches.
type span struct {
	Name string `json:"name"`
	File string `json:"file"`
	From int    `json:"from"`
	To   int    `json:"to"`
}

func words(text string) map[string]bool {
	found := map[string]bool{}
	for _, word := range strings.Fields(text) {
		found[word] = true
	}
	return found
}

// Standard packages whose calls only compute, or write what an observation carries. The names
// standardKind lists apart are the exceptions inside them.
var purePackages = words(`bufio bytes cmp container/heap container/list container/ring context
	crypto crypto/hmac crypto/md5 crypto/rand crypto/sha1 crypto/sha256 crypto/sha512 crypto/subtle
	encoding encoding/ascii85 encoding/base32 encoding/base64 encoding/binary encoding/csv encoding/hex
	encoding/json encoding/pem encoding/xml errors fmt hash hash/adler32 hash/crc32 hash/crc64 hash/fnv
	html io iter log maps math math/big math/bits math/cmplx math/rand math/rand/v2 net/mail net/netip
	net/url path path/filepath reflect regexp regexp/syntax slices sort strconv strings sync sync/atomic
	text/tabwriter text/template unicode unicode/utf16 unicode/utf8 unique`)

var (
	envCalls     = words("Getenv Setenv Unsetenv LookupEnv Environ ExpandEnv Clearenv Getwd Hostname UserHomeDir UserCacheDir UserConfigDir TempDir Executable Getuid Geteuid Getgid Getegid Getgroups")
	processCalls = words("Exit Chdir StartProcess FindProcess Getpid Getppid")
	pureOsCalls  = words("IsExist IsNotExist IsPermission IsTimeout IsPathSeparator NewSyscallError Expand Getpagesize")
	// Functions of `time` that neither read the clock nor the zone files.
	pureTimeCalls = words("Date Unix UnixMilli UnixMicro Parse ParseDuration ParseInLocation FixedZone LoadLocationFromTZData Sleep")
)

// The parts of `net` and `net/http` that only compute: functions, and the types whose methods do.
var (
	computingCalls = words(`net.ParseIP net.ParseCIDR net.ParseMAC net.SplitHostPort net.JoinHostPort
		net.CIDRMask net.IPv4 net.IPv4Mask net/http.StatusText net/http.CanonicalHeaderKey
		net/http.DetectContentType net/http.ParseHTTPVersion net/http.ParseTime`)
	computingTypes = words(`net.IP net.IPNet net.IPMask net.HardwareAddr net.Flags net.AddrError
		net.ParseError net/http.Header`)
)

// computes says whether a function or method of `net` uses no socket, name service or connection.
func computes(object *types.Func) bool {
	receiver := object.Type().(*types.Signature).Recv()
	if receiver == nil {
		return object.Pkg() != nil && computingCalls[object.Pkg().Path()+"."+object.Name()]
	}
	t := types.Unalias(receiver.Type())
	if pointer, ok := t.(*types.Pointer); ok {
		t = pointer.Elem()
	}
	return computingTypes[types.Unalias(t).String()]
}

// standardKind is the effect of using a function of a standard package, or "".
func standardKind(path, name string, method bool) string {
	switch {
	case path == "os":
		switch {
		case method || pureOsCalls[name]:
			return ""
		case envCalls[name]:
			return "env"
		case processCalls[name]:
			return "process"
		}
		return "fs"
	case path == "os/exec" || path == "os/signal" || path == "syscall":
		return "process"
	case path == "os/user" || path == "flag":
		return "env"
	case path == "io/ioutil" || path == "io/fs":
		return "fs"
	case path == "path/filepath" && words("Abs EvalSymlinks Glob Walk WalkDir")[name]:
		return "fs"
	case path == "text/template" && words("ParseFiles ParseGlob ParseFS")[name]:
		return "fs"
	case path == "time":
		switch {
		case method || pureTimeCalls[name]:
			return ""
		case name == "LoadLocation":
			return "fs"
		}
		return "external"
	case path == "context" && !method && words("WithDeadline WithDeadlineCause WithTimeout WithTimeoutCause")[name]:
		return "external"
	case path == "math/rand" && !method && name == "Seed":
		return "module-state"
	case path == "crypto" && name == "RegisterHash":
		return "module-state"
	case path == "reflect" && words("Call CallSlice Method MethodByName")[name]:
		return "external"
	case path == "log" && strings.HasPrefix(name, "Fatal"):
		return "process"
	case path == "log" && strings.HasPrefix(name, "Set"):
		return "module-state"
	case path == "fmt" && strings.HasPrefix(name, "Scan") && !method:
		return "external"
	case purePackages[path]:
		return ""
	case path == "net" || strings.HasPrefix(path, "net/"):
		return "net"
	}
	return "external"
}

// standardDetail is what an effect of a standard function says about it.
func standardDetail(path, name, kind string) string {
	if kind == "external" && (path == "time" || path == "context") {
		return "clock"
	}
	return path + "." + name
}

// step is a declaration or a package value to walk, either as code a target runs or as code the
// package runs on its own before any call.
type step struct {
	node         ast.Node
	initializing bool
	probing      bool
}

type walker struct {
	p     *program
	out   *function
	seen  map[step]bool
	queue []step
	noted map[effect]bool
	known map[interface{}]bool
	// derived are the computed values that were noted.
	derived map[interface{}]bool
	// reached are the declarations and literals of the source files that the target may run.
	reached []ast.Node
	// dispatched marks a method that is reached only because some value may have its type.
	dispatched map[ast.Node]bool
	// mentioned are the types that each walked piece of code names or makes values of; walking is the
	// piece being walked.
	mentioned map[ast.Node]map[types.Type]bool
	walking   ast.Node
	// initializing is set while walking code of package initialization, whose assignments are its purpose.
	initializing bool
	// probing is set while walking code that runs only if a standard package calls it by one of the
	// names read from its sources: it is judged for effects and asks for nothing.
	probing bool
	// appearing are the local types of the walked code, in the order they were met.
	appearing []types.Type
	appeared  map[types.Type]bool
	sinks     []sink
	sunk      map[sink]bool
	// writes, when set, collects the package variables that the walked code may change.
	writes map[types.Object]bool
	// reads are the package variables of the program that a call may name.
	reads map[*types.Var]bool
}

func (p *program) walker(out *function) *walker {
	return &walker{
		p: p, out: out, seen: map[step]bool{}, noted: map[effect]bool{}, known: map[interface{}]bool{}, derived: map[interface{}]bool{},
		dispatched: map[ast.Node]bool{}, mentioned: map[ast.Node]map[types.Type]bool{},
		appeared: map[types.Type]bool{}, sunk: map[sink]bool{}, reads: map[*types.Var]bool{},
	}
}

// walk drains the queue. What a sink can hold grows with it, so both go on until neither finds more.
func (w *walker) walk() {
	for len(w.queue) > 0 {
		w.drain()
		w.resolve()
	}
}

// follow fills the constants, effects and reach of one function.
func (p *program) follow(start *ast.FuncDecl, out *function) {
	w := p.walker(out)
	out.Constants = []interface{}{}
	out.Computed = []interface{}{}
	out.Effects = []effect{}
	out.Reach = []span{}
	w.enqueue(start)
	// The recorder itself calls Error on an error that the target returns.
	if object, ok := p.info.Defs[start.Name].(*types.Func); ok {
		results := object.Type().(*types.Signature).Results()
		for i := 0; i < results.Len(); i++ {
			w.hidden(results.At(i).Type(), hiddenMethods, "", map[types.Type]bool{})
		}
	}
	// What the packages of the test binary run on their own before any call.
	w.initializing = true
	for _, node := range p.startup {
		w.enqueue(node)
	}
	w.walk()
	out.Changes = p.changes(w.reads, start)
	made := w.made()
	for _, node := range w.reached {
		if decl, ok := node.(*ast.FuncDecl); ok && w.dispatched[node] && !made[w.receiver(decl)] {
			continue
		}
		name := "a function literal"
		if decl, ok := node.(*ast.FuncDecl); ok {
			name = decl.Name.Name
		}
		out.Reach = append(out.Reach, span{
			Name: name,
			File: p.relative(node.Pos()),
			From: p.fset.Position(node.Pos()).Line,
			To:   p.fset.Position(node.End()).Line,
		})
	}
}

func (w *walker) drain() {
	for len(w.queue) > 0 {
		next := w.queue[0]
		w.queue = w.queue[1:]
		w.initializing, w.probing, w.walking = next.initializing, next.probing, next.node
		ast.Inspect(next.node, func(node ast.Node) bool {
			if node != nil {
				w.visit(node)
			}
			return true
		})
	}
}

func (w *walker) enqueue(node ast.Node) {
	next := step{node, w.initializing, w.probing}
	// What was walked as code that runs needs no second look for its effects.
	if w.seen[next] || w.seen[step{node, w.initializing, false}] {
		return
	}
	w.seen[next] = true
	w.queue = append(w.queue, next)
	if w.initializing || w.probing || !w.p.isSource(node.Pos()) {
		return
	}
	if decl, ok := node.(*ast.FuncDecl); ok {
		w.reached = append(w.reached, decl)
		return
	}
	// The literals of a package value are code the target runs when it calls them.
	ast.Inspect(node, func(inner ast.Node) bool {
		literal, ok := inner.(*ast.FuncLit)
		if ok {
			w.reached = append(w.reached, literal)
		}
		return !ok
	})
}

func (w *walker) report(node ast.Node, kind, detail string) {
	if w.initializing && kind == "module-state" {
		return
	}
	found := effect{Kind: kind, Detail: detail, File: w.p.relative(node.Pos()), Line: w.p.fset.Position(node.Pos()).Line}
	if !w.noted[found] {
		w.noted[found] = true
		w.out.Effects = append(w.out.Effects, found)
	}
}

func (w *walker) constantOf(node ast.Node, value constant.Value) {
	if w.initializing || w.probing || !w.p.isSource(node.Pos()) {
		return
	}
	var found interface{}
	switch value.Kind() {
	case constant.String:
		if text := constant.StringVal(value); text != "" {
			found = text
		}
	case constant.Int:
		if n, exact := constant.Int64Val(value); exact && n >= -(1<<53-1) && n <= 1<<53-1 {
			found = n
		}
	case constant.Float:
		if x, _ := constant.Float64Val(value); !math.IsInf(x, 0) {
			found = x
		}
	}
	if found != nil && !w.known[found] {
		w.known[found] = true
		w.out.Constants = append(w.out.Constants, found)
	}
}

// mention notes the types that a value of t is made of.
func (w *walker) mention(t types.Type) {
	// Only what the target's own code makes counts towards what it has to run.
	if t == nil || w.initializing || w.probing || w.mentioned[w.walking][t] {
		return
	}
	if w.mentioned[w.walking] == nil {
		w.mentioned[w.walking] = map[types.Type]bool{}
	}
	w.mentioned[w.walking][t] = true
	switch u := t.(type) {
	case *types.Named:
		w.mention(u.Origin())
		w.mention(u.Underlying())
	case *types.Alias:
		w.mention(types.Unalias(u))
	case *types.Pointer:
		w.mention(u.Elem())
	case *types.Slice:
		w.mention(u.Elem())
	case *types.Array:
		w.mention(u.Elem())
	case *types.Chan:
		w.mention(u.Elem())
	case *types.Map:
		w.mention(u.Key())
		w.mention(u.Elem())
	case *types.Struct:
		for i := 0; i < u.NumFields(); i++ {
			w.mention(u.Field(i).Type())
		}
	case *types.Tuple:
		for i := 0; i < u.Len(); i++ {
			w.mention(u.At(i).Type())
		}
	}
}

// receiver is the type that declares a method; of a generic one, the type and not the instance that
// the method writes for it.
func (w *walker) receiver(decl *ast.FuncDecl) types.Type {
	object, ok := w.p.info.Defs[decl.Name].(*types.Func)
	if !ok {
		return nil
	}
	receiver := types.Unalias(object.Type().(*types.Signature).Recv().Type())
	if pointer, ok := receiver.(*types.Pointer); ok {
		receiver = types.Unalias(pointer.Elem())
	}
	if named, ok := receiver.(*types.Named); ok {
		return named.Origin()
	}
	return receiver
}

// made are the types of the code that the target asks for. A method reached only through an interface
// adds its own once its receiver is among them.
func (w *walker) made() map[types.Type]bool {
	made := map[types.Type]bool{}
	var waiting []*ast.FuncDecl
	add := func(node ast.Node) {
		for t := range w.mentioned[node] {
			made[t] = true
		}
	}
	for node := range w.mentioned {
		if decl, ok := node.(*ast.FuncDecl); ok && w.dispatched[node] {
			waiting = append(waiting, decl)
			continue
		}
		add(node)
	}
	for grown := true; grown; {
		grown = false
		for i, decl := range waiting {
			if decl != nil && made[w.receiver(decl)] {
				add(decl)
				waiting[i], grown = nil, true
			}
		}
	}
	return made
}

func (w *walker) visit(node ast.Node) {
	info := w.p.info
	if w.writes != nil {
		w.p.stray = w.p.stray || w.p.strays(node)
		w.p.note(node)
	}
	if expr, ok := node.(ast.Expr); ok {
		w.computed(expr)
		w.appear(info.TypeOf(expr))
		w.mention(info.TypeOf(expr))
		w.flows(expr)
	}
	switch node := node.(type) {
	case *ast.BasicLit:
		if _, tag := w.p.parents[node].(*ast.Field); !tag {
			if value, ok := info.Types[node]; ok && value.Value != nil {
				if unary, ok := w.p.parents[node].(*ast.UnaryExpr); ok && unary.Op == token.SUB {
					w.constantOf(node, constant.UnaryOp(token.SUB, value.Value, 0))
				} else {
					w.constantOf(node, value.Value)
				}
			}
		}
	case *ast.RangeStmt:
		w.ranged(node)
	case *ast.TypeAssertExpr:
		if node.Type != nil {
			w.received(info.TypeOf(node.Type))
		}
	case *ast.CaseClause:
		for _, value := range node.List {
			if info.Types[value].IsType() {
				w.received(info.TypeOf(value))
			}
		}
	case *ast.Ident:
		w.instantiated(node)
		switch object := info.Uses[node].(type) {
		case *types.Const:
			if object.Pkg() != nil && w.p.local[object.Pkg().Path()] != "" {
				w.constantOf(node, object.Val())
				w.mention(object.Type())
			}
		case *types.Func:
			w.function(node, object.Origin())
		case *types.Var:
			if object.Pkg() != nil && !object.IsField() && object.Parent() == object.Pkg().Scope() {
				w.variable(node, object)
			}
		case *types.TypeName:
			w.typeName(node, object)
		}
	case *ast.CompositeLit:
		w.mention(info.TypeOf(node))
	case *ast.ValueSpec:
		if node.Type != nil {
			w.mention(info.TypeOf(node.Type))
		}
	case *ast.FuncType:
		if node.Results != nil {
			for _, field := range node.Results.List {
				w.mention(info.TypeOf(field.Type))
			}
		}
	case *ast.CallExpr:
		w.call(node)
	}
}

// typeName reports a type whose methods reach outside, since a value of it can be written down
// without a call and then be used through an interface.
func (w *walker) typeName(node *ast.Ident, object *types.TypeName) {
	if object.Pkg() == nil || !w.p.listed[object.Pkg().Path()].Standard {
		return
	}
	path, name := object.Pkg().Path(), object.Name()
	outside := path == "os/exec" || (path == "os" && name == "Process") ||
		((path == "net" || strings.HasPrefix(path, "net/")) && !purePackages[path])
	if outside && !types.IsInterface(object.Type()) && !computingTypes[path+"."+name] {
		w.report(node, standardKind(path, name, false), path+"."+name)
	}
}

func (w *walker) call(node *ast.CallExpr) {
	info := w.p.info
	if info.Types[node.Fun].IsType() {
		w.mention(info.TypeOf(node.Fun))
		return
	}
	callee := ast.Unparen(node.Fun)
	switch indexed := callee.(type) {
	case *ast.IndexExpr:
		callee = indexed.X
	case *ast.IndexListExpr:
		callee = indexed.X
	}
	var id *ast.Ident
	switch named := callee.(type) {
	case *ast.Ident:
		id = named
	case *ast.SelectorExpr:
		id = named.Sel
	default:
		return
	}
	switch object := info.Uses[id].(type) {
	case *types.Builtin:
		switch object.Name() {
		case "new", "make":
			w.mention(info.TypeOf(node))
		case "panic":
			w.hidden(info.TypeOf(node.Args[0]), hiddenMethods, "", map[types.Type]bool{})
		}
	case *types.Func:
		// A template calls whatever exported method its text names, behind a local interface too.
		every := w.p.executes(object)
		if object.Pkg() == nil || !every && !w.p.listed[object.Pkg().Path()].Standard {
			return
		}
		reader := object.Pkg().Path()
		if every {
			reader = templates
		}
		signature, ok := info.TypeOf(node.Fun).(*types.Signature)
		if !ok {
			return
		}
		params := signature.Params()
		for i, argument := range node.Args {
			var param types.Type
			switch {
			case signature.Variadic() && i >= params.Len()-1:
				if slice, ok := params.At(params.Len() - 1).Type().(*types.Slice); ok {
					param = slice.Elem()
				}
			case i < params.Len():
				param = params.At(i).Type()
			}
			names := append(methodsOf(param), hiddenMethods...)
			if every {
				names = w.p.exported
			}
			w.hidden(info.TypeOf(argument), names, reader, map[types.Type]bool{})
		}
	}
}

const templates = "text/template"

// executes says whether a method runs a template: it has the name and the signature of one that does,
// so a template can be what an interface with it holds.
func (p *program) executes(method *types.Func) bool {
	signature := method.Type().(*types.Signature)
	if _, imported := p.listed[templates]; !imported || signature.Recv() == nil {
		return false
	}
	var names []string
	switch method.Name() {
	case "Execute":
		names = []string{"io.Writer"}
	case "ExecuteTemplate":
		names = []string{"io.Writer", "string"}
	default:
		return false
	}
	params, results := signature.Params(), signature.Results()
	if params.Len() != len(names)+1 || results.Len() != 1 || !types.Identical(results.At(0).Type(), errorType) {
		return false
	}
	for i, name := range names {
		if written(params.At(i).Type()) != name {
			return false
		}
	}
	data, ok := params.At(len(names)).Type().Underlying().(*types.Interface)
	return ok && data.Empty()
}

// The methods of reflect.Value that reach what the source does not name, by what they take and give.
var reflected = map[string]string{
	"Call": "[]reflect.Value []reflect.Value", "CallSlice": "[]reflect.Value []reflect.Value",
	"Method": "int reflect.Value", "MethodByName": "string reflect.Value",
}

// reflects says whether a method of an interface can be one of those.
func (p *program) reflects(method *types.Func) bool {
	signature := method.Type().(*types.Signature)
	list := func(values *types.Tuple) string {
		parts := make([]string, values.Len())
		for i := range parts {
			parts[i] = written(values.At(i).Type())
		}
		return strings.Join(parts, ",")
	}
	return reflected[method.Name()] == list(signature.Params())+" "+list(signature.Results())
}

// written is the name of a type as the signatures above write it, with the aliases resolved.
func written(t types.Type) string {
	t = types.Unalias(t)
	if slice, ok := t.(*types.Slice); ok {
		return "[]" + written(slice.Elem())
	}
	return t.String()
}

func methodsOf(t types.Type) []string {
	var names []string
	if t != nil {
		if face, ok := t.Underlying().(*types.Interface); ok {
			for i := 0; i < face.NumMethods(); i++ {
				names = append(names, face.Method(i).Name())
			}
		}
	}
	return names
}

// hidden follows what code outside the sources may call on every type that a value of type t can
// carry: the methods of these names, and for effects alone those that the standard package `reader`
// may call.
func (w *walker) hidden(t types.Type, names []string, reader string, seen map[types.Type]bool) {
	if t == nil || seen[t] {
		return
	}
	seen[t] = true
	if several, ok := t.(*types.Tuple); ok {
		for i := 0; i < several.Len(); i++ {
			w.hidden(several.At(i).Type(), names, reader, seen)
		}
		return
	}
	if types.IsInterface(t) {
		w.sink(t, names, reader)
		return
	}
	named, _ := types.Unalias(t).(*types.Named)
	if named != nil && named.Obj().Pkg() != nil {
		if w.p.listed[named.Obj().Pkg().Path()].Standard {
			return
		}
		for _, name := range names {
			w.named(t, named.Obj().Pkg(), name)
		}
		if reader != "" {
			probing := w.probing
			w.probing = true
			for _, name := range w.p.standardNames(reader) {
				w.named(t, named.Obj().Pkg(), name)
			}
			w.probing = probing
		}
	}
	switch u := t.Underlying().(type) {
	case *types.Pointer:
		w.hidden(u.Elem(), names, reader, seen)
	case *types.Slice:
		w.hidden(u.Elem(), names, reader, seen)
	case *types.Array:
		w.hidden(u.Elem(), names, reader, seen)
	case *types.Chan:
		w.hidden(u.Elem(), names, reader, seen)
	case *types.Map:
		w.hidden(u.Key(), names, reader, seen)
		w.hidden(u.Elem(), names, reader, seen)
	case *types.Struct:
		for i := 0; i < u.NumFields(); i++ {
			w.hidden(u.Field(i).Type(), names, reader, seen)
		}
	}
}

// named follows the method of this name that a value of the local type t has.
func (w *walker) named(t types.Type, pkg *types.Package, name string) {
	object, _, _ := types.LookupFieldOrMethod(t, true, pkg, name)
	if method, ok := object.(*types.Func); ok {
		// One promoted from an embedded interface is met at the field that holds it.
		if !types.IsInterface(method.Type().(*types.Signature).Recv().Type()) {
			w.method(method.Origin())
		}
	}
}

// dispatch follows every method outside the standard library that a call of `name` through an
// interface could run.
func (w *walker) dispatch(name string, signature *types.Signature, pkg *types.Package) {
	for _, method := range w.p.methods[name] {
		if !token.IsExported(name) && pkg != nil && method.Pkg().Path() != pkg.Path() {
			continue
		}
		if signature != nil {
			own := method.Type().(*types.Signature)
			if own.Params().Len() != signature.Params().Len() || own.Results().Len() != signature.Results().Len() {
				continue
			}
		}
		w.method(method)
	}
}

func (w *walker) method(method *types.Func) {
	decl, ok := w.p.funcs[method]
	if !ok {
		return
	}
	if decl.Body == nil {
		w.report(decl, "external", method.FullName()+" has no Go body")
		return
	}
	if !w.initializing && !w.probing && !w.seen[step{decl, false, false}] {
		w.dispatched[decl] = true
	}
	w.enqueue(decl)
}

func (w *walker) function(node *ast.Ident, object *types.Func) {
	signature := object.Type().(*types.Signature)
	method := signature.Recv() != nil
	standard := object.Pkg() != nil && w.p.listed[object.Pkg().Path()].Standard
	if standard {
		path := object.Pkg().Path()
		registers := w.initializing && w.p.registrations[node]
		if kind := standardKind(path, object.Name(), method); kind != "" && !registers && !computes(object) {
			w.report(node, kind, standardDetail(path, object.Name(), kind))
		}
	}
	// Where a template is run as a value, its data is told by no call: it may be anything that appears.
	if !w.isCallee(node) && w.p.executes(object) {
		w.hidden(types.Universe.Lookup("any").Type(), w.p.exported, templates, map[types.Type]bool{})
	}
	if method && !standard && w.p.reflects(object) {
		w.report(node, "external", "reflect."+object.Name())
	}
	if method && types.IsInterface(signature.Recv().Type()) {
		w.dispatch(object.Name(), signature, object.Pkg())
		return
	}
	if standard {
		if !w.isCallee(node) {
			// What is passed to it later may already be an interface value.
			if instance, ok := w.p.info.TypeOf(node).(*types.Signature); ok {
				signature = instance
			}
			for i := 0; i < signature.Params().Len(); i++ {
				param := signature.Params().At(i).Type()
				w.hidden(param, append(methodsOf(param), hiddenMethods...), object.Pkg().Path(), map[types.Type]bool{})
			}
		}
		return
	}
	if object.Pkg() == nil {
		return
	}
	name := object.Pkg().Path() + "." + object.Name()
	decl, ok := w.p.funcs[object]
	switch {
	case !ok || decl.Body == nil:
		w.report(node, "external", name+" has no Go body")
	case !w.initializing && !w.p.isSource(decl.Pos()) && w.p.isSource(node.Pos()):
		w.report(node, "external", name+" is not declared in the source files")
	default:
		if !w.initializing && !w.probing {
			delete(w.dispatched, decl)
		}
		w.enqueue(decl)
	}
}

// instantiated counts the type arguments of a generic function or type of the sources as made: its
// code may hand a value of them to an interface.
func (w *walker) instantiated(id *ast.Ident) {
	instance, ok := w.p.info.Instances[id]
	if object := w.p.info.Uses[id]; !ok || object == nil || object.Pkg() == nil || w.p.listed[object.Pkg().Path()].Standard {
		return
	}
	for i := 0; i < instance.TypeArgs.Len(); i++ {
		w.appear(instance.TypeArgs.At(i))
		w.mention(instance.TypeArgs.At(i))
	}
}

func (w *walker) isCallee(id *ast.Ident) bool {
	var node ast.Expr = id
	for {
		switch parent := w.p.parents[node].(type) {
		case *ast.SelectorExpr:
			node = parent
		case *ast.ParenExpr:
			node = parent
		case *ast.IndexExpr:
			node = parent
		case *ast.IndexListExpr:
			node = parent
		case *ast.CallExpr:
			return parent.Fun == node
		default:
			return false
		}
	}
}

// holdsReferences says whether a copy of a value still shares something with the original.
func holdsReferences(t types.Type, seen map[types.Type]bool) bool {
	if seen[t] {
		return false
	}
	seen[t] = true
	switch u := t.Underlying().(type) {
	case *types.Basic:
		return u.Kind() == types.UnsafePointer
	case *types.Array:
		return holdsReferences(u.Elem(), seen)
	case *types.Struct:
		for i := 0; i < u.NumFields(); i++ {
			if holdsReferences(u.Field(i).Type(), seen) {
				return true
			}
		}
		return false
	}
	return true
}

func shares(t types.Type) bool { return holdsReferences(t, map[types.Type]bool{}) }

// Types of package variables whose methods only read them.
var readOnlyTypes = words("regexp.Regexp strings.Replacer time.Location")

// Standard functions that only read their arguments and hand none of their parts on, when the
// elements hold no reference.
var readingCalls = words(`slices.Contains slices.Index slices.BinarySearch slices.Equal slices.Max
	slices.Min strings.Join sort.SearchInts sort.SearchStrings sort.SearchFloat64s bytes.Contains
	bytes.Equal bytes.Index bytes.HasPrefix bytes.HasSuffix bytes.Compare`)

func (w *walker) variable(node *ast.Ident, object *types.Var) {
	path := object.Pkg().Path()
	name := path + "." + object.Name()
	what, called := w.p.use(node, object)
	if w.p.listed[path].Standard {
		switch {
		case name == "os.Args":
			w.report(node, "env", name)
		case name == "os.Stdin":
			w.report(node, "external", name)
		case name == "time.Local":
			w.report(node, "env", name)
		case what == "is changed" || what == "has its address taken":
			w.report(node, "module-state", name+" "+what)
		case path != "time" && name != "os.Stdout" && name != "os.Stderr" && !types.Identical(object.Type(), errorType):
			if kind := standardKind(path, object.Name(), false); kind != "" {
				w.report(node, kind, name)
			}
		}
		return
	}
	if !w.initializing && !w.probing {
		w.reads[object] = true
	}
	if w.writes != nil && what != "" {
		w.writes[object] = true
	}
	if w.p.flagged[object] && !w.initializing {
		w.report(node, "env", object.Name()+" is set by flag.Parse from the command line; take it as a parameter")
		return
	}
	if value, ok := w.p.values[object]; ok {
		w.enqueue(value)
	}
	if what != "" {
		w.report(node, "module-state", object.Name()+" "+what)
	}
	// What a call of a variable runs is known only when nothing but its declaration sets it.
	if called {
		if value, ok := w.p.values[object]; !ok || w.p.tainted[object] || !w.p.static(value) {
			w.report(node, "external", "call of "+object.Name()+", whose function is set at run time")
		}
	}
}

// static says whether an initializer only writes values down, so that it runs nothing and the
// functions in it are the ones its text names.
func (p *program) static(value ast.Expr) bool {
	if p.info.Types[value].Value != nil || p.info.Types[value].IsNil() {
		return true
	}
	switch value := value.(type) {
	case *ast.FuncLit:
		return true
	case *ast.Ident:
		function, ok := p.info.Uses[value].(*types.Func)
		return ok && function.Type().(*types.Signature).Recv() == nil
	case *ast.SelectorExpr:
		return p.static(value.Sel)
	case *ast.ParenExpr:
		return p.static(value.X)
	case *ast.UnaryExpr:
		_, composite := value.X.(*ast.CompositeLit)
		return value.Op == token.AND && composite && p.static(value.X)
	case *ast.KeyValueExpr:
		// A key that names a field of a struct is no expression to run.
		field, named := value.Key.(*ast.Ident)
		if named {
			variable, ok := p.info.Uses[field].(*types.Var)
			named = ok && variable.IsField()
		}
		return (named || p.static(value.Key)) && p.static(value.Value)
	case *ast.CompositeLit:
		for _, element := range value.Elts {
			if !p.static(element) {
				return false
			}
		}
		return true
	}
	return false
}

// use says how one use of a package variable may change it or let it leave for where it could be
// changed ("" for a plain read), and whether the use is a call of the value.
func (p *program) use(node *ast.Ident, object *types.Var) (string, bool) {
	info := p.info
	var expression ast.Expr = node
	if selector, ok := p.parents[node].(*ast.SelectorExpr); ok && selector.Sel == node {
		expression = selector
	}
	// The outermost part of the variable that this use names.
	for {
		switch parent := p.parents[expression].(type) {
		case *ast.ParenExpr, *ast.StarExpr:
			expression = parent.(ast.Expr)
			continue
		case *ast.IndexExpr:
			if parent.X == expression {
				expression = parent
				continue
			}
		case *ast.SliceExpr:
			if parent.X == expression {
				expression = parent
				continue
			}
		case *ast.SelectorExpr:
			if method, ok := info.Uses[parent.Sel].(*types.Func); ok {
				receiver := info.TypeOf(expression)
				if pointer, ok := receiver.Underlying().(*types.Pointer); ok {
					receiver = pointer.Elem()
				}
				_, pointerMethod := method.Type().(*types.Signature).Recv().Type().(*types.Pointer)
				reads := readOnlyTypes[types.Unalias(receiver).String()] && method.Name() != "Longest"
				if !reads && !types.Identical(receiver, errorType) && (pointerMethod || shares(receiver)) {
					return "is used through the method " + method.Name(), false
				}
				return "", false
			}
			expression = parent
			continue
		}
		break
	}
	current := info.TypeOf(expression)
	// `v, ok := m[k]` reads one element.
	if tuple, ok := current.(*types.Tuple); ok && tuple.Len() == 2 {
		current = tuple.At(0).Type()
	}
	switch parent := p.parents[expression].(type) {
	case *ast.AssignStmt:
		for _, target := range parent.Lhs {
			if target == expression {
				return "is changed", false
			}
		}
		// A pointer read out of a table into a name that only reads through it.
		for i, value := range parent.Rhs {
			if value == expression && parent.Tok == token.DEFINE && readOnlyPointer(current) && p.readsOnly(parent.Lhs[i]) {
				return "", false
			}
		}
	case *ast.IncDecStmt:
		return "is changed", false
	case *ast.UnaryExpr:
		if parent.Op == token.AND {
			return "has its address taken", false
		}
	case *ast.RangeStmt:
		if parent.Key == expression || parent.Value == expression {
			return "is changed", false
		}
		if current != nil && shares(current) && elementsShare(current) && !p.rangeReads(parent, current) {
			return "hands out its elements", false
		}
		return "", false
	case *ast.BinaryExpr:
		return "", false
	case *ast.CallExpr:
		if parent.Fun == expression {
			return "", true
		}
		var callee *ast.Ident
		switch fun := parent.Fun.(type) {
		case *ast.Ident:
			callee = fun
		case *ast.SelectorExpr:
			callee = fun.Sel
		}
		switch function := info.Uses[callee].(type) {
		case *types.Builtin:
			switch function.Name() {
			case "len", "cap":
				return "", false
			case "delete", "clear":
				if parent.Args[0] == expression {
					return "is changed", false
				}
			case "copy":
				if parent.Args[0] != expression && !elementsShare(current) {
					return "", false
				}
			case "append":
				if parent.Args[0] != expression && parent.Ellipsis.IsValid() && !elementsShare(current) {
					return "", false
				}
			}
		case *types.Func:
			if function.Pkg() != nil && readingCalls[function.Pkg().Path()+"."+function.Name()] && !elementsShare(current) {
				return "", false
			}
			if function.Pkg() != nil && function.Pkg().Path() == "maps" && yieldsCopies(function.Name(), current) {
				return "", false
			}
		}
		// A conversion between a string and its bytes or runes copies.
		if info.Types[parent.Fun].IsType() && !shares(info.TypeOf(parent)) {
			return "", false
		}
	}
	// A sentinel error is returned and compared but has nothing to change.
	if current != nil && shares(current) && !types.Identical(current, errorType) {
		return "leaves through an argument, an alias or a return", false
	}
	return "", false
}

// yieldsCopies says whether the iterator of `maps` over such a map only yields what shares nothing.
func yieldsCopies(name string, t types.Type) bool {
	table, ok := t.Underlying().(*types.Map)
	if !ok {
		return false
	}
	switch name {
	case "Keys":
		return !shares(table.Key())
	case "Values":
		return !shares(table.Elem())
	case "All":
		return !shares(table.Key()) && !shares(table.Elem())
	}
	return false
}

// readOnlyPointer says whether t points to a standard value that no method of its changes, but Longest.
func readOnlyPointer(t types.Type) bool {
	if t == nil {
		return false
	}
	pointer, ok := t.Underlying().(*types.Pointer)
	return ok && readOnlyTypes[types.Unalias(pointer.Elem()).String()]
}

// readsOnly says whether the name that a `:=` declares is only compared or used to call methods that read.
func (p *program) readsOnly(declared ast.Expr) bool {
	id, ok := declared.(*ast.Ident)
	if ok && id.Name == "_" {
		return true
	}
	if !ok || p.info.Defs[id] == nil {
		return false
	}
	for _, use := range p.usesOf(p.info.Defs[id]) {
		switch parent := p.parents[use].(type) {
		case *ast.BinaryExpr:
		case *ast.SelectorExpr:
			method, called := p.info.Uses[parent.Sel].(*types.Func)
			if !called || parent.X != use || method.Name() == "Longest" {
				return false
			}
		default:
			return false
		}
	}
	return true
}

// usesOf are the places that name an object.
func (p *program) usesOf(object types.Object) []*ast.Ident {
	if p.uses == nil {
		p.uses = map[types.Object][]*ast.Ident{}
		for use, used := range p.info.Uses {
			p.uses[used] = append(p.uses[used], use)
		}
	}
	return p.uses[object]
}

// rangeReads says whether what a `range` over a table gives that still shares with it is only read.
func (p *program) rangeReads(loop *ast.RangeStmt, t types.Type) bool {
	var key, element types.Type
	switch u := t.Underlying().(type) {
	case *types.Slice:
		element = u.Elem()
	case *types.Array:
		element = u.Elem()
	case *types.Map:
		key, element = u.Key(), u.Elem()
	default:
		return false
	}
	reads := func(t types.Type, into ast.Expr) bool {
		if t == nil || into == nil || !shares(t) {
			return true
		}
		return readOnlyPointer(t) && loop.Tok == token.DEFINE && p.readsOnly(into)
	}
	return reads(key, loop.Key) && reads(element, loop.Value)
}

func elementsShare(t types.Type) bool {
	switch u := t.Underlying().(type) {
	case *types.Slice:
		return shares(u.Elem())
	case *types.Array:
		return shares(u.Elem())
	case *types.Map:
		return shares(u.Key()) || shares(u.Elem())
	case *types.Basic:
		return false
	}
	return true
}
