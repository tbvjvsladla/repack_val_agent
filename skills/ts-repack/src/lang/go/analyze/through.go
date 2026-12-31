// Writes of the code that `flag` runs later through a reference (references/engine.md section 8.1).
// The object written may be held under other names than the one written there. Unless one variable
// alone holds it, every such variable whose value leads to the type of the write is bound to the
// command line.
package main

import (
	"go/ast"
	"go/token"
	"go/types"
	"slices"
	"strings"
)

// through is what one write of flag code changes: a value that a pointer leads to, or a map or slice.
// A nil type is one that cannot be told.
type through struct {
	t       types.Type
	pointee bool
}

func (p *program) writesThrough(t types.Type, pointee bool) {
	p.written = append(p.written, through{t, pointee})
}

// note records what one node of flag code writes through a reference.
func (p *program) note(node ast.Node) {
	switch node := node.(type) {
	case *ast.AssignStmt:
		for _, target := range node.Lhs {
			p.writeAt(target)
		}
	case *ast.IncDecStmt:
		p.writeAt(node.X)
	case *ast.RangeStmt:
		if node.Tok == token.ASSIGN {
			p.writeAt(node.Key)
			p.writeAt(node.Value)
		}
	case *ast.SelectorExpr:
		if method, ok := p.info.Uses[node.Sel].(*types.Func); ok && method.Type().(*types.Signature).Recv() != nil {
			p.methodWrites(node, method)
		}
	case *ast.CallExpr:
		p.callWrites(node)
	}
}

// writeAt records the write to a place, when a reference leads to it that others may hold too.
func (p *program) writeAt(place ast.Expr) {
	switch place := ast.Unparen(place).(type) {
	case *ast.StarExpr:
		p.reference(place.X, p.info.TypeOf(place), true)
	case *ast.IndexExpr:
		p.part(place.X, place)
	case *ast.SliceExpr:
		p.part(place.X, place)
	case *ast.SelectorExpr:
		if base, ok := place.X.(*ast.Ident); ok {
			if _, qualified := p.info.Uses[base].(*types.PkgName); qualified {
				return
			}
		}
		member, ok := p.info.Uses[place.Sel].(*types.Var)
		if !ok || !member.IsField() {
			p.writeAt(place.Sel)
			return
		}
		// The last pointer on the way to the field, embedded ones included, is what is written through.
		t, pointed := p.info.TypeOf(place.X), types.Type(nil)
		_, path, _ := types.LookupFieldOrMethod(t, true, member.Pkg(), member.Name())
		for _, index := range path {
			if pointer, ok := core(t).(*types.Pointer); ok {
				pointed, t = pointer.Elem(), pointer.Elem()
			}
			fields, ok := core(t).(*types.Struct)
			if !ok {
				break
			}
			t = fields.Field(index).Type()
		}
		if pointed != nil {
			p.reference(place.X, pointed, true)
			return
		}
		p.writeAt(place.X)
	}
}

// part is writeAt for an element of x.
func (p *program) part(x ast.Expr, place ast.Expr) {
	switch u := core(p.info.TypeOf(x)).(type) {
	case *types.Map, *types.Slice:
		p.reference(x, p.info.TypeOf(x), false)
	case *types.Pointer:
		p.reference(x, u.Elem(), true)
	case *types.Array:
		p.writeAt(x)
	default:
		if _, sliced := place.(*ast.SliceExpr); !sliced && !scalar(p.info.TypeOf(x)) {
			p.reference(x, nil, false)
		}
	}
}

// reference records a write through the value of x.
func (p *program) reference(x ast.Expr, t types.Type, pointee bool) {
	unsafely := false
	ast.Inspect(x, func(node ast.Node) bool {
		expr, ok := node.(ast.Expr)
		if ok && p.info.TypeOf(expr) == types.Typ[types.UnsafePointer] {
			unsafely = true
		}
		return !unsafely
	})
	switch {
	case unsafely:
		p.writesThrough(nil, false)
	case !p.sole(x, map[types.Object]bool{}):
		p.writesThrough(t, pointee)
	}
}

// handed records what code that is not walked may write through a value it is given.
func (p *program) handed(value ast.Expr) {
	if address, ok := ast.Unparen(value).(*ast.UnaryExpr); ok && address.Op == token.AND {
		p.writeAt(address.X)
		return
	}
	switch u := core(p.info.TypeOf(value)).(type) {
	case *types.Pointer:
		p.reference(value, u.Elem(), true)
	case *types.Map, *types.Slice:
		p.reference(value, p.info.TypeOf(value), false)
	case *types.Interface:
		if !types.Identical(p.info.TypeOf(value), errorType) {
			p.reference(value, nil, false)
		}
	}
}

func (p *program) methodWrites(selector *ast.SelectorExpr, method *types.Func) {
	if method.Pkg() == nil || !p.listed[method.Pkg().Path()].Standard {
		return // Its body is walked.
	}
	value := selector.X
	if method.Pkg().Path() == "reflect" && (strings.HasPrefix(method.Name(), "Set") || method.Name() == "Copy") {
		p.writesThrough(nil, false)
		return
	}
	receiver := method.Type().(*types.Signature).Recv().Type()
	pointer, byPointer := receiver.(*types.Pointer)
	switch {
	case types.IsInterface(receiver):
		if !types.Identical(p.info.TypeOf(value), errorType) {
			p.reference(value, nil, false)
		}
	case !byPointer:
		switch core(receiver).(type) {
		case *types.Map, *types.Slice:
			p.handed(value)
		}
	case !readOnlyTypes[types.Unalias(pointer.Elem()).String()] || method.Name() == "Longest":
		if _, held := core(p.info.TypeOf(value)).(*types.Pointer); held {
			p.handed(value)
		} else {
			p.writeAt(value)
		}
	}
}

func (p *program) callWrites(call *ast.CallExpr) {
	switch callee := p.called(call).(type) {
	case *types.Builtin:
		switch callee.Name() {
		case "delete", "clear", "copy":
			p.handed(call.Args[0])
		case "append":
			// One onto a part of a slice writes over what follows it.
			if _, cut := ast.Unparen(call.Args[0]).(*ast.SliceExpr); cut {
				p.handed(call.Args[0])
			}
		}
	case *types.Func:
		if callee.Pkg() == nil || !p.listed[callee.Pkg().Path()].Standard {
			return
		}
		path := callee.Pkg().Path()
		if path == "reflect" && callee.Name() == "Copy" {
			p.writesThrough(nil, false)
			return
		}
		// `reflect` writes only by the methods of its values, which are judged where they are called.
		if path == "reflect" || readingCalls[path+"."+callee.Name()] || yieldsOnly(path, callee.Name()) {
			return
		}
		for i, argument := range call.Args {
			t := p.info.TypeOf(argument)
			if t == nil || reads(callee, i) && !p.writesItself(t) || p.info.Types[argument].Value != nil || p.info.Types[argument].IsNil() {
				continue
			}
			// Of an interface with methods, a standard function calls what reads or writes it.
			if face, ok := core(t).(*types.Interface); ok && !face.Empty() {
				continue
			}
			p.handed(argument)
		}
	}
}

// yieldsOnly says whether a function of `slices` or `maps` is not one of those that change what
// they are given.
func yieldsOnly(path, name string) bool {
	switch path {
	case "slices":
		return !slices.ContainsFunc(strings.Fields("Sort Reverse Compact Delete Insert Replace"), func(prefix string) bool {
			return strings.HasPrefix(name, prefix)
		})
	case "maps":
		return name != "Copy" && name != "DeleteFunc" && name != "Insert"
	}
	return false
}

// sole says whether what x refers to is held by one variable only, so that a write through it changes
// nothing that another name reaches. seen are the variables already being judged.
func (p *program) sole(x ast.Expr, seen map[types.Object]bool) bool {
	switch x := ast.Unparen(x).(type) {
	case *ast.Ident:
		return p.soleVariable(p.info.Uses[x], seen)
	case *ast.SelectorExpr:
		if base, ok := x.X.(*ast.Ident); ok {
			if _, qualified := p.info.Uses[base].(*types.PkgName); qualified {
				return p.soleVariable(p.info.Uses[x.Sel], seen)
			}
		}
		return p.sole(x.X, seen)
	case *ast.IndexExpr:
		return p.sole(x.X, seen)
	case *ast.SliceExpr:
		return p.sole(x.X, seen)
	case *ast.StarExpr:
		return p.sole(x.X, seen)
	case *ast.UnaryExpr:
		return x.Op == token.AND && p.sole(x.X, seen)
	case *ast.CallExpr:
		// A conversion holds what it converts.
		if p.info.Types[x.Fun].IsType() {
			return p.sole(x.Args[0], seen)
		}
	}
	return p.fresh(x, seen)
}

// soleVariable is sole for a variable: all it is given is made for it, and no reference in it gets out.
// The answer to a question of its own, not one asked on the way to another, is kept.
func (p *program) soleVariable(object types.Object, seen map[types.Object]bool) bool {
	if len(seen) > 0 {
		return p.judgeSole(object, seen)
	}
	if known, ok := p.soles[object]; ok {
		return known
	}
	answer := p.judgeSole(object, seen)
	if p.soles == nil {
		p.soles = map[types.Object]bool{}
	}
	p.soles[object] = answer
	return answer
}

func (p *program) judgeSole(object types.Object, seen map[types.Object]bool) bool {
	variable, ok := object.(*types.Var)
	if !ok || variable.Pkg() == nil {
		return false
	}
	// What the standard library holds is no variable of the program.
	if p.listed[variable.Pkg().Path()].Standard || seen[variable] {
		return true
	}
	seen[variable] = true
	given := p.given()
	if method, ok := p.receivers[variable]; ok {
		if !p.soleReceiver(method, seen) {
			return false
		}
	} else if at, ok := p.parameters[variable]; ok {
		if !p.soleArgument(at, seen) {
			return false
		}
	} else if _, ok := given[variable]; !ok {
		return false
	}
	for _, source := range given[variable] {
		if source == nil || !p.fresh(source, seen) {
			return false
		}
	}
	return p.kept(variable, seen)
}

// soleArgument says whether every call gives the parameter what one variable alone holds.
func (p *program) soleArgument(at place, seen map[types.Object]bool) bool {
	uses := p.usesOf(at.function)
	for _, use := range uses {
		var node ast.Node = use
		for {
			switch p.parents[node].(type) {
			case *ast.SelectorExpr, *ast.IndexExpr, *ast.IndexListExpr, *ast.ParenExpr:
				node = p.parents[node]
				continue
			}
			break
		}
		call, ok := p.parents[node].(*ast.CallExpr)
		if !ok || call.Fun != node || at.index >= len(call.Args) || !p.sole(call.Args[at.index], seen) {
			return false
		}
	}
	return len(uses) > 0
}

// soleReceiver is soleArgument for a receiver: of the calls written, and of the values given to `flag`.
// A method that an interface may call has a receiver that no call here tells.
func (p *program) soleReceiver(method *types.Func, seen map[types.Object]bool) bool {
	if p.calledByFace(method.Name()) {
		return false
	}
	values := p.registered[method]
	for _, value := range values {
		if !p.sole(value, seen) {
			return false
		}
	}
	uses := p.usesOf(method)
	for _, use := range uses {
		selector, ok := p.parents[use].(*ast.SelectorExpr)
		if !ok {
			return false
		}
		receiver := selector.X
		if p.info.Types[receiver].IsType() {
			call, called := p.parents[selector].(*ast.CallExpr)
			if !called || call.Fun != ast.Expr(selector) || len(call.Args) == 0 {
				return false
			}
			receiver = call.Args[0]
		}
		if !p.sole(receiver, seen) {
			return false
		}
	}
	return len(values)+len(uses) > 0
}

// calledByFace says whether the program names a method of this name of an interface of its own.
func (p *program) calledByFace(name string) bool {
	if p.faced == nil {
		p.faced = map[string]bool{}
		for _, used := range p.info.Uses {
			method, ok := used.(*types.Func)
			if !ok || method.Pkg() == nil || p.listed[method.Pkg().Path()].Standard {
				continue
			}
			if receiver := method.Type().(*types.Signature).Recv(); receiver != nil && types.IsInterface(receiver.Type()) {
				p.faced[method.Name()] = true
			}
		}
	}
	return p.faced[name]
}

// fresh says whether a value holds no reference but to what is made with it.
func (p *program) fresh(value ast.Expr, seen map[types.Object]bool) bool {
	value = ast.Unparen(value)
	if t := p.info.TypeOf(value); p.info.Types[value].IsNil() || t != nil && !isTuple(t) && !shares(t) {
		return true
	}
	all := func(values []ast.Expr) bool {
		for _, one := range values {
			if pair, ok := one.(*ast.KeyValueExpr); ok {
				if _, table := core(p.info.TypeOf(value)).(*types.Map); table && !p.fresh(pair.Key, seen) {
					return false
				}
				one = pair.Value
			}
			if !p.fresh(one, seen) {
				return false
			}
		}
		return true
	}
	switch value := value.(type) {
	case *ast.CompositeLit:
		return all(value.Elts)
	case *ast.FuncLit:
		return true
	case *ast.UnaryExpr:
		_, composite := ast.Unparen(value.X).(*ast.CompositeLit)
		return value.Op == token.AND && composite && p.fresh(value.X, seen)
	case *ast.CallExpr:
		if p.info.Types[value.Fun].IsType() {
			return p.fresh(value.Args[0], seen)
		}
		switch callee := p.called(value).(type) {
		case *types.Builtin:
			switch callee.Name() {
			case "new", "make":
				return true
			case "append":
				// What it appends to is the variable that takes the result, or another to be judged.
				return p.sole(value.Args[0], seen) && all(value.Args[1:])
			}
		case *types.Func:
			return callee.Pkg() != nil && p.listed[callee.Pkg().Path()].Standard && callee.Pkg().Path() != "expvar" &&
				callee.Type().(*types.Signature).Recv() == nil && all(value.Args)
		}
	}
	return false
}

func isTuple(t types.Type) bool {
	_, ok := t.(*types.Tuple)
	return ok
}

// kept says whether no use of a variable lets a reference in it get out.
func (p *program) kept(variable types.Object, seen map[types.Object]bool) bool {
	for _, use := range p.usesOf(variable) {
		var expr ast.Expr = use
		if selector, ok := p.parents[use].(*ast.SelectorExpr); ok && selector.Sel == use {
			expr = selector
		}
		if !p.stays(expr, seen) {
			return false
		}
	}
	return true
}

// keptIn is kept for the name that a value is put in; only a local or `_` may take one.
func (p *program) keptIn(name ast.Expr, seen map[types.Object]bool) bool {
	id, ok := name.(*ast.Ident)
	if !ok {
		return false
	}
	if id.Name == "_" {
		return true
	}
	object := p.info.Defs[id]
	if object == nil {
		object = p.info.Uses[id]
	}
	if object == nil || object.Parent() == object.Pkg().Scope() {
		return false
	}
	if seen[object] {
		return true
	}
	seen[object] = true
	return p.kept(object, seen)
}

// stays says whether this use of a part of a variable gives no reference of it to anyone else. A form
// that is not listed lets it out.
func (p *program) stays(expr ast.Expr, seen map[types.Object]bool) bool {
	// What `v, ok` reads is one element.
	t := p.info.TypeOf(expr)
	if several, ok := t.(*types.Tuple); ok && several.Len() > 0 {
		t = several.At(0).Type()
	}
	plain := t != nil && !shares(t)
	switch parent := p.parents[expr].(type) {
	case *ast.ParenExpr:
		return p.stays(parent, seen)
	case *ast.StarExpr:
		return p.stays(parent, seen)
	case *ast.SliceExpr:
		return parent.X != expr || p.stays(parent, seen)
	case *ast.IndexExpr:
		if parent.X == expr {
			return p.stays(parent, seen)
		}
		return plain
	case *ast.SelectorExpr:
		method, ok := p.info.Uses[parent.Sel].(*types.Func)
		if !ok {
			return p.stays(parent, seen)
		}
		return p.methodKeeps(parent, method, seen)
	case *ast.UnaryExpr:
		if parent.Op == token.AND {
			return p.stays(parent, seen)
		}
		return true
	case *ast.BinaryExpr, *ast.ExprStmt, *ast.IncDecStmt, *ast.IfStmt, *ast.SwitchStmt, *ast.CaseClause, *ast.ForStmt:
		return true
	case *ast.AssignStmt:
		for i, target := range parent.Lhs {
			if target == expr {
				// The whole name is judged by what it is given.
				_, whole := ast.Unparen(expr).(*ast.Ident)
				return whole || len(parent.Rhs) == len(parent.Lhs) && p.fresh(parent.Rhs[i], seen) || plain
			}
		}
		if plain {
			return true
		}
		for i, value := range parent.Rhs {
			if value == expr {
				if len(parent.Lhs) < len(parent.Rhs) {
					return false
				}
				// What moves or adds within one variable, as `*l = append(*l, v)` does, stays in it.
				if root := p.rootOf(value); root != nil && root == p.rootOf(parent.Lhs[i]) {
					return true
				}
				return p.keptIn(parent.Lhs[i], seen)
			}
		}
		return false
	case *ast.ValueSpec:
		for i, value := range parent.Values {
			if value == expr {
				return plain || i < len(parent.Names) && p.keptIn(parent.Names[i], seen)
			}
		}
		return true
	case *ast.RangeStmt:
		if parent.X != expr {
			return true
		}
		for _, part := range []ast.Expr{parent.Key, parent.Value} {
			if part == nil {
				continue
			}
			if t := p.info.TypeOf(part); t != nil && shares(t) && !p.keptIn(part, seen) {
				return false
			}
		}
		return true
	case *ast.CallExpr:
		return p.argumentStays(parent, expr, plain, seen)
	}
	return plain
}

// rootOf is the variable whose value a place, or an `append` onto one, is a part of, or nil.
func (p *program) rootOf(expr ast.Expr) types.Object {
	switch expr := ast.Unparen(expr).(type) {
	case *ast.Ident:
		if object, ok := p.info.Uses[expr].(*types.Var); ok {
			return object
		}
	case *ast.SelectorExpr:
		if base, ok := expr.X.(*ast.Ident); ok {
			if _, qualified := p.info.Uses[base].(*types.PkgName); qualified {
				return p.rootOf(expr.Sel)
			}
		}
		return p.rootOf(expr.X)
	case *ast.IndexExpr:
		return p.rootOf(expr.X)
	case *ast.SliceExpr:
		return p.rootOf(expr.X)
	case *ast.StarExpr:
		return p.rootOf(expr.X)
	case *ast.CallExpr:
		if callee, ok := p.called(expr).(*types.Builtin); ok && callee.Name() == "append" {
			return p.rootOf(expr.Args[0])
		}
	}
	return nil
}

// methodKeeps is stays for the receiver of a method.
func (p *program) methodKeeps(selector *ast.SelectorExpr, method *types.Func, seen map[types.Object]bool) bool {
	signature := method.Type().(*types.Signature)
	if decl, ok := p.funcs[method.Origin()]; ok {
		name := receiverName(decl)
		if name == nil {
			return true
		}
		object := p.info.Defs[name]
		if object == nil || seen[object] {
			return true
		}
		seen[object] = true
		return p.kept(object, seen)
	}
	if method.Pkg() == nil || !p.listed[method.Pkg().Path()].Standard {
		return false
	}
	if pointer, ok := signature.Recv().Type().(*types.Pointer); ok && readOnlyTypes[types.Unalias(pointer.Elem()).String()] {
		return true
	}
	// A standard method gives away only what it returns.
	for i := range signature.Results().Len() {
		result := signature.Results().At(i).Type()
		if shares(result) && !types.Identical(result, errorType) {
			call, ok := p.parents[selector].(*ast.CallExpr)
			return ok && p.stays(call, seen)
		}
	}
	return true
}

// argumentStays is stays for the callee or an argument of a call.
func (p *program) argumentStays(call *ast.CallExpr, expr ast.Expr, plain bool, seen map[types.Object]bool) bool {
	if call.Fun == expr {
		return true
	}
	if p.info.Types[call.Fun].IsType() {
		return plain || !shares(p.info.TypeOf(call)) || p.stays(call, seen)
	}
	index := 0
	for i, argument := range call.Args {
		if argument == expr {
			index = i
		}
	}
	switch callee := p.called(call).(type) {
	case *types.Builtin:
		switch callee.Name() {
		case "len", "cap", "clear", "print", "println":
			return true
		case "delete":
			return index == 0 || plain
		case "copy":
			t := elementOf(p.info.TypeOf(call.Args[1]))
			return index == 0 || t == nil || !shares(t)
		case "append":
			if index == 0 {
				for _, added := range call.Args[1:] {
					if !call.Ellipsis.IsValid() && !p.fresh(added, seen) {
						return false
					}
				}
				return p.stays(call, seen)
			}
			if call.Ellipsis.IsValid() {
				t := elementOf(p.info.TypeOf(expr))
				return t == nil || !shares(t)
			}
		}
		return plain
	case *types.Func:
		if plain {
			return true
		}
		if callee.Pkg() == nil {
			return false
		}
		if p.listed[callee.Pkg().Path()].Standard {
			path := callee.Pkg().Path()
			// The flag package writes what it is given; that is judged at the registration.
			return path == "flag" || reads(callee, index) || readingCalls[path+"."+callee.Name()] ||
				path == "fmt" && strings.HasPrefix(callee.Name(), "Sscan") || path == "slices" && strings.HasPrefix(callee.Name(), "Sort") ||
				path == "sort" || path == "encoding/json" && callee.Name() == "Unmarshal"
		}
		decl, ok := p.funcs[callee.Origin()]
		if !ok {
			return false
		}
		i := 0
		for _, field := range decl.Type.Params.List {
			if _, variadic := field.Type.(*ast.Ellipsis); variadic {
				return false
			}
			for _, name := range field.Names {
				if i == index {
					object := p.info.Defs[name]
					if object == nil || seen[object] {
						return true
					}
					seen[object] = true
					return p.kept(object, seen)
				}
				i++
			}
			if len(field.Names) == 0 {
				return true
			}
		}
	}
	return plain
}

// opaqueTypes are standard types that lead to nothing a write of the program could be at.
var opaqueTypes = words(`regexp.Regexp strings.Replacer time.Location time.Time sync.Mutex sync.RWMutex
	sync.Once sync.WaitGroup sync/atomic.Bool sync/atomic.Int32 sync/atomic.Int64 sync/atomic.Uint32
	sync/atomic.Uint64 sync/atomic.Uintptr`)

// leading says of which of the types the value of a variable leads through a reference to what one of
// the writes changes. Each type met on the way is looked at once, however many variables have it.
func (p *program) leading(writes []through, variables []types.Type) []bool {
	type at struct {
		t                   types.Type
		behind, addressable bool
	}
	type node struct {
		leads bool
		from  []*node
	}
	nodes := map[at]*node{}
	var found []*node
	var walk func(key at) *node
	walk = func(key at) *node {
		if n, ok := nodes[key]; ok {
			return n
		}
		n := &node{}
		nodes[key] = n
		step := func(t types.Type, behind, addressable bool) {
			next := walk(at{t, behind, addressable})
			next.from = append(next.from, n)
		}
		t := key.t
		if t == nil || types.Identical(t, errorType) {
			return n
		}
		// A value behind a pointer or in a slice has an address that a pointer of its type may hold.
		hit := func(written through) bool { return written.pointee && key.addressable && sameShape(t, written.t) }
		if slices.ContainsFunc(writes, hit) {
			found = append(found, n)
			return n
		}
		if opaqueTypes[types.Unalias(t).String()] {
			return n
		}
		untold := slices.ContainsFunc(writes, func(written through) bool { return written.t == nil })
		held := func(written through) bool { return !written.pointee && sameShape(t, written.t) }
		leads := false
		switch u := t.Underlying().(type) {
		case *types.Pointer:
			step(u.Elem(), true, true)
		case *types.Slice:
			leads = untold || slices.ContainsFunc(writes, held)
			step(u.Elem(), true, true)
		case *types.Map:
			leads = untold || slices.ContainsFunc(writes, held)
			step(u.Key(), true, false)
			step(u.Elem(), true, false)
		case *types.Chan:
			step(u.Elem(), true, false)
		case *types.Array:
			step(u.Elem(), key.behind, key.addressable)
		case *types.Struct:
			for i := range u.NumFields() {
				step(u.Field(i).Type(), key.behind, key.addressable)
			}
		case *types.Basic:
			leads = u.Kind() == types.UnsafePointer || untold && key.behind
		default:
			leads = true
		}
		if leads {
			found = append(found, n)
		}
		return n
	}
	starts := make([]*node, len(variables))
	for i, t := range variables {
		starts[i] = walk(at{t: t})
	}
	for len(found) > 0 {
		n := found[len(found)-1]
		found = found[:len(found)-1]
		if n.leads {
			continue
		}
		n.leads = true
		found = append(found, n.from...)
	}
	answers := make([]bool, len(starts))
	for i, n := range starts {
		answers[i] = n.leads
	}
	return answers
}

// sameShape says whether a write of the one type may be a write of a value of the other: a named
// struct is only itself, what is converted freely is told by what it is made of.
func sameShape(a, b types.Type) bool {
	if b == nil {
		return false
	}
	if _, ok := a.Underlying().(*types.Struct); ok {
		return types.Identical(a, b)
	}
	return types.Identical(a.Underlying(), b.Underlying())
}

// bindReachable binds the variables that the noted writes may reach.
func (p *program) bindReachable() {
	// One write of each kind tells as much as all of them.
	var writes []through
	for _, written := range p.written {
		same := func(other through) bool {
			return other.pointee == written.pointee && (other.t == written.t ||
				other.t != nil && written.t != nil && types.Identical(other.t, written.t))
		}
		if !slices.ContainsFunc(writes, same) {
			writes = append(writes, written)
		}
	}
	if len(writes) == 0 {
		return
	}
	var variables []types.Object
	var held []types.Type
	for _, object := range p.info.Defs {
		variable, ok := object.(*types.Var)
		if !ok || variable.IsField() || variable.Pkg() == nil || variable.Parent() != variable.Pkg().Scope() ||
			p.listed[variable.Pkg().Path()].Standard || p.flagged[variable] {
			continue
		}
		variables = append(variables, variable)
		held = append(held, variable.Type())
	}
	for i, leads := range p.leading(writes, held) {
		if leads && !p.soleVariable(variables[i], map[types.Object]bool{}) {
			p.flagged[variables[i]] = true
		}
	}
}
