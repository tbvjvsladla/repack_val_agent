package harness

import (
	tsrepackbase64 "encoding/base64"
	tsrepackjson "encoding/json"
	tsrepackfmt "fmt"
	tsrepackmath "math"
	tsrepackbig "math/big"
	tsrepackreflect "reflect"
	tsrepacksort "sort"
	tsrepackstrconv "strconv"
	tsrepackutf8 "unicode/utf8"
	tsrepackunsafe "unsafe"
)

// tsrepackProblem is a value that the declaration or the Go type cannot hold, and where.
type tsrepackProblem struct{ path, reason string }

func (problem *tsrepackProblem) Error() string { return problem.reason }

func tsrepackFail(reason string) error { return &tsrepackProblem{reason: reason} }

func tsrepackAt(step string, err error) error {
	if problem, ok := err.(*tsrepackProblem); ok {
		return &tsrepackProblem{path: step + problem.path, reason: problem.reason}
	}
	return err
}

const tsrepackSafe = 1<<53 - 1

func tsrepackTag(encoded interface{}, tag string) (interface{}, bool) {
	object, ok := encoded.(map[string]interface{})
	if !ok {
		return nil, false
	}
	body, ok := object[tag]
	return body, ok
}

func tsrepackNilable(kind tsrepackreflect.Kind) bool {
	return kind == tsrepackreflect.Ptr || kind == tsrepackreflect.Slice || kind == tsrepackreflect.Map
}

func tsrepackHasNull(decl *tsrepackDecl) bool {
	if decl.Kind == "null" {
		return true
	}
	for _, arm := range decl.AnyOf {
		if tsrepackHasNull(arm) {
			return true
		}
	}
	return false
}

// tsrepackArms lists the members of a union that are not null, `int` ones first.
func tsrepackArms(decl *tsrepackDecl) []*tsrepackDecl {
	var ints, others []*tsrepackDecl
	for _, arm := range decl.AnyOf {
		switch arm.Kind {
		case "union":
			others = append(others, tsrepackArms(arm)...)
		case "int":
			ints = append(ints, arm)
		case "null":
		default:
			others = append(others, arm)
		}
	}
	return append(ints, others...)
}

// tsrepackRange checks a whole number against the declared `min` and `max`.
func tsrepackRange(n *tsrepackbig.Int, decl *tsrepackDecl) error {
	for _, bound := range []struct {
		value interface{}
		sign  int
	}{{decl.Min, -1}, {decl.Max, 1}} {
		if bound.value == nil {
			continue
		}
		limit, ok := new(tsrepackbig.Float).SetString(tsrepackfmt.Sprint(bound.value))
		if !ok {
			return tsrepackFail("the declared bound is not a number")
		}
		if new(tsrepackbig.Float).SetInt(n).Cmp(limit) == bound.sign {
			return tsrepackFail("integer outside the declared min and max")
		}
	}
	return nil
}

// tsrepackSetInt stores a whole number without wrapping it.
func tsrepackSetInt(v tsrepackreflect.Value, n *tsrepackbig.Int) error {
	switch v.Kind() {
	case tsrepackreflect.Int, tsrepackreflect.Int8, tsrepackreflect.Int16, tsrepackreflect.Int32, tsrepackreflect.Int64:
		if !n.IsInt64() || v.OverflowInt(n.Int64()) {
			return tsrepackFail("integer outside the range of " + v.Type().String())
		}
		v.SetInt(n.Int64())
	case tsrepackreflect.Uint, tsrepackreflect.Uint8, tsrepackreflect.Uint16, tsrepackreflect.Uint32, tsrepackreflect.Uint64, tsrepackreflect.Uintptr:
		if !n.IsUint64() || v.OverflowUint(n.Uint64()) {
			return tsrepackFail("integer outside the range of " + v.Type().String())
		}
		v.SetUint(n.Uint64())
	case tsrepackreflect.Float32, tsrepackreflect.Float64:
		x, _ := new(tsrepackbig.Float).SetInt(n).Float64()
		v.SetFloat(x)
	default:
		return tsrepackFail("an integer for a parameter of type " + v.Type().String())
	}
	return nil
}

// tsrepackNumber reads a plain or `$float` number.
func tsrepackNumber(encoded interface{}) (float64, error) {
	text := ""
	if number, ok := encoded.(tsrepackjson.Number); ok {
		text = string(number)
	} else if body, ok := tsrepackTag(encoded, "$float"); ok {
		text, _ = body.(string)
	} else {
		return 0, tsrepackFail("not a number")
	}
	x, err := tsrepackstrconv.ParseFloat(text, 64)
	if err != nil {
		return 0, tsrepackFail("not a number: " + text)
	}
	return x, nil
}

// tsrepackSlice makes a slice whose address no other value of the call shares.
func tsrepackSlice(v tsrepackreflect.Value, length int) {
	capacity := length
	if capacity == 0 {
		capacity = 1
	}
	v.Set(tsrepackreflect.MakeSlice(v.Type(), length, capacity))
}

// tsrepackFieldOf gives a struct field, unexported ones included, of an addressable struct.
func tsrepackFieldOf(v tsrepackreflect.Value, name string) (tsrepackreflect.Value, bool) {
	for i := 0; i < v.NumField(); i++ {
		if v.Type().Field(i).Name == name && name != "_" {
			field := v.Field(i)
			return tsrepackreflect.NewAt(field.Type(), tsrepackunsafe.Pointer(field.UnsafeAddr())).Elem(), true
		}
	}
	return tsrepackreflect.Value{}, false
}

func tsrepackAddressable(v tsrepackreflect.Value) tsrepackreflect.Value {
	if v.CanAddr() {
		return v
	}
	copied := tsrepackreflect.New(v.Type()).Elem()
	copied.Set(v)
	return copied
}

// tsrepackDecode builds the Go value an encoding stands for, in the settable v.
func tsrepackDecode(v tsrepackreflect.Value, encoded interface{}, decl *tsrepackDecl) error {
	if decl.Kind == "union" {
		if encoded == nil && tsrepackHasNull(decl) {
			if !tsrepackNilable(v.Kind()) {
				return tsrepackFail("null for a parameter of type " + v.Type().String())
			}
			v.Set(tsrepackreflect.Zero(v.Type()))
			return nil
		}
		err := tsrepackFail("no union member matches")
		for _, arm := range tsrepackArms(decl) {
			if err = tsrepackDecode(v, encoded, arm); err == nil {
				return nil
			}
		}
		return err
	}
	if decl.Kind == "null" {
		if encoded != nil || !tsrepackNilable(v.Kind()) {
			return tsrepackFail("null for a parameter of type " + v.Type().String())
		}
		v.Set(tsrepackreflect.Zero(v.Type()))
		return nil
	}
	if v.Kind() == tsrepackreflect.Ptr {
		target := tsrepackreflect.New(v.Type().Elem())
		if err := tsrepackDecode(target.Elem(), encoded, decl); err != nil {
			return err
		}
		v.Set(target.Convert(v.Type()))
		return nil
	}
	mismatch := tsrepackFail(tsrepackfmt.Sprintf("the declared %s does not fit %s", decl.Kind, v.Type()))
	switch decl.Kind {
	case "bool":
		value, ok := encoded.(bool)
		if !ok || v.Kind() != tsrepackreflect.Bool {
			return mismatch
		}
		v.SetBool(value)
	case "string":
		if _, lone := tsrepackTag(encoded, "$utf16"); lone {
			return tsrepackFail("a lone surrogate cannot be held in a Go string")
		}
		value, ok := encoded.(string)
		if !ok || v.Kind() != tsrepackreflect.String {
			return mismatch
		}
		v.SetString(value)
	case "literal":
		inner := &tsrepackDecl{Kind: "string"}
		switch decl.Value.(type) {
		case bool:
			inner.Kind = "bool"
		case float64:
			inner.Kind = "float"
		}
		return tsrepackDecode(v, encoded, inner)
	case "int", "bigint":
		text := ""
		if decl.Kind == "bigint" {
			body, _ := tsrepackTag(encoded, "$bigint")
			text, _ = body.(string)
		} else if number, ok := encoded.(tsrepackjson.Number); ok {
			text = string(number)
		}
		n, ok := new(tsrepackbig.Int).SetString(text, 10)
		if !ok {
			return tsrepackFail("not an integer of the declared " + decl.Kind)
		}
		if err := tsrepackRange(n, decl); err != nil {
			return err
		}
		return tsrepackSetInt(v, n)
	case "float":
		x, err := tsrepackNumber(encoded)
		if err != nil {
			return err
		}
		if v.Kind() != tsrepackreflect.Float32 && v.Kind() != tsrepackreflect.Float64 {
			if x != tsrepackmath.Trunc(x) || tsrepackmath.IsInf(x, 0) {
				return mismatch
			}
			n, _ := tsrepackbig.NewFloat(x).Int(nil)
			return tsrepackSetInt(v, n)
		}
		if v.OverflowFloat(x) {
			return tsrepackFail("number outside the range of " + v.Type().String())
		}
		v.SetFloat(x)
	case "bytes":
		body, _ := tsrepackTag(encoded, "$bytes")
		text, ok := body.(string)
		if !ok {
			return mismatch
		}
		raw, err := tsrepackbase64.StdEncoding.DecodeString(text)
		if err != nil {
			return tsrepackFail("not base64")
		}
		// A string that need not be valid UTF-8 is declared as bytes.
		if v.Kind() == tsrepackreflect.String {
			v.SetString(string(raw))
			return nil
		}
		if v.Kind() == tsrepackreflect.Slice {
			tsrepackSlice(v, len(raw))
		} else if v.Kind() != tsrepackreflect.Array || v.Len() != len(raw) {
			return mismatch
		}
		if v.Type().Elem().Kind() != tsrepackreflect.Uint8 {
			return mismatch
		}
		for i, b := range raw {
			v.Index(i).SetUint(uint64(b))
		}
	case "list", "tuple":
		if body, ok := tsrepackTag(encoded, "$tuple"); ok {
			encoded = body
		}
		items, ok := encoded.([]interface{})
		if !ok {
			return mismatch
		}
		if v.Kind() == tsrepackreflect.Slice {
			tsrepackSlice(v, len(items))
		} else if v.Kind() != tsrepackreflect.Array || v.Len() != len(items) {
			return mismatch
		}
		if decl.Kind == "tuple" && len(decl.items) != len(items) {
			return mismatch
		}
		for i, item := range items {
			inner := decl.item
			if decl.Kind == "tuple" {
				inner = decl.items[i]
			}
			if err := tsrepackDecode(v.Index(i), item, inner); err != nil {
				return tsrepackAt(tsrepackfmt.Sprintf("[%d]", i), err)
			}
		}
	case "record":
		body, _ := tsrepackTag(encoded, "$object")
		entries, ok := body.([]interface{})
		if !ok || v.Kind() != tsrepackreflect.Struct {
			return mismatch
		}
		for _, entry := range entries {
			pair, ok := entry.([]interface{})
			if !ok || len(pair) != 2 {
				return mismatch
			}
			name, _ := pair[0].(string)
			var inner *tsrepackDecl
			for _, field := range decl.Fields {
				if field.Name == name {
					inner = field.Type
				}
			}
			field, found := tsrepackFieldOf(v, name)
			if inner == nil || !found {
				return tsrepackAt("."+name, tsrepackFail("no such field in the declaration and the struct"))
			}
			if err := tsrepackDecode(field, pair[1], inner); err != nil {
				return tsrepackAt("."+name, err)
			}
		}
	case "dict":
		body, _ := tsrepackTag(encoded, "$dict")
		entries, ok := body.([]interface{})
		if !ok || v.Kind() != tsrepackreflect.Map {
			return mismatch
		}
		v.Set(tsrepackreflect.MakeMapWithSize(v.Type(), len(entries)))
		for i, entry := range entries {
			pair, ok := entry.([]interface{})
			if !ok || len(pair) != 2 {
				return mismatch
			}
			key := tsrepackreflect.New(v.Type().Key()).Elem()
			if err := tsrepackDecode(key, pair[0], decl.Keys); err != nil {
				return tsrepackAt(tsrepackfmt.Sprintf("[key %d]", i), err)
			}
			value := tsrepackreflect.New(v.Type().Elem()).Elem()
			if err := tsrepackDecode(value, pair[1], decl.Values); err != nil {
				return tsrepackAt(tsrepackfmt.Sprintf("[value %d]", i), err)
			}
			v.SetMapIndex(key, value)
		}
	case "object":
		return tsrepackFail("a Go map has no key order: declare dict")
	default:
		return mismatch
	}
	return nil
}

// tsrepackFloat marks what a JSON number cannot carry, and integral values in a float position.
func tsrepackFloat(x float64, inFloatPosition bool) interface{} {
	text := tsrepackstrconv.FormatFloat(x, 'g', -1, 64)
	switch {
	case tsrepackmath.IsInf(x, 1):
		text = "Infinity"
	case tsrepackmath.IsInf(x, -1):
		text = "-Infinity"
	case x == 0 && tsrepackmath.Signbit(x):
		text = "-0"
	case tsrepackmath.IsNaN(x):
	case x != tsrepackmath.Trunc(x):
		return tsrepackjson.Number(text)
	case tsrepackmath.Abs(x) <= tsrepackSafe && !inFloatPosition:
		return tsrepackjson.Number(tsrepackstrconv.FormatFloat(x, 'f', 0, 64))
	}
	return map[string]interface{}{"$float": text}
}

func tsrepackWhole(v tsrepackreflect.Value) (*tsrepackbig.Int, bool) {
	switch v.Kind() {
	case tsrepackreflect.Int, tsrepackreflect.Int8, tsrepackreflect.Int16, tsrepackreflect.Int32, tsrepackreflect.Int64:
		return tsrepackbig.NewInt(v.Int()), true
	case tsrepackreflect.Uint, tsrepackreflect.Uint8, tsrepackreflect.Uint16, tsrepackreflect.Uint32, tsrepackreflect.Uint64, tsrepackreflect.Uintptr:
		return new(tsrepackbig.Int).SetUint64(v.Uint()), true
	case tsrepackreflect.Float32, tsrepackreflect.Float64:
		x := v.Float()
		if x != tsrepackmath.Trunc(x) || tsrepackmath.IsInf(x, 0) {
			return nil, false
		}
		n, _ := tsrepackbig.NewFloat(x).Int(nil)
		return n, true
	}
	return nil, false
}

// tsrepackEncode writes a Go value along its declaration. `ranged` is false for an argument as a call left
// it: the declared `min` and `max` are those of the inputs.
func tsrepackEncode(v tsrepackreflect.Value, decl *tsrepackDecl, ancestors map[uintptr]bool, ranged bool) (interface{}, error) {
	if tsrepackNilable(v.Kind()) && v.IsNil() && tsrepackHasNull(decl) {
		return nil, nil
	}
	if decl.Kind == "union" {
		// An arm that takes the value within its range comes first, so a value the call did not change is
		// written as it was before.
		if !ranged {
			if value, err := tsrepackEncode(v, decl, ancestors, true); err == nil {
				return value, nil
			}
		}
		err := tsrepackFail("no union member matches")
		for _, arm := range tsrepackArms(decl) {
			var value interface{}
			if value, err = tsrepackEncode(v, arm, ancestors, ranged); err == nil {
				return value, nil
			}
		}
		return nil, err
	}
	switch v.Kind() {
	case tsrepackreflect.Ptr, tsrepackreflect.Map, tsrepackreflect.Slice:
		if v.Kind() == tsrepackreflect.Ptr && v.IsNil() {
			return nil, tsrepackFail("nil pointer; declare a union with null")
		}
		// An empty slice shares its address with others and holds nothing to loop through.
		if v.Kind() != tsrepackreflect.Slice || v.Len() > 0 {
			address := v.Pointer()
			if ancestors[address] {
				return nil, tsrepackFail("circular reference")
			}
			ancestors[address] = true
			defer delete(ancestors, address)
		}
	}
	if v.Kind() == tsrepackreflect.Ptr {
		return tsrepackEncode(v.Elem(), decl, ancestors, ranged)
	}
	mismatch := tsrepackFail(tsrepackfmt.Sprintf("a %s is not the declared %s", v.Type(), decl.Kind))
	switch decl.Kind {
	case "bool":
		if v.Kind() != tsrepackreflect.Bool {
			return nil, mismatch
		}
		return v.Bool(), nil
	case "string":
		if v.Kind() != tsrepackreflect.String {
			return nil, mismatch
		}
		if !tsrepackutf8.ValidString(v.String()) {
			return nil, tsrepackFail("string that is not valid UTF-8")
		}
		return v.String(), nil
	case "int":
		n, ok := tsrepackWhole(v)
		if !ok {
			return nil, tsrepackFail("not an integer")
		}
		if n.CmpAbs(tsrepackbig.NewInt(tsrepackSafe)) > 0 {
			return nil, tsrepackFail("integer outside the safe range; declare bigint")
		}
		if err := tsrepackRange(n, decl); ranged && err != nil {
			return nil, err
		}
		return tsrepackjson.Number(n.String()), nil
	case "bigint":
		n, ok := tsrepackWhole(v)
		if !ok {
			return nil, mismatch
		}
		if err := tsrepackRange(n, decl); ranged && err != nil {
			return nil, err
		}
		return map[string]interface{}{"$bigint": n.String()}, nil
	case "float":
		if v.Kind() == tsrepackreflect.Float32 || v.Kind() == tsrepackreflect.Float64 {
			return tsrepackFloat(v.Float(), true), nil
		}
		n, ok := tsrepackWhole(v)
		if !ok || n.CmpAbs(tsrepackbig.NewInt(tsrepackSafe)) > 0 {
			return nil, mismatch
		}
		return tsrepackFloat(float64(n.Int64()), true), nil
	case "literal":
		var value interface{}
		switch v.Kind() {
		case tsrepackreflect.Bool:
			value = v.Bool()
		case tsrepackreflect.String:
			value = v.String()
		case tsrepackreflect.Float32, tsrepackreflect.Float64:
			value = v.Float()
		default:
			if n, ok := tsrepackWhole(v); ok {
				value, _ = new(tsrepackbig.Float).SetInt(n).Float64()
			}
		}
		if value != decl.Value {
			return nil, tsrepackFail("not the declared literal")
		}
		if x, ok := value.(float64); ok {
			return tsrepackFloat(x, false), nil
		}
		return value, nil
	case "bytes":
		if v.Kind() == tsrepackreflect.String {
			return map[string]interface{}{"$bytes": tsrepackbase64.StdEncoding.EncodeToString([]byte(v.String()))}, nil
		}
		if (v.Kind() != tsrepackreflect.Slice && v.Kind() != tsrepackreflect.Array) || v.Type().Elem().Kind() != tsrepackreflect.Uint8 {
			return nil, mismatch
		}
		raw := make([]byte, v.Len())
		for i := range raw {
			raw[i] = byte(v.Index(i).Uint())
		}
		return map[string]interface{}{"$bytes": tsrepackbase64.StdEncoding.EncodeToString(raw)}, nil
	case "list", "tuple":
		if v.Kind() != tsrepackreflect.Slice && v.Kind() != tsrepackreflect.Array {
			return nil, mismatch
		}
		if decl.Kind == "tuple" && len(decl.items) != v.Len() {
			return nil, mismatch
		}
		items := make([]interface{}, v.Len())
		for i := range items {
			inner := decl.item
			if decl.Kind == "tuple" {
				inner = decl.items[i]
			}
			item, err := tsrepackEncode(v.Index(i), inner, ancestors, ranged)
			if err != nil {
				return nil, tsrepackAt(tsrepackfmt.Sprintf("[%d]", i), err)
			}
			items[i] = item
		}
		if decl.Kind == "tuple" || decl.Tuple {
			return map[string]interface{}{"$tuple": items}, nil
		}
		return items, nil
	case "record":
		if v.Kind() != tsrepackreflect.Struct {
			return nil, mismatch
		}
		return tsrepackEncodeStruct(tsrepackAddressable(v), decl, ancestors, ranged)
	case "dict":
		if v.Kind() != tsrepackreflect.Map {
			return nil, mismatch
		}
		entries, err := tsrepackEntries(v, decl.Keys, ranged)
		if err != nil {
			return nil, err
		}
		pairs := make([]interface{}, len(entries))
		for i, entry := range entries {
			value, err := tsrepackEncode(v.MapIndex(entry.key), decl.Values, ancestors, ranged)
			if err != nil {
				return nil, tsrepackAt("["+entry.text+"]", err)
			}
			pairs[i] = []interface{}{entry.encoded, value}
		}
		return map[string]interface{}{"$dict": pairs}, nil
	case "object":
		return nil, tsrepackFail("a Go map has no key order: declare dict")
	}
	return nil, mismatch
}

func tsrepackEncodeStruct(v tsrepackreflect.Value, decl *tsrepackDecl, ancestors map[uintptr]bool, ranged bool) (interface{}, error) {
	declared := map[string]*tsrepackDecl{}
	for _, field := range decl.Fields {
		declared[field.Name] = field.Type
		if _, ok := tsrepackFieldOf(v, field.Name); !ok && !field.Optional {
			return nil, tsrepackAt("."+field.Name, tsrepackFail("missing field"))
		}
	}
	entries := []interface{}{}
	for i := 0; i < v.NumField(); i++ {
		name := v.Type().Field(i).Name
		if name == "_" {
			continue
		}
		inner, ok := declared[name]
		if !ok {
			return nil, tsrepackAt("."+name, tsrepackFail("field not in the declaration"))
		}
		field, _ := tsrepackFieldOf(v, name)
		value, err := tsrepackEncode(field, inner, ancestors, ranged)
		if err != nil {
			return nil, tsrepackAt("."+name, err)
		}
		entries = append(entries, []interface{}{name, value})
	}
	return map[string]interface{}{"$object": entries}, nil
}

type tsrepackEntry struct {
	key     tsrepackreflect.Value
	encoded interface{}
	text    string
}

// tsrepackEntries lists the keys of a map in one fixed order.
func tsrepackEntries(v tsrepackreflect.Value, decl *tsrepackDecl, ranged bool) ([]tsrepackEntry, error) {
	entries := []tsrepackEntry{}
	for _, key := range v.MapKeys() {
		encoded, err := tsrepackEncode(key, decl, map[uintptr]bool{}, ranged)
		if err != nil {
			return nil, tsrepackAt("[key]", err)
		}
		entries = append(entries, tsrepackEntry{key, encoded, tsrepackText(encoded)})
	}
	tsrepacksort.Slice(entries, func(i, j int) bool { return entries[i].text < entries[j].text })
	return entries, nil
}

// tsrepackKey is what makes two Go values the same object (engine.md 4).
type tsrepackKey struct {
	kind    tsrepackreflect.Kind
	of      tsrepackreflect.Type
	address uintptr
	length  int
}

func tsrepackMutable(decl *tsrepackDecl) bool {
	switch decl.Kind {
	case "list":
		return !decl.Tuple
	case "record", "object", "dict":
		return true
	case "set":
		return !decl.Frozen
	case "bytes":
		return decl.Mutable
	case "union":
		for _, arm := range decl.AnyOf {
			if tsrepackMutable(arm) {
				return true
			}
		}
	}
	return false
}

// tsrepackArm is the union member that can express the value, within its range first.
func tsrepackArm(v tsrepackreflect.Value, decl *tsrepackDecl) *tsrepackDecl {
	if decl.Kind != "union" {
		return decl
	}
	// What a call left in an argument may be outside the range of every member.
	for _, ranged := range []bool{true, false} {
		for _, arm := range tsrepackArms(decl) {
			if _, err := tsrepackEncode(v, arm, map[uintptr]bool{}, ranged); err == nil {
				return tsrepackArm(v, arm)
			}
		}
	}
	return decl
}

// tsrepackChildren visits the parts of a value with their declarations and path steps.
func tsrepackChildren(v tsrepackreflect.Value, decl *tsrepackDecl, visit func(tsrepackreflect.Value, *tsrepackDecl, interface{})) {
	switch {
	case (decl.Kind == "list" || decl.Kind == "tuple") && (v.Kind() == tsrepackreflect.Slice || v.Kind() == tsrepackreflect.Array):
		for i := 0; i < v.Len(); i++ {
			inner := decl.item
			if decl.Kind == "tuple" {
				inner = decl.items[i]
			}
			visit(v.Index(i), inner, i)
		}
	case decl.Kind == "record" && v.Kind() == tsrepackreflect.Struct:
		addressable := tsrepackAddressable(v)
		for _, field := range decl.Fields {
			if value, ok := tsrepackFieldOf(addressable, field.Name); ok {
				visit(value, field.Type, field.Name)
			}
		}
	case decl.Kind == "dict" && v.Kind() == tsrepackreflect.Map:
		entries, err := tsrepackEntries(v, decl.Keys, false)
		if err != nil {
			// The map was encoded before it is walked, so its keys cannot fail now.
			panic(err)
		}
		for _, entry := range entries {
			visit(v.MapIndex(entry.key), decl.Values, map[string]interface{}{"key": entry.encoded})
		}
	}
}

func tsrepackExtend(path []interface{}, step interface{}) []interface{} {
	return append(append([]interface{}{}, path...), step)
}

// tsrepackWalk visits every object of a value: the slices, maps and pointers in changeable places.
// It runs only on values that were encoded before, so it meets no cycle.
func tsrepackWalk(v tsrepackreflect.Value, declared *tsrepackDecl, path []interface{}, visit func(tsrepackKey, []interface{})) {
	decl := tsrepackArm(v, declared)
	if tsrepackNilable(v.Kind()) {
		if v.IsNil() {
			return
		}
		if tsrepackMutable(decl) {
			key := tsrepackKey{kind: v.Kind(), of: v.Type(), address: v.Pointer()}
			if v.Kind() == tsrepackreflect.Slice {
				key.length = v.Len()
			}
			visit(key, path)
		}
	}
	// A pointer and what it points at are one object at one path.
	for v.Kind() == tsrepackreflect.Ptr {
		if v.IsNil() {
			return
		}
		v = v.Elem()
	}
	tsrepackChildren(v, decl, func(child tsrepackreflect.Value, inner *tsrepackDecl, step interface{}) {
		tsrepackWalk(child, inner, tsrepackExtend(path, step), visit)
	})
}

// tsrepackNils visits the places that hold a nil slice or map which the declaration shows as empty.
func tsrepackNils(v tsrepackreflect.Value, declared *tsrepackDecl, path []interface{}, visit func([]interface{})) {
	decl := tsrepackArm(v, declared)
	if (v.Kind() == tsrepackreflect.Slice || v.Kind() == tsrepackreflect.Map) && v.IsNil() {
		if !tsrepackHasNull(declared) && tsrepackMutable(decl) {
			visit(path)
		}
		return
	}
	for v.Kind() == tsrepackreflect.Ptr {
		if v.IsNil() {
			return
		}
		v = v.Elem()
	}
	tsrepackChildren(v, decl, func(child tsrepackreflect.Value, inner *tsrepackDecl, step interface{}) {
		tsrepackNils(child, inner, tsrepackExtend(path, step), visit)
	})
}
