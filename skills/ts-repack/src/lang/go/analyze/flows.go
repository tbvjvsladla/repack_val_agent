// Where a value of one type becomes a value of another. A value of a local type that becomes a value of
// an interface can be called by code that the source does not name, so every place of assignability of
// the Go specification is judged here and only here (references/engine.md section 8.1).
package main

import (
	"go/ast"
	"go/token"
	"go/types"
	"slices"
	"strings"
)

// Methods a standard package may call on a value without the source naming them.
var hiddenMethods = strings.Fields(`String Error Format GoString Is As Unwrap
	MarshalJSON MarshalJSONTo UnmarshalJSONFrom MarshalText MarshalXML MarshalXMLAttr MarshalBinary
	UnmarshalJSON UnmarshalText UnmarshalXML UnmarshalXMLAttr UnmarshalBinary
	AppendText AppendBinary IsZero Scan Value GobEncode GobDecode
	WriteTo ReadFrom WriteString ReadByte ReadRune`)

// core is the type that the operations on a value of t see: for a type parameter that of its
// constraint, when the constraint names one.
func core(t types.Type) types.Type {
	if t == nil {
		return nil
	}
	param, ok := types.Unalias(t).(*types.TypeParam)
	if !ok {
		return t.Underlying()
	}
	constraint, ok := param.Constraint().Underlying().(*types.Interface)
	if !ok {
		return t.Underlying()
	}
	for i := 0; i < constraint.NumEmbeddeds(); i++ {
		switch embedded := constraint.EmbeddedType(i).(type) {
		case *types.Union:
			return embedded.Term(0).Type().Underlying()
		default:
			if !types.IsInterface(embedded) {
				return embedded.Underlying()
			}
		}
	}
	return t.Underlying()
}

func elementOf(t types.Type) types.Type {
	switch u := core(t).(type) {
	case *types.Slice:
		return u.Elem()
	case *types.Array:
		return u.Elem()
	case *types.Chan:
		return u.Elem()
	case *types.Map:
		return u.Elem()
	case *types.Pointer:
		return elementOf(u.Elem())
	}
	return nil
}

// flows follows the value of expr into the place that the node around it puts it in.
func (w *walker) flows(expr ast.Expr) {
	info := w.p.info
	from := info.TypeOf(expr)
	if from == nil || info.Types[expr].IsType() {
		return
	}
	switch parent := w.p.parents[expr].(type) {
	case *ast.AssignStmt:
		if parent.Tok != token.ASSIGN && parent.Tok != token.DEFINE {
			return
		}
		for i, value := range parent.Rhs {
			if value == expr {
				w.spread(from, i, len(parent.Lhs), func(at int) types.Type { return info.TypeOf(parent.Lhs[at]) })
			}
		}
	case *ast.ValueSpec:
		if parent.Type == nil {
			return
		}
		for i, value := range parent.Values {
			if value == expr {
				w.spread(from, i, len(parent.Names), func(int) types.Type { return info.TypeOf(parent.Type) })
			}
		}
	case *ast.ReturnStmt:
		signature := w.p.enclosing(parent)
		if signature == nil {
			return
		}
		results := signature.Results()
		for i, value := range parent.Results {
			if value == expr {
				w.spread(from, i, results.Len(), func(at int) types.Type { return results.At(at).Type() })
			}
		}
	case *ast.CallExpr:
		w.passed(parent, expr, from)
	case *ast.CompositeLit:
		for i, element := range parent.Elts {
			if element != expr {
				continue
			}
			t := info.TypeOf(parent)
			// An elided `&T` in a list of pointers.
			if pointer, ok := core(t).(*types.Pointer); ok {
				t = pointer.Elem()
			}
			if fields, ok := core(t).(*types.Struct); ok {
				if i < fields.NumFields() {
					w.assign(from, fields.Field(i).Type())
				}
			} else {
				w.assign(from, elementOf(t))
			}
		}
	case *ast.KeyValueExpr:
		w.keyed(parent, expr, from)
	case *ast.SendStmt:
		if parent.Value == expr {
			w.assign(from, elementOf(info.TypeOf(parent.Chan)))
		}
	case *ast.IndexExpr:
		if table, ok := core(info.TypeOf(parent.X)).(*types.Map); ok && parent.Index == expr {
			w.assign(from, table.Key())
		}
	case *ast.BinaryExpr:
		if parent.Op == token.EQL || parent.Op == token.NEQ {
			other := parent.X
			if other == expr {
				other = parent.Y
			}
			w.assign(from, info.TypeOf(other))
		}
	case *ast.CaseClause:
		// The clause sits in the block of its switch.
		if choice, ok := w.p.parents[w.p.parents[parent]].(*ast.SwitchStmt); ok && choice.Tag != nil {
			w.assign(from, info.TypeOf(choice.Tag))
			w.assign(info.TypeOf(choice.Tag), from)
		}
	}
}

// spread assigns the i-th value, or each of the values of one call that gives several.
func (w *walker) spread(from types.Type, i, places int, at func(int) types.Type) {
	if several, ok := from.(*types.Tuple); ok {
		for j := 0; j < several.Len() && j < places; j++ {
			w.assign(several.At(j).Type(), at(j))
		}
		return
	}
	if i < places {
		w.assign(from, at(i))
	}
}

// passed is an argument of a call, a builtin's too, or the operand of a conversion.
func (w *walker) passed(call *ast.CallExpr, expr ast.Expr, from types.Type) {
	if call.Fun == expr {
		return
	}
	if w.p.info.Types[call.Fun].IsType() {
		w.assign(from, w.p.info.TypeOf(call.Fun))
		return
	}
	signature, ok := core(w.p.info.TypeOf(call.Fun)).(*types.Signature)
	if !ok {
		return
	}
	params := signature.Params()
	param := func(i int) types.Type {
		switch {
		case signature.Variadic() && !call.Ellipsis.IsValid() && i >= params.Len()-1:
			return elementOf(params.At(params.Len() - 1).Type())
		case i < params.Len():
			return params.At(i).Type()
		}
		return nil
	}
	for i, argument := range call.Args {
		if argument != expr {
			continue
		}
		if several, ok := from.(*types.Tuple); ok {
			for j := 0; j < several.Len(); j++ {
				w.assign(several.At(j).Type(), param(j))
			}
		} else {
			w.assign(from, param(i))
		}
	}
}

// keyed is a key or a value of a composite literal that names its place.
func (w *walker) keyed(pair *ast.KeyValueExpr, expr ast.Expr, from types.Type) {
	literal, ok := w.p.parents[pair].(*ast.CompositeLit)
	if !ok {
		return
	}
	t := w.p.info.TypeOf(literal)
	if pointer, ok := core(t).(*types.Pointer); ok {
		t = pointer.Elem()
	}
	switch u := core(t).(type) {
	case *types.Struct:
		name, ok := pair.Key.(*ast.Ident)
		if !ok || pair.Value != expr {
			return
		}
		for i := 0; i < u.NumFields(); i++ {
			if u.Field(i).Name() == name.Name {
				w.assign(from, u.Field(i).Type())
			}
		}
	case *types.Map:
		if pair.Key == expr {
			w.assign(from, u.Key())
		} else {
			w.assign(from, u.Elem())
		}
	default:
		if pair.Value == expr {
			w.assign(from, elementOf(t))
		}
	}
}

// ranged is a `range` that assigns to variables declared before it.
func (w *walker) ranged(loop *ast.RangeStmt) {
	if loop.Tok != token.ASSIGN {
		return
	}
	var key, value types.Type
	switch u := core(w.p.info.TypeOf(loop.X)).(type) {
	case *types.Map:
		key, value = u.Key(), u.Elem()
	case *types.Chan:
		key = u.Elem()
	case *types.Signature:
		if u.Params().Len() != 1 {
			return
		}
		if yield, ok := core(u.Params().At(0).Type()).(*types.Signature); ok {
			if yield.Params().Len() > 0 {
				key = yield.Params().At(0).Type()
			}
			if yield.Params().Len() > 1 {
				value = yield.Params().At(1).Type()
			}
		}
	default:
		value = elementOf(u)
	}
	if loop.Key != nil {
		w.assign(key, w.p.info.TypeOf(loop.Key))
	}
	if loop.Value != nil {
		w.assign(value, w.p.info.TypeOf(loop.Value))
	}
}

// enclosing is the signature of the function or literal whose `return` this is.
func (p *program) enclosing(node ast.Node) *types.Signature {
	for ; node != nil; node = p.parents[node] {
		switch function := node.(type) {
		case *ast.FuncLit:
			signature, _ := p.info.TypeOf(function).(*types.Signature)
			return signature
		case *ast.FuncDecl:
			if object, ok := p.info.Defs[function.Name].(*types.Func); ok {
				return object.Type().(*types.Signature)
			}
			return nil
		}
	}
	return nil
}

// localFace says whether t is an interface with methods that the sources declare by a name: what
// calls its values is read where it is called.
func (w *walker) localFace(t types.Type) bool {
	named, ok := types.Unalias(t).(*types.Named)
	if !ok || named.Obj().Pkg() == nil || w.p.listed[named.Obj().Pkg().Path()].Standard {
		return false
	}
	face, ok := named.Underlying().(*types.Interface)
	return ok && !face.Empty()
}

// assign follows what a value of type from can run once it is a value of type to.
func (w *walker) assign(from, to types.Type) {
	if from == nil || to == nil {
		return
	}
	if _, param := types.Unalias(to).(*types.TypeParam); param {
		return
	}
	face, ok := to.Underlying().(*types.Interface)
	if !ok {
		return
	}
	_, param := types.Unalias(from).(*types.TypeParam)
	if types.IsInterface(from) && !param {
		// The types it holds were followed where they became an interface. A standard one that
		// it now fits may call methods of them that were not.
		if !types.Identical(from, to) {
			w.received(to)
		}
		return
	}
	if w.localFace(to) {
		return
	}
	w.mention(from)
	w.hidden(from, append(methodsOf(face), hiddenMethods...), w.p.readerOf(to), map[types.Type]bool{})
}

// received is a value that code now sees as a standard interface with methods.
func (w *walker) received(t types.Type) {
	if face, ok := t.Underlying().(*types.Interface); ok && !face.Empty() && !w.localFace(t) {
		w.hidden(t, hiddenMethods, w.p.readerOf(t), map[types.Type]bool{})
	}
}

// readerOf is the standard package that declares t, or "".
func (p *program) readerOf(t types.Type) string {
	if named, ok := types.Unalias(t).(*types.Named); ok {
		if pkg := named.Obj().Pkg(); pkg != nil && p.listed[pkg.Path()].Standard {
			return pkg.Path()
		}
	}
	return ""
}

// sink is a value of an interface type in the hands of code that calls methods by their names. The
// names are a sorted set: following a sink meets its own interface again where a type that implements it
// holds one, and the walk ends only if that is then the same sink.
type sink struct {
	face          types.Type
	names, reader string
	initializing  bool
	probing       bool
}

func (w *walker) sink(face types.Type, names []string, reader string) {
	all := append(methodsOf(face), names...)
	slices.Sort(all)
	found := sink{face, strings.Join(slices.Compact(all), " "), reader, w.initializing, w.probing}
	if !w.sunk[found] {
		w.sunk[found] = true
		w.sinks = append(w.sinks, found)
	}
}

// resolve follows the methods of every type that appears in the walked code and that a sink can hold.
func (w *walker) resolve() {
	for i := 0; i < len(w.sinks); i++ {
		next := w.sinks[i]
		w.initializing, w.probing = next.initializing, next.probing
		face, ok := next.face.Underlying().(*types.Interface)
		_, param := types.Unalias(next.face).(*types.TypeParam)
		for j := 0; j < len(w.appearing); j++ {
			held := w.appearing[j]
			if types.IsInterface(held) {
				continue
			}
			// What a constraint admits is not told apart.
			if ok && !param && !types.Implements(held, face) && !types.Implements(types.NewPointer(held), face) {
				continue
			}
			w.hidden(held, strings.Fields(next.names), next.reader, map[types.Type]bool{})
		}
	}
}

// appear notes the local types that the walked code names or makes values of.
func (w *walker) appear(t types.Type) {
	if t == nil || w.appeared[t] {
		return
	}
	w.appeared[t] = true
	switch u := t.(type) {
	case *types.Named:
		if pkg := u.Obj().Pkg(); pkg != nil && !w.p.listed[pkg.Path()].Standard {
			w.appearing = append(w.appearing, u)
			w.appear(u.Underlying())
		}
		for i := 0; i < u.TypeArgs().Len(); i++ {
			w.appear(u.TypeArgs().At(i))
		}
	case *types.Alias:
		w.appear(types.Unalias(u))
	case *types.Pointer:
		w.appear(u.Elem())
	case *types.Slice:
		w.appear(u.Elem())
	case *types.Array:
		w.appear(u.Elem())
	case *types.Chan:
		w.appear(u.Elem())
	case *types.Map:
		w.appear(u.Key())
		w.appear(u.Elem())
	case *types.Struct:
		for i := 0; i < u.NumFields(); i++ {
			w.appear(u.Field(i).Type())
		}
	case *types.Tuple:
		for i := 0; i < u.Len(); i++ {
			w.appear(u.At(i).Type())
		}
	}
}
