// Command analyze reports the functions of the listed files of a Go original: their
// declared types, constants, effects and reach (references/engine.md sections 2.2, 7 and 8).
// It reads one request from stdin and writes one report to stdout.
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"go/ast"
	"go/importer"
	"go/parser"
	"go/token"
	"go/types"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
)

type request struct {
	Root  string   `json:"root"`
	Files []string `json:"files"`
}

type packageReport struct {
	Dir        string   `json:"dir"`
	Name       string   `json:"name"`
	ImportPath string   `json:"importPath"`
	TestFiles  []string `json:"testFiles"`
}

type report struct {
	Packages  []packageReport `json:"packages"`
	Functions []function      `json:"functions"`
}

// listed is what `go list` says about one package.
type listed struct {
	Dir          string
	ImportPath   string
	Name         string
	Export       string
	Standard     bool
	GoFiles      []string
	TestGoFiles  []string
	XTestGoFiles []string
	Error        *struct{ Err string }
}

// program holds the packages of the listed files, type-checked from source.
type program struct {
	root   string
	fset   *token.FileSet
	info   *types.Info
	listed map[string]listed
	// local maps the import path of a package with a listed file to its directory.
	local   map[string]string
	checked map[string]*types.Package
	files   map[string][]*ast.File
	// sources are the listed files, by their path relative to root.
	sources map[string]*ast.File
	funcs   map[*types.Func]*ast.FuncDecl
	values  map[types.Object]ast.Expr
	inits   map[string][]*ast.FuncDecl
	gc      types.Importer
}

func goList(dir string) ([]listed, error) {
	command := exec.Command("go", "list", "-e", "-deps", "-export",
		"-json=Dir,ImportPath,Name,Export,Standard,GoFiles,TestGoFiles,XTestGoFiles,Error", ".")
	command.Dir = dir
	var stderr bytes.Buffer
	command.Stderr = &stderr
	output, err := command.Output()
	if err != nil {
		return nil, fmt.Errorf("go list in %s: %w: %s", dir, err, stderr.String())
	}
	var found []listed
	decoder := json.NewDecoder(bytes.NewReader(output))
	for {
		var entry listed
		if err := decoder.Decode(&entry); errors.Is(err, io.EOF) {
			return found, nil
		} else if err != nil {
			return nil, err
		}
		found = append(found, entry)
	}
}

// Import gives a local package as checked from source and any other from its export data.
func (p *program) Import(path string) (*types.Package, error) {
	if _, ok := p.local[path]; ok {
		return p.check(path)
	}
	return p.gc.Import(path)
}

func (p *program) check(path string) (*types.Package, error) {
	if pkg, ok := p.checked[path]; ok {
		return pkg, nil
	}
	entry := p.listed[path]
	for _, name := range entry.GoFiles {
		file, err := parser.ParseFile(p.fset, filepath.Join(entry.Dir, name), nil, parser.SkipObjectResolution)
		if err != nil {
			return nil, err
		}
		p.files[path] = append(p.files[path], file)
	}
	var first error
	config := types.Config{Importer: p, Error: func(err error) {
		if first == nil {
			first = err
		}
	}}
	pkg, _ := config.Check(path, p.fset, p.files[path], p.info)
	if first != nil {
		return nil, first
	}
	p.checked[path] = pkg
	return pkg, nil
}

func (p *program) relative(pos token.Pos) string {
	name, err := filepath.Rel(p.root, p.fset.Position(pos).Filename)
	if err != nil {
		return p.fset.Position(pos).Filename
	}
	return filepath.ToSlash(name)
}

func load(input request) (*program, []packageReport, error) {
	p := &program{
		root: input.Root,
		fset: token.NewFileSet(),
		info: &types.Info{
			Types: map[ast.Expr]types.TypeAndValue{},
			Defs:  map[*ast.Ident]types.Object{},
			Uses:  map[*ast.Ident]types.Object{},
		},
		listed: map[string]listed{}, local: map[string]string{}, checked: map[string]*types.Package{},
		files: map[string][]*ast.File{}, sources: map[string]*ast.File{},
		funcs: map[*types.Func]*ast.FuncDecl{}, values: map[types.Object]ast.Expr{},
		inits: map[string][]*ast.FuncDecl{},
	}
	wanted := map[string]bool{}
	var dirs []string
	for _, file := range input.Files {
		path := filepath.Join(input.Root, file)
		if _, err := os.Stat(path); err != nil {
			return nil, nil, fmt.Errorf("cannot read the source file %s: %w", file, err)
		}
		wanted[path] = true
		if dir := filepath.Dir(path); !contains(dirs, dir) {
			dirs = append(dirs, dir)
		}
	}
	packages := []packageReport{}
	built := map[string]bool{}
	for _, dir := range dirs {
		entries, err := goList(dir)
		if err != nil {
			return nil, nil, err
		}
		for _, entry := range entries {
			p.listed[entry.ImportPath] = entry
			if entry.Dir != dir {
				continue
			}
			if entry.Error != nil {
				return nil, nil, fmt.Errorf("%s: %s", dir, entry.Error.Err)
			}
			p.local[entry.ImportPath] = dir
			for _, name := range entry.GoFiles {
				built[filepath.Join(dir, name)] = true
			}
			tests := append(append([]string{}, entry.TestGoFiles...), entry.XTestGoFiles...)
			packages = append(packages, packageReport{Dir: dir, Name: entry.Name, ImportPath: entry.ImportPath, TestFiles: tests})
		}
	}
	for path := range wanted {
		if !built[path] {
			return nil, nil, fmt.Errorf("%s is not a file of a Go package build (test files, cgo and excluded build tags are not supported)", path)
		}
	}
	p.gc = importer.ForCompiler(p.fset, "gc", func(path string) (io.ReadCloser, error) {
		return os.Open(p.listed[path].Export)
	})
	for _, pkg := range packages {
		if _, err := p.check(pkg.ImportPath); err != nil {
			return nil, nil, err
		}
		p.index(pkg.ImportPath, wanted)
	}
	return p, packages, nil
}

// index records where the functions and package variables of the listed files are declared.
func (p *program) index(path string, wanted map[string]bool) {
	for _, file := range p.files[path] {
		name := p.fset.Position(file.Package).Filename
		if !wanted[name] {
			continue
		}
		p.sources[p.relative(file.Package)] = file
		for _, declaration := range file.Decls {
			switch declaration := declaration.(type) {
			case *ast.FuncDecl:
				if declaration.Recv == nil && declaration.Name.Name == "init" {
					p.inits[path] = append(p.inits[path], declaration)
				} else if object, ok := p.info.Defs[declaration.Name].(*types.Func); ok {
					p.funcs[object] = declaration
				}
			case *ast.GenDecl:
				for _, spec := range declaration.Specs {
					value, ok := spec.(*ast.ValueSpec)
					if !ok || declaration.Tok != token.VAR {
						continue
					}
					for i, id := range value.Names {
						if object := p.info.Defs[id]; object != nil && len(value.Values) > 0 {
							if i >= len(value.Values) {
								i = 0
							}
							p.values[object] = value.Values[i]
						}
					}
				}
			}
		}
	}
}

func contains(list []string, item string) bool {
	for _, entry := range list {
		if entry == item {
			return true
		}
	}
	return false
}

func run() error {
	var input request
	if err := json.NewDecoder(os.Stdin).Decode(&input); err != nil {
		return err
	}
	p, packages, err := load(input)
	if err != nil {
		return err
	}
	result := report{Packages: packages, Functions: []function{}}
	files := make([]string, 0, len(p.sources))
	for name := range p.sources {
		files = append(files, name)
	}
	sort.Strings(files)
	for _, name := range files {
		for _, declaration := range p.sources[name].Decls {
			decl, ok := declaration.(*ast.FuncDecl)
			if !ok || decl.Name.Name == "_" || (decl.Recv == nil && (decl.Name.Name == "init" || decl.Name.Name == "main")) {
				continue
			}
			result.Functions = append(result.Functions, p.describe(decl))
		}
	}
	return json.NewEncoder(os.Stdout).Encode(result)
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
