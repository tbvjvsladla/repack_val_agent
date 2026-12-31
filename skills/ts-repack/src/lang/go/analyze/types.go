package main

import (
	"go/ast"
	"go/types"
	"strconv"
)

type typeDecl map[string]interface{}

type param struct {
	Name string   `json:"name"`
	Type typeDecl `json:"type"`
}

type function struct {
	Name        string        `json:"name"`
	File        string        `json:"file"`
	Line        int           `json:"line"`
	Params      []param       `json:"params"`
	Returns     typeDecl      `json:"returns"`
	Constants   []interface{} `json:"constants"`
	Computed    []interface{} `json:"computed"`
	Unsupported *string       `json:"unsupported"`
	Effects     []effect      `json:"effects"`
	Reach       []span        `json:"reach"`
	// Changes are where other functions change a package variable that this one reads.
	Changes []change `json:"changes"`
}

type change struct {
	Name string `json:"name"`
	File string `json:"file"`
	Line int    `json:"line"`
	// How says what the place does when the change is not sure.
	How string `json:"how,omitempty"`
}

var sized = map[types.BasicKind][2]int64{
	types.Int8:   {-1 << 7, 1<<7 - 1},
	types.Int16:  {-1 << 15, 1<<15 - 1},
	types.Int32:  {-1 << 31, 1<<31 - 1},
	types.Uint8:  {0, 1<<8 - 1},
	types.Uint16: {0, 1<<16 - 1},
	types.Uint32: {0, 1<<32 - 1},
}

// declOf maps a Go type to a declaration, or says why it has none.
func (p *program) declOf(t types.Type, seen map[types.Type]bool) (typeDecl, string) {
	if seen[t] {
		return nil, "recursive type " + t.String()
	}
	seen[t] = true
	defer delete(seen, t)
	switch u := t.Underlying().(type) {
	case *types.Basic:
		return basicDecl(u)
	case *types.Slice:
		if isByte(u.Elem()) {
			return typeDecl{"kind": "bytes", "mutable": true}, ""
		}
		items, reason := p.declOf(u.Elem(), seen)
		return typeDecl{"kind": "list", "items": items}, reason
	case *types.Array:
		if u.Len() > 1024 {
			return nil, "array longer than 1024"
		}
		item, reason := p.declOf(u.Elem(), seen)
		items := make([]typeDecl, u.Len())
		for i := range items {
			items[i] = item
		}
		return typeDecl{"kind": "tuple", "items": items}, reason
	case *types.Map:
		if !isKey(u.Key()) {
			return nil, "map key of type " + u.Key().String()
		}
		keys, reason := p.declOf(u.Key(), seen)
		if reason != "" {
			return nil, reason
		}
		values, reason := p.declOf(u.Elem(), seen)
		return typeDecl{"kind": "dict", "keys": keys, "values": values, "ordered": false}, reason
	case *types.Struct:
		return p.structDecl(t, u, seen)
	case *types.Pointer:
		inner, reason := p.declOf(u.Elem(), seen)
		if reason != "" {
			return nil, reason
		}
		if inner["kind"] == "union" {
			return nil, "pointer to a pointer"
		}
		return typeDecl{"kind": "union", "anyOf": []typeDecl{inner, {"kind": "null"}}}, ""
	case *types.Signature:
		return nil, "func value"
	case *types.Chan:
		return nil, "chan value"
	case *types.Interface:
		return nil, "interface value"
	}
	return nil, "type " + t.String()
}

func (p *program) structDecl(t types.Type, u *types.Struct, seen map[types.Type]bool) (typeDecl, string) {
	if named, ok := types.Unalias(t).(*types.Named); ok {
		if pkg := named.Obj().Pkg(); pkg != nil && p.listed[pkg.Path()].Standard {
			return nil, "struct of the standard library " + t.String()
		}
	}
	fields := []typeDecl{}
	for i := 0; i < u.NumFields(); i++ {
		field := u.Field(i)
		if field.Name() == "_" {
			continue
		}
		decl, reason := p.declOf(field.Type(), seen)
		if reason != "" {
			return nil, reason
		}
		fields = append(fields, typeDecl{"name": field.Name(), "type": decl})
	}
	return typeDecl{"kind": "record", "fields": fields}, ""
}

func basicDecl(u *types.Basic) (typeDecl, string) {
	if limits, ok := sized[u.Kind()]; ok {
		return typeDecl{"kind": "int", "min": limits[0], "max": limits[1]}, ""
	}
	switch u.Kind() {
	case types.Bool:
		return typeDecl{"kind": "bool"}, ""
	case types.String:
		return typeDecl{"kind": "string"}, ""
	case types.Float32, types.Float64:
		return typeDecl{"kind": "float"}, ""
	case types.Int, types.Int64:
		return typeDecl{"kind": "int"}, ""
	case types.Uint, types.Uint64, types.Uintptr:
		return typeDecl{"kind": "int", "min": 0}, ""
	}
	return nil, "type " + u.Name()
}

func isByte(t types.Type) bool {
	basic, ok := t.Underlying().(*types.Basic)
	return ok && basic.Kind() == types.Uint8
}

func isKey(t types.Type) bool {
	switch u := t.Underlying().(type) {
	case *types.Basic:
		return u.Info()&(types.IsBoolean|types.IsString|types.IsInteger) != 0
	case *types.Array:
		return isKey(u.Elem())
	}
	return false
}

var errorType = types.Universe.Lookup("error").Type()

// signature fills the declared types of a function and returns why it cannot be ported.
func (p *program) signature(decl *ast.FuncDecl, out *function) string {
	object, ok := p.info.Defs[decl.Name].(*types.Func)
	if !ok {
		return "not a function"
	}
	signature := object.Type().(*types.Signature)
	reason := ""
	note := func(text string) {
		if reason == "" {
			reason = text
		}
	}
	if signature.Recv() != nil {
		note("method")
	}
	if signature.TypeParams().Len() > 0 {
		note("generic function")
	}
	if signature.Variadic() {
		note("variadic parameter")
	}
	for i := 0; i < signature.Params().Len(); i++ {
		variable := signature.Params().At(i)
		name := variable.Name()
		if name == "" || name == "_" {
			name = "p" + strconv.Itoa(i)
		}
		kind, why := p.declOf(variable.Type(), map[types.Type]bool{})
		if why != "" {
			note("parameter " + name + ": " + why)
			kind = nil
		}
		out.Params = append(out.Params, param{Name: name, Type: kind})
	}
	count := signature.Results().Len()
	if count > 0 && types.Identical(signature.Results().At(count-1).Type(), errorType) {
		count--
	}
	items := []typeDecl{}
	for i := 0; i < count; i++ {
		kind, why := p.declOf(signature.Results().At(i).Type(), map[types.Type]bool{})
		if why != "" {
			note("result: " + why)
			return reason
		}
		items = append(items, kind)
	}
	switch len(items) {
	case 0:
		out.Returns = typeDecl{"kind": "undefined"}
	case 1:
		out.Returns = items[0]
	default:
		out.Returns = typeDecl{"kind": "tuple", "items": items}
	}
	return reason
}

func (p *program) describe(decl *ast.FuncDecl) function {
	name := decl.Name.Name
	if decl.Recv != nil {
		name = types.ExprString(decl.Recv.List[0].Type) + "." + name
	}
	out := function{Name: name, File: p.relative(decl.Pos()), Line: p.fset.Position(decl.Pos()).Line, Params: []param{}}
	if reason := p.signature(decl, &out); reason != "" {
		out.Unsupported = &reason
	}
	p.follow(decl, &out)
	return out
}
