// Command line flags: registering one at start-up only writes its default down, and what a variable
// bound to one holds later is decided by flag.Parse (references/engine.md section 8.1).
package main

import (
	"go/ast"
	"go/token"
	"go/types"
	"strings"
)

var (
	// Functions of `flag` that give a new variable.
	flagValues = words("Bool Int Int64 Uint Uint64 String Float64 Duration")
	// Those that bind the variable whose address they are given.
	flagBinders = words("BoolVar IntVar Int64Var UintVar Uint64Var StringVar Float64Var DurationVar TextVar Var")
)

// flags finds the registrations whose variable is known and whose code run later can be read, and
// the variables that are bound to the command line by them.
func (p *program) flags(files []*ast.File) {
	for _, file := range files {
		ast.Inspect(file, func(node ast.Node) bool {
			call, ok := node.(*ast.CallExpr)
			if !ok {
				return true
			}
			selector, ok := call.Fun.(*ast.SelectorExpr)
			if !ok {
				return true
			}
			function, ok := p.info.Uses[selector.Sel].(*types.Func)
			if !ok || function.Pkg() == nil || function.Pkg().Path() != "flag" {
				return true
			}
			// A method of `FlagSet` registers what the function of its name does.
			arguments := call.Args
			if receiver := function.Type().(*types.Signature).Recv(); receiver != nil {
				if receiver.Type().String() != "*flag.FlagSet" {
					return true
				}
				if p.info.Types[selector.X].IsType() && len(arguments) > 0 {
					arguments = arguments[1:]
				}
			}
			var bound types.Object
			switch name := function.Name(); {
			case name == "Func" || name == "BoolFunc":
				if p.later(arguments[2]) {
					p.registrations[selector.Sel] = true
				}
				return true
			case flagBinders[name] && len(arguments) > 0:
				if address, ok := arguments[0].(*ast.UnaryExpr); ok && address.Op == token.AND {
					bound = p.packageVariable(address.X)
					p.stray = p.stray || bound != nil && !p.settled(address.X)
					p.writeAt(address.X)
				}
			case flagValues[name]:
				bound = p.receives(call)
			}
			switch function.Name() {
			case "Var":
				if bound != nil && !p.method(arguments[0], "Set") {
					bound = nil
				}
			case "TextVar":
				if bound != nil && !p.method(arguments[0], "UnmarshalText") {
					bound = nil
				}
			}
			if bound != nil {
				p.registrations[selector.Sel] = true
				p.flagged[bound] = true
			}
			return true
		})
	}
	if p.stray {
		for _, variable := range p.addressed(files) {
			p.flagged[variable] = true
		}
	}
	p.bindReachable()
}

// later marks what a callback of `flag` writes, or says that its code cannot all be read.
func (p *program) later(callback ast.Expr) bool {
	switch callback := ast.Unparen(callback).(type) {
	case *ast.FuncLit:
		return !p.captures(callback) && p.writtenBy(callback)
	case *ast.Ident:
		function, ok := p.info.Uses[callback].(*types.Func)
		return ok && p.reads(function)
	case *ast.SelectorExpr:
		function, ok := p.info.Uses[callback.Sel].(*types.Func)
		if !ok {
			return false
		}
		if function.Type().(*types.Signature).Recv() == nil {
			return p.reads(function)
		}
		// A method value writes through its receiver, which has to be a variable of a package.
		receiver := p.packageVariable(callback.X)
		if receiver == nil || !p.reads(function) {
			return false
		}
		p.stray = p.stray || !p.binds(callback.X, function)
		p.flagged[receiver] = true
		return true
	}
	return false
}

// method marks what the method that `flag` calls on the value writes. One of the standard library
// only writes the value itself.
func (p *program) method(value ast.Expr, name string) bool {
	object, _, _ := types.LookupFieldOrMethod(p.info.TypeOf(value), true, nil, name)
	method, ok := object.(*types.Func)
	if !ok {
		return false
	}
	p.stray = p.stray || !p.binds(value, method)
	p.given()
	p.registered[method.Origin()] = append(p.registered[method.Origin()], value)
	p.soles = nil
	if method.Pkg() != nil && p.listed[method.Pkg().Path()].Standard {
		// What it writes is the value itself.
		p.handed(value)
		return !types.IsInterface(method.Type().(*types.Signature).Recv().Type())
	}
	return p.reads(method)
}

// reads marks what a declared function writes; one without a body cannot be read.
func (p *program) reads(function *types.Func) bool {
	decl, ok := p.funcs[function.Origin()]
	return ok && decl.Body != nil && p.writtenBy(decl)
}

// captures says whether a literal holds on to a local of the code around it through which it could
// write, or call, what its own text does not name.
func (p *program) captures(literal *ast.FuncLit) bool {
	found := false
	ast.Inspect(literal, func(node ast.Node) bool {
		if id, ok := node.(*ast.Ident); ok {
			local, ok := p.info.Uses[id].(*types.Var)
			if ok && !local.IsField() && local.Parent() != local.Pkg().Scope() &&
				(local.Pos() < literal.Pos() || local.Pos() > literal.End()) && shares(local.Type()) &&
				!types.Identical(local.Type(), errorType) {
				found = true
			}
		}
		return !found
	})
	return found
}

// writtenBy walks what the code reaches, as the targets are walked, and marks the package variables
// it changes or lets leave. It is false when the walk meets a call that it cannot follow.
func (p *program) writtenBy(code ast.Node) bool {
	out := &function{}
	w := p.walker(out)
	w.writes = map[types.Object]bool{}
	w.enqueue(code)
	w.walk()
	for variable := range w.writes {
		p.flagged[variable] = true
	}
	for _, found := range out.Effects {
		if found.Kind == "external" {
			return false
		}
	}
	return true
}

// receives is the package variable that the value of a call is put in as it is, or nil.
func (p *program) receives(call *ast.CallExpr) types.Object {
	switch parent := p.parents[call].(type) {
	case *ast.ValueSpec:
		for i, value := range parent.Values {
			if value == call {
				if object := p.info.Defs[parent.Names[i]]; object != nil && object.Parent() == object.Pkg().Scope() {
					return object
				}
			}
		}
	case *ast.AssignStmt:
		for i, value := range parent.Rhs {
			if value == call && i < len(parent.Lhs) {
				return p.packageVariable(parent.Lhs[i])
			}
		}
	}
	return nil
}

// packageVariable is the variable of a package that expr names or is a field of, or nil.
func (p *program) packageVariable(expr ast.Expr) types.Object {
	for {
		var id *ast.Ident
		switch named := expr.(type) {
		case *ast.Ident:
			id = named
		case *ast.SelectorExpr:
			if base, ok := named.X.(*ast.Ident); ok {
				if _, qualified := p.info.Uses[base].(*types.PkgName); qualified {
					id = named.Sel
					break
				}
			}
			expr = named.X
			continue
		default:
			return nil
		}
		object, ok := p.info.Uses[id].(*types.Var)
		if !ok || object.Pkg() == nil || object.Parent() != object.Pkg().Scope() || strings.HasPrefix(object.Pkg().Path(), "flag") {
			return nil
		}
		return object
	}
}

// holder is the outermost function around a node, or nil for a package initializer.
func (p *program) holder(node ast.Node) ast.Node {
	var found ast.Node
	for ; node != nil; node = p.parents[node] {
		switch node.(type) {
		case *ast.FuncDecl, *ast.FuncLit:
			found = node
		}
	}
	return found
}

// atStartOnly says whether a function or method is init, or one that only init and other such code
// calls.
func (p *program) atStartOnly(node ast.Node) bool {
	return p.startOnly(node, map[ast.Node]bool{})
}

func (p *program) startOnly(node ast.Node, seen map[ast.Node]bool) bool {
	decl, ok := node.(*ast.FuncDecl)
	if !ok || decl.Name.IsExported() || decl.Recv != nil && p.calledByFace(decl.Name.Name) {
		return false
	}
	if decl.Name.Name == "init" || seen[node] {
		return true
	}
	seen[node] = true
	object := p.info.Defs[decl.Name]
	called := false
	for id, used := range p.info.Uses {
		if used != object {
			continue
		}
		var callee ast.Expr = id
		if selector, ok := p.parents[id].(*ast.SelectorExpr); ok && selector.Sel == id {
			callee = selector
		}
		call, ok := p.parents[callee].(*ast.CallExpr)
		if !ok || call.Fun != callee {
			return false
		}
		if holder := p.holder(call); holder != nil && !p.startOnly(holder, seen) {
			return false
		}
		called = true
	}
	return called
}
