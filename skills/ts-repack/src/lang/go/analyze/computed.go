// The values of the expressions of numbers, as Go computes them (references/engine.md section 7.1).
package main

import (
	"go/ast"
	"go/constant"
	"go/token"
	"go/types"
	"math"
)

// A larger shift or exponent, or a whole number of more bits, takes long to compute and names no input.
const (
	mostExponent = 64
	mostBits     = 4096
)

// assignment is how a variable is written: how often, and the expression it was declared or first
// set with.
type assignment struct {
	writes int
	value  ast.Expr
}

// assignments lists how the variables of the checked packages are written.
func (p *program) assignments() map[types.Object]*assignment {
	if p.assigned != nil {
		return p.assigned
	}
	p.assigned = map[types.Object]*assignment{}
	note := func(target ast.Expr, value ast.Expr, writes int) {
		id, ok := ast.Unparen(target).(*ast.Ident)
		if !ok {
			return
		}
		object := p.info.Defs[id]
		if object == nil {
			object = p.info.Uses[id]
		}
		if object == nil {
			return
		}
		found := p.assigned[object]
		if found == nil {
			found = &assignment{}
			p.assigned[object] = found
		}
		found.writes += writes
		if value != nil {
			found.value = value
		}
	}
	for _, files := range p.files {
		for _, file := range files {
			ast.Inspect(file, func(node ast.Node) bool {
				switch node := node.(type) {
				case *ast.ValueSpec:
					for i, name := range node.Names {
						if len(node.Values) == len(node.Names) {
							note(name, node.Values[i], 1)
						}
					}
				case *ast.AssignStmt:
					paired := len(node.Lhs) == len(node.Rhs) && (node.Tok == token.DEFINE || node.Tok == token.ASSIGN)
					for i, target := range node.Lhs {
						var value ast.Expr
						if paired {
							value = node.Rhs[i]
						}
						note(target, value, 1)
					}
				case *ast.IncDecStmt:
					note(node.X, nil, 2)
				case *ast.RangeStmt:
					note(node.Key, nil, 2)
					note(node.Value, nil, 2)
				case *ast.UnaryExpr:
					// Whoever has the address may write it.
					if node.Op == token.AND {
						note(node.X, nil, 2)
					}
				}
				return true
			})
		}
	}
	return p.assigned
}

func numeric(value constant.Value) constant.Value {
	if value == nil {
		return nil
	}
	switch value.Kind() {
	case constant.Int, constant.Float:
		return value
	}
	return nil
}

// number is the value of an expression of numbers, or nil. Each expression is computed once: a line
// that uses the one before twice would otherwise double the work. A name that leads back to itself
// meets an expression that has no value yet, and so has none.
func (p *program) number(expr ast.Expr) constant.Value {
	value, ok := p.numbers[expr]
	if !ok {
		p.numbers[expr] = nil
		value = p.evaluate(expr)
		if value != nil && value.Kind() == constant.Int && constant.BitLen(value) > mostBits {
			value = nil
		}
		p.numbers[expr] = value
	}
	return value
}

func (p *program) evaluate(expr ast.Expr) constant.Value {
	if found, ok := p.info.Types[expr]; ok && found.Value != nil {
		return numeric(found.Value)
	}
	switch expr := expr.(type) {
	case *ast.ParenExpr:
		return p.number(expr.X)
	case *ast.Ident:
		return p.named(expr)
	case *ast.UnaryExpr:
		x := p.number(expr.X)
		switch {
		case x == nil:
			return nil
		case expr.Op == token.SUB || expr.Op == token.ADD:
			return numeric(constant.UnaryOp(expr.Op, x, 0))
		case expr.Op == token.XOR && x.Kind() == constant.Int:
			return numeric(constant.UnaryOp(expr.Op, x, 0))
		}
	case *ast.BinaryExpr:
		return p.binary(expr, p.number(expr.X), p.number(expr.Y))
	case *ast.CallExpr:
		return p.call(expr)
	}
	return nil
}

// named is the value of a variable that is written once.
func (p *program) named(id *ast.Ident) constant.Value {
	object, ok := p.info.Uses[id].(*types.Var)
	if !ok || object.IsField() {
		return nil
	}
	found := p.assignments()[object]
	if found == nil || found.writes != 1 || found.value == nil {
		return nil
	}
	return p.number(found.value)
}

func (p *program) binary(expr *ast.BinaryExpr, x, y constant.Value) constant.Value {
	if x == nil || y == nil {
		return nil
	}
	integers := x.Kind() == constant.Int && y.Kind() == constant.Int
	whole := false
	if basic, ok := p.info.TypeOf(expr).Underlying().(*types.Basic); ok {
		whole = basic.Info()&types.IsInteger != 0
	}
	switch expr.Op {
	case token.ADD, token.SUB, token.MUL:
		return numeric(constant.BinaryOp(x, expr.Op, y))
	case token.QUO:
		switch {
		case constant.Sign(y) == 0:
			return nil
		case whole && integers:
			return numeric(constant.BinaryOp(x, token.QUO_ASSIGN, y))
		}
		return numeric(constant.BinaryOp(constant.ToFloat(x), token.QUO, constant.ToFloat(y)))
	case token.REM:
		if integers && constant.Sign(y) != 0 {
			return numeric(constant.BinaryOp(x, expr.Op, y))
		}
	case token.AND, token.OR, token.XOR, token.AND_NOT:
		if integers {
			return numeric(constant.BinaryOp(x, expr.Op, y))
		}
	case token.SHL, token.SHR:
		if shift, exact := constant.Uint64Val(constant.ToInt(y)); exact && x.Kind() == constant.Int && shift <= mostExponent {
			return numeric(constant.Shift(x, expr.Op, uint(shift)))
		}
	}
	return nil
}

var mathFunctions = map[string]func(float64) float64{
	"Abs": math.Abs, "Ceil": math.Ceil, "Floor": math.Floor, "Round": math.Round,
	"RoundToEven": math.RoundToEven, "Trunc": math.Trunc,
}

// call is the value of a conversion to a number or of a function of package math.
func (p *program) call(expr *ast.CallExpr) constant.Value {
	if len(expr.Args) == 0 {
		return nil
	}
	x := p.number(expr.Args[0])
	if x == nil {
		return nil
	}
	if converted, ok := p.info.Types[expr.Fun]; ok && converted.IsType() {
		basic, ok := converted.Type.Underlying().(*types.Basic)
		switch {
		case !ok:
			return nil
		case basic.Info()&types.IsFloat != 0:
			return numeric(constant.ToFloat(x))
		case basic.Info()&types.IsInteger != 0:
			value, _ := constant.Float64Val(x)
			if x.Kind() == constant.Int {
				return x
			}
			return numeric(constant.ToInt(constant.MakeFloat64(math.Trunc(value))))
		}
		return nil
	}
	selector, ok := ast.Unparen(expr.Fun).(*ast.SelectorExpr)
	if !ok {
		return nil
	}
	function, ok := p.info.Uses[selector.Sel].(*types.Func)
	if !ok || function.Pkg() == nil || function.Pkg().Path() != "math" {
		return nil
	}
	value, _ := constant.Float64Val(x)
	if apply := mathFunctions[function.Name()]; apply != nil && len(expr.Args) == 1 {
		return numeric(constant.MakeFloat64(apply(value)))
	}
	if function.Name() != "Pow" || len(expr.Args) != 2 {
		return nil
	}
	y := p.number(expr.Args[1])
	if y == nil {
		return nil
	}
	exponent, _ := constant.Float64Val(y)
	return numeric(constant.MakeFloat64(math.Pow(value, exponent)))
}

// computes says whether a node computes a number from others.
func (p *program) computes(node ast.Expr) bool {
	switch node.(type) {
	case *ast.BinaryExpr, *ast.UnaryExpr, *ast.CallExpr:
		return p.number(node) != nil
	}
	return false
}

// computed notes the value of the outermost expression of numbers.
func (w *walker) computed(node ast.Expr) {
	if w.initializing || w.probing || !w.p.isSource(node.Pos()) || !w.p.computes(node) {
		return
	}
	holder := w.p.parents[node]
	for {
		paren, ok := holder.(*ast.ParenExpr)
		if !ok {
			break
		}
		holder = w.p.parents[paren]
	}
	if outer, ok := holder.(ast.Expr); ok && w.p.number(outer) != nil {
		return
	}
	found := plain(w.p.number(node))
	if found != nil && !w.derived[found] {
		w.derived[found] = true
		w.out.Computed = append(w.out.Computed, found)
	}
}

// plain is a number as an input can take it: a safe integer or a finite float.
func plain(value constant.Value) interface{} {
	switch value.Kind() {
	case constant.Int:
		if n, exact := constant.Int64Val(value); exact && n >= -(1<<53-1) && n <= 1<<53-1 {
			return n
		}
	case constant.Float:
		if x, _ := constant.Float64Val(value); !math.IsInf(x, 0) && !math.IsNaN(x) {
			return x
		}
	}
	return nil
}
