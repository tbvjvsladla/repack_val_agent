// The names a standard package may call on a value it was handed, read from its sources
// (references/engine.md section 8.1).
package main

import (
	"go/ast"
	"go/parser"
	"go/token"
	"path/filepath"
	"slices"
)

// standardNames are the method names of the interfaces written in a standard package and in those it
// imports, in function bodies too.
func (p *program) standardNames(path string) []string {
	if found, ok := p.reachable[path]; ok {
		return found
	}
	var names []string
	seen := map[string]bool{}
	var follow func(path string)
	follow = func(path string) {
		entry, ok := p.listed[path]
		if !ok || !entry.Standard || seen[path] {
			return
		}
		seen[path] = true
		names = append(names, p.declaredNames(entry)...)
		for _, imported := range entry.Imports {
			follow(imported)
		}
	}
	follow(path)
	slices.Sort(names)
	p.reachable[path] = slices.Compact(names)
	return p.reachable[path]
}

// declaredNames are the method names of the interfaces written in one package.
func (p *program) declaredNames(entry listed) []string {
	if found, ok := p.declared[entry.ImportPath]; ok {
		return found
	}
	names := []string{}
	for _, file := range entry.GoFiles {
		parsed, err := parser.ParseFile(token.NewFileSet(), filepath.Join(entry.Dir, file), nil, parser.SkipObjectResolution)
		if err != nil {
			p.failed = err
			return nil
		}
		ast.Inspect(parsed, func(node ast.Node) bool {
			if face, ok := node.(*ast.InterfaceType); ok {
				names = append(names, implementable(face)...)
			}
			return true
		})
	}
	p.declared[entry.ImportPath] = names
	return names
}

// implementable are the method names an interface writes down, or none when one of them is not
// exported: no type outside its package can have that one.
func implementable(face *ast.InterfaceType) []string {
	var names []string
	for _, field := range face.Methods.List {
		for _, name := range field.Names {
			if !name.IsExported() {
				return nil
			}
			names = append(names, name.Name)
		}
	}
	return names
}
