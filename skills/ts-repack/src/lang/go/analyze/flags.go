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

// flags finds the registrations whose variable is known, and those variables.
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
			if !ok || function.Pkg() == nil || function.Pkg().Path() != "flag" || function.Type().(*types.Signature).Recv() != nil {
				return true
			}
			var bound types.Object
			switch name := function.Name(); {
			case name == "Func" || name == "BoolFunc":
				p.registrations[selector.Sel] = true
				return true
			case flagBinders[name] && len(call.Args) > 0:
				if address, ok := call.Args[0].(*ast.UnaryExpr); ok && address.Op == token.AND {
					bound = p.packageVariable(address.X)
				}
			case flagValues[name]:
				bound = p.receives(call)
			}
			if bound != nil {
				p.registrations[selector.Sel] = true
				p.flagged[bound] = true
			}
			return true
		})
	}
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
