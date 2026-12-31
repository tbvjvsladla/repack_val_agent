// Writes of the code that `flag` runs later, through pointers (references/engine.md section 8.1). They
// are traced by the names they write; where a write goes through a pointer that may point at a variable
// no name there tells, every variable whose address is taken is bound to the command line.
package main

import (
	"go/ast"
	"go/token"
	"go/types"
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
		return ok && method.Type().(*types.Signature).Recv() != nil && !p.info.Types[node.X].IsType() && !p.binds(node.X, method)
	case *ast.CallExpr:
		return p.hands(node)
	}
	return false
}

// hands says whether a call gives code that is not walked a pointer that may point anywhere, or
// changes a map or a slice that is reached through one.
func (p *program) hands(call *ast.CallExpr) bool {
	var id *ast.Ident
	switch callee := ast.Unparen(call.Fun).(type) {
	case *ast.Ident:
		id = callee
	case *ast.SelectorExpr:
		id = callee.Sel
	}
	switch callee := p.info.Uses[id].(type) {
	case *types.Builtin:
		switch callee.Name() {
		case "delete", "clear", "copy":
			return !p.settled(call.Args[0])
		}
	case *types.Func:
		if callee.Pkg() == nil || !p.listed[callee.Pkg().Path()].Standard {
			return false
		}
		for _, argument := range call.Args {
			t := p.info.TypeOf(argument)
			if t == nil {
				continue
			}
			_, pointer := core(t).(*types.Pointer)
			face, any := core(t).(*types.Interface)
			if (pointer || any && face.Empty()) && !p.info.Types[argument].IsNil() && p.info.Types[argument].Value == nil &&
				!p.own(argument, map[types.Object]bool{}) {
				return true
			}
		}
	}
	return false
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
		return types.Identical(t, errorType) || p.own(value, map[types.Object]bool{})
	}
	pointer, ok := receiver.(*types.Pointer)
	if !ok || readOnlyTypes[pointer.Elem().String()] && method.Name() != "Longest" {
		return true
	}
	if _, held := core(t).(*types.Pointer); held {
		return p.own(value, map[types.Object]bool{})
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
		return p.own(place.X, map[types.Object]bool{})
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
	return p.own(place, map[types.Object]bool{})
}

// within is settled for a part of x, which is reached through x when x is a pointer.
func (p *program) within(x ast.Expr) bool {
	if _, pointer := core(p.info.TypeOf(x)).(*types.Pointer); pointer {
		return p.own(x, map[types.Object]bool{})
	}
	return p.settled(x)
}

// own says whether a value can only point at what was made for it, at what the standard library gave,
// or at a variable whose name is written where the address is taken.
func (p *program) own(value ast.Expr, seen map[types.Object]bool) bool {
	switch value := ast.Unparen(value).(type) {
	case *ast.CompositeLit:
		return true
	case *ast.UnaryExpr:
		if value.Op == token.AND {
			return p.settled(value.X)
		}
	case *ast.CallExpr:
		if p.info.Types[value.Fun].IsType() {
			return p.own(value.Args[0], seen)
		}
		var id *ast.Ident
		switch callee := ast.Unparen(value.Fun).(type) {
		case *ast.Ident:
			id = callee
		case *ast.SelectorExpr:
			id = callee.Sel
		}
		switch callee := p.info.Uses[id].(type) {
		case *types.Builtin:
			return callee.Name() == "new" || callee.Name() == "make"
		case *types.Func:
			return callee.Pkg() != nil && p.listed[callee.Pkg().Path()].Standard
		}
	case *ast.Ident:
		return p.info.Types[value].IsNil() || p.ownVariable(value, seen)
	case *ast.SelectorExpr:
		if base, ok := value.X.(*ast.Ident); ok {
			if _, qualified := p.info.Uses[base].(*types.PkgName); qualified {
				return p.ownVariable(value.Sel, seen)
			}
		}
	}
	return false
}

// ownVariable is own for a named variable: every value it is ever given has to be.
func (p *program) ownVariable(id *ast.Ident, seen map[types.Object]bool) bool {
	object := p.info.Uses[id]
	if object == nil || object.Pkg() == nil {
		return false
	}
	if p.listed[object.Pkg().Path()].Standard {
		return true
	}
	given, known := p.given()[object]
	if !known {
		return false
	}
	if seen[object] {
		return true
	}
	seen[object] = true
	shared := object.Parent() == object.Pkg().Scope()
	for _, source := range given {
		if source == nil {
			return false
		}
		// The address a variable of a package was given names no variable where it is used.
		if address, ok := ast.Unparen(source).(*ast.UnaryExpr); ok && shared && address.Op == token.AND {
			if _, made := address.X.(*ast.CompositeLit); !made {
				return false
			}
		}
		if !p.own(source, seen) {
			return false
		}
	}
	return true
}

// given are the values that each declared variable and receiver is ever assigned; nil where no
// expression tells it. A parameter has no entry.
func (p *program) given() map[types.Object][]ast.Expr {
	if p.sourced != nil {
		return p.sourced
	}
	p.sourced = map[types.Object][]ast.Expr{}
	// A declaration alone makes the entry of a name that is given no value.
	declare := func(name *ast.Ident) {
		object := p.info.Defs[name]
		p.sourced[object] = append([]ast.Expr{}, p.sourced[object]...)
	}
	put := func(name ast.Expr, values []ast.Expr, i int) {
		id, ok := ast.Unparen(name).(*ast.Ident)
		if !ok {
			return
		}
		object := p.info.Defs[id]
		if object == nil {
			object = p.info.Uses[id]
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
				case *ast.FuncDecl:
					if node.Recv != nil {
						for _, name := range node.Recv.List[0].Names {
							declare(name)
						}
					}
				}
				return true
			})
		}
	}
	return p.sourced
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
