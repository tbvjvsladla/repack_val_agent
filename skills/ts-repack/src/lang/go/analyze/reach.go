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

// Standard packages whose calls only compute, or write what an observation carries.
var purePackages = words(`bufio bytes cmp container/heap container/list container/ring context
	crypto crypto/hmac crypto/md5 crypto/rand crypto/sha1 crypto/sha256 crypto/sha512 crypto/subtle
	encoding encoding/ascii85 encoding/base32 encoding/base64 encoding/binary encoding/csv encoding/hex
	encoding/json encoding/pem encoding/xml errors fmt hash hash/adler32 hash/crc32 hash/crc64 hash/fnv
	html io iter log maps math math/big math/bits math/cmplx math/rand math/rand/v2 net/mail net/netip
	net/url path path/filepath reflect regexp regexp/syntax slices sort strconv strings sync sync/atomic
	text/tabwriter text/template time unicode unicode/utf16 unicode/utf8 unique`)

var (
	envCalls     = words("Getenv Setenv Unsetenv LookupEnv Environ ExpandEnv Clearenv Getwd Hostname UserHomeDir UserCacheDir UserConfigDir TempDir Executable Getuid Geteuid Getgid Getegid Getgroups")
	processCalls = words("Exit Chdir StartProcess FindProcess Getpid Getppid")
	pureOsCalls  = words("IsExist IsNotExist IsPermission IsTimeout IsPathSeparator NewSyscallError Expand Getpagesize")
)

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

type walker struct {
	p       *program
	out     *function
	parents map[ast.Node]ast.Node
	seen    map[ast.Node]bool
	queue   []ast.Node
	noted   map[effect]bool
	known   map[interface{}]bool
	// initializing is set while walking an init function, whose assignments are its purpose.
	initializing bool
}

// follow fills the constants, effects and reach of one function.
func (p *program) follow(start *ast.FuncDecl, out *function) {
	w := &walker{
		p: p, out: out, parents: map[ast.Node]ast.Node{}, seen: map[ast.Node]bool{},
		noted: map[effect]bool{}, known: map[interface{}]bool{},
	}
	out.Constants = []interface{}{}
	out.Effects = []effect{}
	out.Reach = []span{}
	w.enqueue(start)
	for len(w.queue) > 0 {
		node := w.queue[0]
		w.queue = w.queue[1:]
		if decl, ok := node.(*ast.FuncDecl); ok {
			out.Reach = append(out.Reach, span{
				File: p.relative(decl.Pos()),
				From: p.fset.Position(decl.Pos()).Line,
				To:   p.fset.Position(decl.End()).Line,
			})
		}
		w.walk(node)
	}
	// What the package runs on its own before any call.
	if object, ok := p.info.Defs[start.Name]; ok && object.Pkg() != nil {
		w.initializing = true
		for _, decl := range p.inits[object.Pkg().Path()] {
			constants := len(out.Constants)
			w.walk(decl)
			out.Constants = out.Constants[:constants]
		}
	}
}

func (w *walker) enqueue(node ast.Node) {
	if !w.seen[node] {
		w.seen[node] = true
		w.queue = append(w.queue, node)
	}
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

func (w *walker) constantOf(value constant.Value) {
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

func (w *walker) walk(root ast.Node) {
	var stack []ast.Node
	ast.Inspect(root, func(node ast.Node) bool {
		if node == nil {
			stack = stack[:len(stack)-1]
			return false
		}
		if len(stack) > 0 {
			w.parents[node] = stack[len(stack)-1]
		}
		stack = append(stack, node)
		w.visit(node)
		return true
	})
}

func (w *walker) visit(node ast.Node) {
	info := w.p.info
	switch node := node.(type) {
	case *ast.BasicLit:
		if _, tag := w.parents[node].(*ast.Field); !tag {
			if value, ok := info.Types[node]; ok && value.Value != nil {
				if unary, ok := w.parents[node].(*ast.UnaryExpr); ok && unary.Op == token.SUB {
					w.constantOf(constant.UnaryOp(token.SUB, value.Value, 0))
				} else {
					w.constantOf(value.Value)
				}
			}
		}
	case *ast.Ident:
		switch object := info.Uses[node].(type) {
		case *types.Const:
			if object.Pkg() != nil && w.p.local[object.Pkg().Path()] != "" {
				w.constantOf(object.Val())
			}
		case *types.Func:
			w.function(node, object.Origin())
		case *types.Var:
			if object.Pkg() != nil && !object.IsField() && object.Parent() == object.Pkg().Scope() {
				w.variable(node, object)
			}
		}
	case *ast.CallExpr:
		w.arguments(node)
	case *ast.AssignStmt:
		if len(node.Lhs) == len(node.Rhs) {
			for i, target := range node.Lhs {
				w.convert(info.TypeOf(target), node.Rhs[i])
			}
		}
	case *ast.ValueSpec:
		for _, value := range node.Values {
			if node.Type != nil {
				w.convert(info.TypeOf(node.Type), value)
			}
		}
	case *ast.ReturnStmt:
		for parent := w.parents[node]; parent != nil; parent = w.parents[parent] {
			var signature types.Type
			if decl, ok := parent.(*ast.FuncDecl); ok {
				signature = info.Defs[decl.Name].Type()
			} else if literal, ok := parent.(*ast.FuncLit); ok {
				signature = info.TypeOf(literal)
			} else {
				continue
			}
			results := signature.(*types.Signature).Results()
			if results.Len() == len(node.Results) {
				for i, value := range node.Results {
					w.convert(results.At(i).Type(), value)
				}
			}
			break
		}
	}
}

func (w *walker) arguments(call *ast.CallExpr) {
	info := w.p.info
	if info.Types[call.Fun].IsType() {
		for _, argument := range call.Args {
			w.convert(info.TypeOf(call.Fun), argument)
		}
		return
	}
	signature, ok := info.TypeOf(call.Fun).(*types.Signature)
	if !ok {
		return
	}
	params := signature.Params()
	for i, argument := range call.Args {
		switch {
		case signature.Variadic() && i >= params.Len()-1 && !call.Ellipsis.IsValid():
			if slice, ok := params.At(params.Len() - 1).Type().(*types.Slice); ok {
				w.convert(slice.Elem(), argument)
			}
		case i < params.Len():
			w.convert(params.At(i).Type(), argument)
		}
	}
}

// Methods a package may call on a value it only knows as `interface{}`.
var hiddenMethods = []string{"String", "Error", "Format", "GoString", "MarshalJSON", "MarshalText"}

// convert follows the methods that become reachable when a value turns into an interface.
func (w *walker) convert(to types.Type, expression ast.Expr) {
	from := w.p.info.TypeOf(expression)
	if to == nil || from == nil {
		return
	}
	target, ok := to.Underlying().(*types.Interface)
	if !ok || types.IsInterface(from) {
		return
	}
	names := hiddenMethods
	if target.NumMethods() > 0 {
		names = nil
		for i := 0; i < target.NumMethods(); i++ {
			names = append(names, target.Method(i).Name())
		}
	}
	for _, name := range names {
		object, _, _ := types.LookupFieldOrMethod(from, true, nil, name)
		if object == nil {
			// An unexported method is found only from its own package.
			if named, ok := from.(*types.Named); ok && named.Obj().Pkg() != nil {
				object, _, _ = types.LookupFieldOrMethod(from, true, named.Obj().Pkg(), name)
			}
		}
		if method, ok := object.(*types.Func); ok {
			if decl, ok := w.p.funcs[method.Origin()]; ok {
				w.enqueue(decl)
			}
		}
	}
}

func (w *walker) function(node *ast.Ident, object *types.Func) {
	if object.Pkg() == nil {
		return
	}
	path := object.Pkg().Path()
	signature := object.Type().(*types.Signature)
	method := signature.Recv() != nil
	if decl, ok := w.p.funcs[object]; ok {
		w.enqueue(decl)
		return
	}
	if method && types.IsInterface(signature.Recv().Type()) && w.p.local[path] != "" {
		// Implementations are followed where a value turns into the interface.
		return
	}
	name := path + "." + object.Name()
	if !w.p.listed[path].Standard {
		w.report(node, "external", name+" is not declared in the source files")
		return
	}
	if kind := standardKind(path, object.Name(), method); kind != "" {
		w.report(node, kind, name)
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
var readOnlyTypes = words("regexp.Regexp strings.Replacer")

// variable reports a package variable that is changed or that leaves for where it could be.
func (w *walker) variable(node *ast.Ident, object *types.Var) {
	if w.p.local[object.Pkg().Path()] == "" {
		if name := object.Pkg().Path() + "." + object.Name(); name == "os.Args" {
			w.report(node, "env", name)
		} else if name == "os.Stdin" {
			w.report(node, "external", name)
		}
		return
	}
	if value, ok := w.p.values[object]; ok {
		w.enqueue(value)
	}
	info := w.p.info
	var expression ast.Expr = node
	if selector, ok := w.parents[node].(*ast.SelectorExpr); ok && selector.Sel == node {
		expression = selector
	}
	state := func(what string) { w.report(node, "module-state", object.Name()+" "+what) }
	// The outermost part of the variable that this use names.
	for {
		switch parent := w.parents[expression].(type) {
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
				if !readOnlyTypes[receiver.String()] && !types.Identical(receiver, errorType) && (pointerMethod || shares(receiver)) {
					state("is used through the method " + method.Name())
				}
				return
			}
			expression = parent
			continue
		}
		break
	}
	current := info.TypeOf(expression)
	switch parent := w.parents[expression].(type) {
	case *ast.AssignStmt:
		for _, target := range parent.Lhs {
			if target == expression {
				state("is changed")
				return
			}
		}
	case *ast.IncDecStmt:
		state("is changed")
		return
	case *ast.UnaryExpr:
		if parent.Op == token.AND {
			state("has its address taken")
			return
		}
	case *ast.RangeStmt:
		if parent.Key == expression || parent.Value == expression {
			state("is changed")
		} else if current != nil && shares(current) && elementsShare(current) {
			state("hands out its elements")
		}
		return
	case *ast.BinaryExpr:
		return
	case *ast.CallExpr:
		if id, ok := parent.Fun.(*ast.Ident); ok {
			if builtin, ok := info.Uses[id].(*types.Builtin); ok {
				switch builtin.Name() {
				case "len", "cap":
					return
				case "delete", "clear":
					if parent.Args[0] == expression {
						state("is changed")
						return
					}
				case "copy":
					if parent.Args[0] != expression && !elementsShare(current) {
						return
					}
				case "append":
					if parent.Args[0] != expression && parent.Ellipsis.IsValid() && !elementsShare(current) {
						return
					}
				}
			}
		}
		// A conversion between a string and its bytes or runes copies.
		if info.Types[parent.Fun].IsType() && !shares(info.TypeOf(parent)) {
			return
		}
	}
	// A sentinel error is returned and compared but has nothing to change.
	if current != nil && shares(current) && !types.Identical(current, errorType) {
		state("leaves through an argument, an alias or a return")
	}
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
