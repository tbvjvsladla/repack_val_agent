// Where the objects of the package variables that a target reads go, and what changes them
// (references/engine.md section 10). This is not the purity judgement of the target: only places
// that change, or may change, an object are named, and a value that is only handed out is not.
package main

import (
	"go/ast"
	"go/token"
	"go/types"
	"sort"
)

// origins are the variables whose objects a place may hold.
type origins map[*types.Var]bool

type flow struct {
	p         *program
	variables map[*types.Var]bool
	// held is what names, fields and the results of functions may hold.
	held  map[types.Object]origins
	grown bool
	// target is the function whose own changes the comparison sees.
	target *ast.FuncDecl
	sure   map[*types.Var]change
	unsure map[*types.Var]change
}

// changes are the places where a function of the listed files, other than target, changes or may
// change one of the variables. A function that only package initialization calls is left out, as
// init itself is.
func (p *program) changes(variables map[*types.Var]bool, target *ast.FuncDecl) []change {
	f := &flow{p: p, variables: variables, held: map[types.Object]origins{}, target: target,
		sure: map[*types.Var]change{}, unsure: map[*types.Var]change{}, grown: true}
	for f.grown {
		f.grown = false
		for node := range p.parents {
			f.visit(node)
		}
	}
	for variable, found := range f.unsure {
		if _, ok := f.sure[variable]; !ok {
			f.sure[variable] = found
		}
	}
	all := []change{}
	for _, found := range f.sure {
		all = append(all, found)
	}
	sort.Slice(all, func(i, j int) bool { return all[i].Name < all[j].Name })
	return all
}

func (f *flow) bind(place types.Object, from origins) {
	if place == nil || len(from) == 0 {
		return
	}
	if f.held[place] == nil {
		f.held[place] = origins{}
	}
	for variable := range from {
		if !f.held[place][variable] {
			f.held[place][variable] = true
			f.grown = true
		}
	}
}

// report notes the first place, in the order of the files, for each variable.
func (f *flow) report(at ast.Node, from origins, how string) {
	p := f.p
	if !p.isSource(at.Pos()) {
		return
	}
	holder := p.holder(at)
	if holder == nil || holder == ast.Node(f.target) || p.atStartOnly(holder) {
		return
	}
	into := f.sure
	if how != "" {
		into = f.unsure
	}
	for variable := range from {
		found := change{Name: variable.Name(), File: p.relative(at.Pos()), Line: p.fset.Position(at.Pos()).Line, How: how}
		if old, ok := into[variable]; !ok || found.File < old.File || found.File == old.File && found.Line < old.Line {
			into[variable] = found
		}
	}
}

func (f *flow) object(id *ast.Ident) types.Object {
	if object := f.p.info.Defs[id]; object != nil {
		return object
	}
	return f.p.info.Uses[id]
}

// function is the declared function or method that a call names, or nil.
func (f *flow) function(fun ast.Expr) *types.Func {
	var id *ast.Ident
	switch fun := ast.Unparen(fun).(type) {
	case *ast.Ident:
		id = fun
	case *ast.SelectorExpr:
		id = fun.Sel
	case *ast.IndexExpr:
		return f.function(fun.X)
	case *ast.IndexListExpr:
		return f.function(fun.X)
	default:
		return nil
	}
	function, ok := f.p.info.Uses[id].(*types.Func)
	if !ok {
		return nil
	}
	return function.Origin()
}

// of is what the value of an expression may hold that can be changed through it.
func (f *flow) of(expr ast.Expr) origins {
	t := f.p.info.TypeOf(expr)
	if t == nil || types.Identical(t, errorType) {
		return nil
	}
	if tuple, ok := t.(*types.Tuple); !ok && !shares(t) || ok && tuple.Len() == 0 {
		return nil
	}
	return f.at(expr)
}

// at is the same for the place an expression names, whatever its type.
func (f *flow) at(expr ast.Expr) origins {
	found := origins{}
	add := func(from origins) {
		for variable := range from {
			found[variable] = true
		}
	}
	switch expr := expr.(type) {
	case *ast.Ident:
		object := f.object(expr)
		if variable, ok := object.(*types.Var); ok && f.variables[variable] {
			found[variable] = true
		}
		add(f.held[object])
	case *ast.SelectorExpr:
		if base, ok := expr.X.(*ast.Ident); ok {
			if _, qualified := f.p.info.Uses[base].(*types.PkgName); qualified {
				return f.at(expr.Sel)
			}
		}
		add(f.held[f.p.info.Uses[expr.Sel]])
		add(f.at(expr.X))
	case *ast.ParenExpr:
		return f.at(expr.X)
	case *ast.StarExpr:
		return f.at(expr.X)
	case *ast.UnaryExpr:
		return f.at(expr.X)
	case *ast.IndexExpr:
		return f.at(expr.X)
	case *ast.SliceExpr:
		return f.at(expr.X)
	case *ast.TypeAssertExpr:
		return f.at(expr.X)
	case *ast.CompositeLit:
		for _, element := range expr.Elts {
			if pair, ok := element.(*ast.KeyValueExpr); ok {
				element = pair.Value
				if key, ok := pair.Key.(*ast.Ident); ok {
					if field, ok := f.p.info.Uses[key].(*types.Var); ok && field.IsField() {
						f.bind(field, f.of(element))
					}
				}
			}
			add(f.of(element))
		}
	case *ast.CallExpr:
		if f.p.info.Types[expr.Fun].IsType() && len(expr.Args) == 1 {
			return f.of(expr.Args[0])
		}
		if function := f.function(expr.Fun); function != nil && f.p.funcs[function] != nil {
			return f.held[function]
		}
		for _, argument := range expr.Args {
			add(f.of(argument))
		}
	}
	return found
}

// write is a write to an expression: of a variable itself, or through a reference to its object.
func (f *flow) write(at ast.Node, target ast.Expr) {
	through := false
	for expr := target; ; {
		switch part := expr.(type) {
		case *ast.ParenExpr:
			expr = part.X
		case *ast.StarExpr:
			through, expr = true, part.X
		case *ast.IndexExpr:
			if _, array := f.p.info.TypeOf(part.X).Underlying().(*types.Array); !array {
				through = true
			}
			expr = part.X
		case *ast.SelectorExpr:
			if base, ok := part.X.(*ast.Ident); ok {
				if _, qualified := f.p.info.Uses[base].(*types.PkgName); qualified {
					expr = part.Sel
					continue
				}
			}
			if _, pointer := f.p.info.TypeOf(part.X).Underlying().(*types.Pointer); pointer {
				through = true
			}
			expr = part.X
		case *ast.Ident:
			object := f.object(part)
			if variable, ok := object.(*types.Var); ok && f.variables[variable] {
				f.report(at, origins{variable: true}, "")
			}
			if through {
				f.report(at, f.held[object], "")
			}
			return
		default:
			if through {
				f.report(at, f.at(expr), "")
			}
			return
		}
	}
}

// assign puts what the right side holds in the place that the left side names.
func (f *flow) assign(target ast.Expr, from origins) {
	switch target := ast.Unparen(target).(type) {
	case *ast.Ident:
		f.bind(f.object(target), from)
	case *ast.SelectorExpr:
		f.bind(f.p.info.Uses[target.Sel], from)
	case *ast.IndexExpr:
		f.assign(target.X, from)
	case *ast.StarExpr:
		f.assign(target.X, from)
	}
}

func (f *flow) visit(node ast.Node) {
	switch node := node.(type) {
	case *ast.AssignStmt:
		for i, target := range node.Lhs {
			if node.Tok != token.DEFINE || f.p.info.Defs[identifier(target)] == nil {
				f.write(node, target)
			}
			value := node.Rhs[0]
			if len(node.Rhs) == len(node.Lhs) {
				value = node.Rhs[i]
			}
			// `_` has no type.
			if t := f.p.info.TypeOf(target); t != nil && shares(t) {
				f.assign(target, f.of(value))
			}
		}
	case *ast.ValueSpec:
		for i, name := range node.Names {
			if len(node.Values) == 0 {
				break
			}
			value := node.Values[min(i, len(node.Values)-1)]
			if object := f.p.info.Defs[name]; object != nil && shares(object.Type()) {
				f.bind(object, f.of(value))
			}
		}
	case *ast.IncDecStmt:
		f.write(node, node.X)
	case *ast.RangeStmt:
		for _, part := range []ast.Expr{node.Key, node.Value} {
			if part == nil {
				continue
			}
			if node.Tok != token.DEFINE {
				f.write(node, part)
			}
			if t := f.p.info.TypeOf(part); t != nil && shares(t) {
				f.assign(part, f.at(node.X))
			}
		}
	case *ast.ReturnStmt:
		for around := f.p.parents[node]; around != nil; around = f.p.parents[around] {
			if _, literal := around.(*ast.FuncLit); literal {
				return
			}
			if decl, ok := around.(*ast.FuncDecl); ok {
				for _, result := range node.Results {
					f.bind(f.p.info.Defs[decl.Name], f.of(result))
				}
				return
			}
		}
	case *ast.CallExpr:
		f.call(node)
	}
}

func identifier(expr ast.Expr) *ast.Ident {
	id, _ := expr.(*ast.Ident)
	return id
}

func (f *flow) call(call *ast.CallExpr) {
	info := f.p.info
	if info.Types[call.Fun].IsType() {
		return
	}
	var receiver ast.Expr
	arguments := call.Args
	if selector, ok := ast.Unparen(call.Fun).(*ast.SelectorExpr); ok && info.Selections[selector] != nil {
		switch info.Selections[selector].Kind() {
		case types.MethodVal:
			receiver = selector.X
		case types.MethodExpr:
			// `(*T).m(t, …)` takes its receiver as the first argument.
			if len(arguments) > 0 {
				receiver, arguments = arguments[0], arguments[1:]
			}
		}
	}
	var id *ast.Ident
	switch fun := ast.Unparen(call.Fun).(type) {
	case *ast.Ident:
		id = fun
	case *ast.SelectorExpr:
		id = fun.Sel
	}
	if builtin, ok := info.Uses[id].(*types.Builtin); ok {
		switch builtin.Name() {
		case "delete", "clear", "copy":
			f.report(call, f.at(call.Args[0]), "")
		}
		return
	}
	function := f.function(call.Fun)
	if function != nil && f.p.funcs[function] != nil {
		f.enter(function, receiver, arguments)
		return
	}
	if receiver != nil && function != nil && f.implementations(function, receiver, arguments) {
		return
	}
	name := types.ExprString(call.Fun)
	if receiver != nil && function != nil {
		of := info.TypeOf(receiver)
		if pointer, ok := of.Underlying().(*types.Pointer); ok {
			of = pointer.Elem()
		}
		_, pointerMethod := function.Type().(*types.Signature).Recv().Type().(*types.Pointer)
		reads := readOnlyTypes[types.Unalias(of).String()] && function.Name() != "Longest" ||
			changesNothing[types.Unalias(of).String()] && !pointerMethod || lockTypes[types.Unalias(of).String()]
		if !reads && !types.Identical(of, errorType) && (pointerMethod || shares(of)) {
			f.report(call, f.at(receiver), "is used through the method "+name+", which may change it")
		}
	}
	reading := function != nil && function.Pkg() != nil && readingCalls[function.Pkg().Path()+"."+function.Name()]
	for _, argument := range arguments {
		t := info.TypeOf(argument)
		copies := function != nil && function.Pkg() != nil && function.Pkg().Path() == "maps" && yieldsCopies(function.Name(), t)
		if reading && t != nil && !elementsShare(t) || copies {
			continue
		}
		f.report(call, f.of(argument), "is passed to "+name+", which may change it")
	}
}

var (
	// Standard types whose methods of a value receiver only read.
	changesNothing = words("time.Time")
	// Those whose methods change no value that a target could read.
	lockTypes = words("sync.Mutex sync.RWMutex sync.Once sync.WaitGroup")
)

// implementations follows a call through an interface of the sources into every method of the name
// that could run, and says whether there is one.
func (f *flow) implementations(function *types.Func, receiver ast.Expr, arguments []ast.Expr) bool {
	signature := function.Type().(*types.Signature)
	face, ok := signature.Recv().Type().Underlying().(*types.Interface)
	if !ok || function.Pkg() == nil || f.p.listed[function.Pkg().Path()].Standard {
		return false
	}
	found := false
	for _, method := range f.p.methods[function.Name()] {
		t := method.Type().(*types.Signature).Recv().Type()
		if f.p.funcs[method] != nil && (types.Implements(t, face) || types.Implements(types.NewPointer(t), face)) {
			f.enter(method, receiver, arguments)
			found = true
		}
	}
	return found
}

// enter puts the receiver and the arguments of a call in the parameters of a listed function.
func (f *flow) enter(function *types.Func, receiver ast.Expr, arguments []ast.Expr) {
	signature := function.Type().(*types.Signature)
	if receiver != nil && signature.Recv() != nil && shares(signature.Recv().Type()) {
		f.bind(f.p.info.Defs[receiverName(f.p.funcs[function])], f.at(receiver))
	}
	params := signature.Params()
	for i, argument := range arguments {
		at := i
		if signature.Variadic() {
			at = min(i, params.Len()-1)
		}
		if at >= 0 && at < params.Len() {
			f.bind(params.At(at), f.of(argument))
		}
	}
}

func receiverName(decl *ast.FuncDecl) *ast.Ident {
	if decl.Recv == nil || len(decl.Recv.List) == 0 || len(decl.Recv.List[0].Names) == 0 {
		return nil
	}
	return decl.Recv.List[0].Names[0]
}
