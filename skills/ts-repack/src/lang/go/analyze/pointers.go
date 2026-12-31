// Writes of the code that `flag` runs later, through pointers (references/engine.md section 8.1). They
// are traced by the names they write; where a write goes through a pointer that may point at a variable
// no name there tells, every variable whose address is taken is bound to the command line. through.go
// binds the variables that are themselves references to what is written.
package main

import (
	"go/ast"
	"go/token"
	"go/types"
	"slices"
	"strings"
)

// strays says whether one node of such code may write where its names do not tell.
func (p *program) strays(node ast.Node) bool {
	switch node := node.(type) {
	case *ast.AssignStmt:
		for _, target := range node.Lhs {
			if !p.settled(target) {
				return true
			}
		}
	case *ast.IncDecStmt:
		return !p.settled(node.X)
	case *ast.RangeStmt:
		if node.Tok == token.ASSIGN {
			return node.Key != nil && !p.settled(node.Key) || node.Value != nil && !p.settled(node.Value)
		}
	case *ast.SelectorExpr:
		method, ok := p.info.Uses[node.Sel].(*types.Func)
		if !ok || method.Type().(*types.Signature).Recv() == nil {
			return false
		}
		if !p.info.Types[node.X].IsType() {
			return !p.binds(node.X, method)
		}
		// The receiver of a method expression is the first argument of its call.
		call, called := p.parents[node].(*ast.CallExpr)
		return !called || call.Fun != ast.Expr(node) || len(call.Args) == 0 || !p.binds(call.Args[0], method)
	case *ast.CallExpr:
		return p.hands(node)
	}
	return false
}

// hands says whether a call gives code that is not walked a pointer that may point anywhere, or
// changes a map or a slice that is reached through one.
func (p *program) hands(call *ast.CallExpr) bool {
	switch callee := p.called(call).(type) {
	case *types.Builtin:
		switch callee.Name() {
		case "delete", "clear", "copy":
			return !p.settled(call.Args[0])
		}
	case *types.Func:
		if callee.Pkg() == nil || !p.listed[callee.Pkg().Path()].Standard {
			return false
		}
		for i, argument := range call.Args {
			t := p.info.TypeOf(argument)
			if t == nil || reads(callee, i) && !p.writesItself(t) {
				continue
			}
			_, pointer := core(t).(*types.Pointer)
			face, any := core(t).(*types.Interface)
			if (pointer || any && face.Empty()) && !p.info.Types[argument].IsNil() && p.info.Types[argument].Value == nil &&
				!p.owns(argument) {
				return true
			}
		}
	}
	return false
}

// reads says whether a standard function only reads what its argument at this index gives it.
func reads(function *types.Func, index int) bool {
	name := function.Name()
	prefixed := func(prefixes ...string) bool {
		return slices.ContainsFunc(prefixes, func(prefix string) bool { return strings.HasPrefix(name, prefix) })
	}
	switch function.Pkg().Path() {
	case "fmt":
		// The first argument of these is written to.
		if prefixed("Fprint", "Append") {
			return index > 0
		}
		return prefixed("Print", "Sprint", "Errorf")
	case "log":
		return prefixed("Print", "Fatal", "Panic")
	case "errors":
		return name == "New" || name == "Is" || name == "Unwrap" || name == "Join"
	case "encoding/json":
		return name == "Marshal" || name == "MarshalIndent"
	case "strconv", "strings":
		return true
	}
	return false
}

// writesItself says whether t points to a local type that has a method with a pointer receiver, which
// a function that only reads may still call.
func (p *program) writesItself(t types.Type) bool {
	pointer, ok := core(t).(*types.Pointer)
	if !ok {
		return false
	}
	named, ok := types.Unalias(pointer.Elem()).(*types.Named)
	if !ok || named.Obj().Pkg() == nil || p.listed[named.Obj().Pkg().Path()].Standard {
		return false
	}
	for i := range named.NumMethods() {
		if _, held := named.Method(i).Type().(*types.Signature).Recv().Type().(*types.Pointer); held {
			return true
		}
	}
	return false
}

// called is what the function of a call names, or nil.
func (p *program) called(call *ast.CallExpr) types.Object {
	callee := ast.Unparen(call.Fun)
	switch indexed := callee.(type) {
	case *ast.IndexExpr:
		callee = indexed.X
	case *ast.IndexListExpr:
		callee = indexed.X
	}
	switch named := callee.(type) {
	case *ast.Ident:
		return p.info.Uses[named]
	case *ast.SelectorExpr:
		return p.info.Uses[named.Sel]
	}
	return nil
}

// binds says whether what a method of `value` writes through its receiver is told by the names of
// `value`. A method that only reads, and one of a value receiver, writes nothing of the receiver
// itself; its own code is judged where it is walked.
func (p *program) binds(value ast.Expr, method *types.Func) bool {
	receiver := method.Type().(*types.Signature).Recv().Type()
	t := p.info.TypeOf(value)
	if t == nil {
		return true
	}
	if p.throughEmbedded(t, method) {
		return false
	}
	if types.IsInterface(receiver) {
		// What an error says of itself changes nothing.
		return types.Identical(t, errorType) || p.owns(value)
	}
	pointer, ok := receiver.(*types.Pointer)
	if !ok || readOnlyTypes[types.Unalias(pointer.Elem()).String()] && method.Name() != "Longest" {
		return true
	}
	if _, held := core(t).(*types.Pointer); held {
		return p.owns(value)
	}
	return p.settled(value)
}

// throughEmbedded says whether a field or method of t is promoted from an embedded pointer or
// interface.
func (p *program) throughEmbedded(t types.Type, member types.Object) bool {
	_, path, _ := types.LookupFieldOrMethod(t, true, member.Pkg(), member.Name())
	for i := 0; i < len(path)-1; i++ {
		if pointer, ok := core(t).(*types.Pointer); ok {
			t = pointer.Elem()
		}
		fields, ok := core(t).(*types.Struct)
		if !ok {
			return true
		}
		t = fields.Field(path[i]).Type()
		switch core(t).(type) {
		case *types.Pointer, *types.Interface:
			return true
		}
	}
	return false
}

// settled says whether writing `place` changes only what the variable at its root holds.
func (p *program) settled(place ast.Expr) bool {
	switch place := ast.Unparen(place).(type) {
	case *ast.Ident:
		return true
	case *ast.StarExpr:
		return p.owns(place.X)
	case *ast.IndexExpr:
		return p.within(place.X)
	case *ast.SliceExpr:
		return p.within(place.X)
	case *ast.SelectorExpr:
		if base, ok := place.X.(*ast.Ident); ok {
			if _, qualified := p.info.Uses[base].(*types.PkgName); qualified {
				return true
			}
		}
		if member := p.info.Uses[place.Sel]; member != nil && p.throughEmbedded(p.info.TypeOf(place.X), member) {
			return false
		}
		return p.within(place.X)
	case *ast.CompositeLit:
		return true
	}
	return p.owns(place)
}

// within is settled for a part of x, which is reached through x when x is a pointer.
func (p *program) within(x ast.Expr) bool {
	if _, pointer := core(p.info.TypeOf(x)).(*types.Pointer); pointer {
		return p.owns(x)
	}
	return p.settled(x)
}

// visit is a variable whose values are being judged; outside is set once they came through a variable
// of a package.
type visit struct {
	object  types.Object
	outside bool
}

// owns says whether a write through a value changes only what was made for it, what the standard
// library holds, or a variable whose name is written where its address is taken.
func (p *program) owns(value ast.Expr) bool { return p.own(value, false, map[visit]bool{}) }

// own knows the forms of expressions listed here; of every other one it cannot tell. With outside
// set, the value is used where no name of a variable it was given the address of is written.
func (p *program) own(value ast.Expr, outside bool, seen map[visit]bool) bool {
	value = ast.Unparen(value)
	if scalar(p.info.TypeOf(value)) {
		return true
	}
	switch value := value.(type) {
	case *ast.CompositeLit:
		return true
	case *ast.UnaryExpr:
		if value.Op != token.AND {
			return false
		}
		if outside {
			_, made := ast.Unparen(value.X).(*ast.CompositeLit)
			return made
		}
		return p.settled(value.X)
	case *ast.CallExpr:
		if p.info.Types[value.Fun].IsType() {
			return p.own(value.Args[0], outside, seen)
		}
		switch callee := p.called(value).(type) {
		case *types.Builtin:
			return callee.Name() == "new" || callee.Name() == "make"
		case *types.Func:
			return p.standardGives(callee, value, outside, seen)
		}
	case *ast.Ident:
		return p.ownVariable(value, outside, seen)
	case *ast.SelectorExpr:
		if base, ok := value.X.(*ast.Ident); ok {
			if _, qualified := p.info.Uses[base].(*types.PkgName); qualified {
				return p.ownVariable(value.Sel, outside, seen)
			}
		}
	}
	return false
}

// scalar says whether a value of type t cannot hold an address.
func scalar(t types.Type) bool {
	if t == nil {
		return false
	}
	basic, ok := t.Underlying().(*types.Basic)
	return ok && basic.Kind() != types.Uintptr && basic.Kind() != types.UnsafePointer
}

// standardGives is own for the result of a call of a standard function. Only one that can give back
// nothing but what it makes or what it is handed is known: a method gives what its receiver holds, and
// `expvar` what was published.
func (p *program) standardGives(callee *types.Func, call *ast.CallExpr, outside bool, seen map[visit]bool) bool {
	if callee.Pkg() == nil || !p.listed[callee.Pkg().Path()].Standard || callee.Pkg().Path() == "expvar" ||
		callee.Type().(*types.Signature).Recv() != nil {
		return false
	}
	results := []types.Type{p.info.TypeOf(call)}
	if several, ok := results[0].(*types.Tuple); ok {
		results = nil
		for i := range several.Len() {
			results = append(results, several.At(i).Type())
		}
	}
	for _, result := range results {
		if !p.standardValue(result) {
			return false
		}
	}
	for _, argument := range call.Args {
		if !p.own(argument, outside, seen) {
			return false
		}
	}
	return true
}

// standardValue says whether t is a scalar or a slice of them, an error, or a pointer to a type or a
// named interface of the standard library.
func (p *program) standardValue(t types.Type) bool {
	if scalar(t) || types.Identical(t, errorType) {
		return true
	}
	if slice, ok := t.Underlying().(*types.Slice); ok {
		return scalar(slice.Elem())
	}
	if pointer, ok := types.Unalias(t).(*types.Pointer); ok {
		return p.readerOf(pointer.Elem()) != ""
	}
	return types.IsInterface(t) && p.readerOf(t) != ""
}

// ownVariable is own for a named variable: every value it is ever given has to be.
func (p *program) ownVariable(id *ast.Ident, outside bool, seen map[visit]bool) bool {
	object := p.info.Uses[id]
	if object == nil || object.Pkg() == nil {
		return false
	}
	given := p.given()
	at, parameter := p.parameters[object]
	if parameter && !p.scalarsAt(at, map[place]bool{}) {
		return false
	}
	// What is stored through the address of a variable is not collected.
	if p.pointed[object] {
		return false
	}
	standard := p.listed[object.Pkg().Path()].Standard
	sources, known := given[object]
	if !known && !standard && !parameter {
		return false
	}
	outside = outside || object.Parent() == object.Pkg().Scope()
	key := visit{object, outside}
	if seen[key] {
		return true
	}
	seen[key] = true
	for _, source := range sources {
		if source == nil || !p.own(source, outside, seen) {
			return false
		}
	}
	return true
}

// given are the values that each variable is ever assigned; nil where no expression tells it. It also
// fills pointed, the variables whose own address is taken.
func (p *program) given() map[types.Object][]ast.Expr {
	if p.sourced != nil {
		return p.sourced
	}
	p.sourced, p.pointed = map[types.Object][]ast.Expr{}, map[types.Object]bool{}
	p.parameters = map[types.Object]place{}
	p.receivers = map[types.Object]*types.Func{}
	// A declaration alone makes the entry of a name that is given no value.
	declare := func(name *ast.Ident) {
		object := p.info.Defs[name]
		p.sourced[object] = append([]ast.Expr{}, p.sourced[object]...)
	}
	// named is the variable that an expression is the name of, or nil.
	named := func(expr ast.Expr) types.Object {
		switch expr := ast.Unparen(expr).(type) {
		case *ast.Ident:
			if object := p.info.Defs[expr]; object != nil {
				return object
			}
			return p.info.Uses[expr]
		case *ast.SelectorExpr:
			if object := p.info.Uses[expr.Sel]; object != nil && object.Parent() != nil {
				return object
			}
		}
		return nil
	}
	put := func(name ast.Expr, values []ast.Expr, i int) {
		object := named(name)
		if object == nil {
			return
		}
		var value ast.Expr
		switch {
		case i < len(values) && len(values) > 1:
			value = values[i]
		case len(values) == 1:
			value = values[0]
		}
		p.sourced[object] = append(p.sourced[object], value)
	}
	// parameters are given values that no assignment shows.
	parameters := func(fields *ast.FieldList) {
		for _, field := range fields.List {
			for _, name := range field.Names {
				p.sourced[p.info.Defs[name]] = append(p.sourced[p.info.Defs[name]], nil)
			}
		}
	}
	results := func(signature *ast.FuncType) []ast.Expr {
		var names []ast.Expr
		if signature.Results != nil {
			for _, field := range signature.Results.List {
				for _, name := range field.Names {
					names = append(names, name)
				}
			}
		}
		return names
	}
	for _, files := range p.files {
		for _, file := range files {
			ast.Inspect(file, func(node ast.Node) bool {
				switch node := node.(type) {
				case *ast.AssignStmt:
					for i, name := range node.Lhs {
						put(name, node.Rhs, i)
					}
				case *ast.ValueSpec:
					for i, name := range node.Names {
						if len(node.Values) > 0 {
							put(name, node.Values, i)
						} else {
							declare(name)
						}
					}
				case *ast.RangeStmt:
					for _, name := range []ast.Expr{node.Key, node.Value} {
						if name != nil {
							put(name, nil, 0)
						}
					}
				case *ast.UnaryExpr:
					if object := named(node.X); node.Op == token.AND && object != nil {
						p.pointed[object] = true
					}
				case *ast.FuncLit:
					parameters(node.Type.Params)
					for _, name := range results(node.Type) {
						declare(name.(*ast.Ident))
					}
				case *ast.FuncDecl:
					if node.Recv != nil {
						for _, name := range node.Recv.List[0].Names {
							declare(name)
							p.receivers[p.info.Defs[name]], _ = p.info.Defs[node.Name].(*types.Func)
						}
						parameters(node.Type.Params)
					} else {
						p.places(node)
					}
					for _, name := range results(node.Type) {
						declare(name.(*ast.Ident))
					}
				case *ast.ReturnStmt:
					for i, name := range results(p.signatureAround(node)) {
						if len(node.Results) > 0 {
							put(name, node.Results, i)
						}
					}
				}
				return true
			})
		}
	}
	return p.sourced
}

// place is a parameter of a declared function.
type place struct {
	function types.Object
	index    int
}

// places records where the parameters of a function stand. What a variadic one holds is not told.
func (p *program) places(decl *ast.FuncDecl) {
	function := p.info.Defs[decl.Name]
	index := 0
	for _, field := range decl.Type.Params.List {
		_, variadic := field.Type.(*ast.Ellipsis)
		for _, name := range field.Names {
			object := p.info.Defs[name]
			if variadic {
				p.sourced[object] = append(p.sourced[object], nil)
			} else {
				p.parameters[object] = place{function, index}
			}
			index++
		}
		if len(field.Names) == 0 {
			index++
		}
	}
}

// scalarsAt says whether every use of the function is a call that gives the parameter a value that
// cannot hold an address.
func (p *program) scalarsAt(at place, seen map[place]bool) bool {
	if seen[at] {
		return true
	}
	seen[at] = true
	for _, use := range p.usesOf(at.function) {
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
		if !ok || call.Fun != node || at.index >= len(call.Args) || !p.givesScalar(call.Args[at.index], seen) {
			return false
		}
	}
	return true
}

// givesScalar says whether an argument cannot hold an address: by its type, or as a parameter that is
// only ever given such values.
func (p *program) givesScalar(argument ast.Expr, seen map[place]bool) bool {
	argument = ast.Unparen(argument)
	if scalar(p.info.TypeOf(argument)) {
		return true
	}
	switch argument := argument.(type) {
	case *ast.CallExpr:
		return p.info.Types[argument.Fun].IsType() && p.givesScalar(argument.Args[0], seen)
	case *ast.Ident:
		object := p.info.Uses[argument]
		at, ok := p.parameters[object]
		return ok && len(p.sourced[object]) == 0 && !p.pointed[object] && p.scalarsAt(at, seen)
	}
	return false
}

// signatureAround is the type of the innermost function around a node.
func (p *program) signatureAround(node ast.Node) *ast.FuncType {
	for ; node != nil; node = p.parents[node] {
		switch function := node.(type) {
		case *ast.FuncDecl:
			return function.Type
		case *ast.FuncLit:
			return function.Type
		}
	}
	return &ast.FuncType{}
}

// addressed are the variables of the program whose address is taken, as such or through a field or an
// element of theirs.
func (p *program) addressed(files []*ast.File) []types.Object {
	var found []types.Object
	note := func(expr ast.Expr) {
		for {
			switch named := ast.Unparen(expr).(type) {
			case *ast.IndexExpr:
				if _, array := core(p.info.TypeOf(named.X)).(*types.Array); !array {
					return
				}
				expr = named.X
			case *ast.SelectorExpr:
				if object := p.packageVariable(named); object != nil {
					found = append(found, object)
					return
				}
				expr = named.X
			default:
				if object := p.packageVariable(named); object != nil {
					found = append(found, object)
				}
				return
			}
		}
	}
	for _, file := range files {
		ast.Inspect(file, func(node ast.Node) bool {
			switch node := node.(type) {
			case *ast.UnaryExpr:
				if node.Op == token.AND {
					note(node.X)
				}
			case *ast.SliceExpr:
				if _, array := core(p.info.TypeOf(node.X)).(*types.Array); array {
					note(node.X)
				}
			}
			return true
		})
	}
	return found
}
