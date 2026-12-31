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
	"go/constant"
	"go/importer"
	"go/parser"
	"go/token"
	"go/types"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"syscall"
	"time"
)

type request struct {
	Root  string   `json:"root"`
	Files []string `json:"files"`
	// TimeoutMs is how long the analysis may take once the packages are listed.
	TimeoutMs int64 `json:"timeoutMs"`
}

// limit ends the analyzer when what follows takes longer than this. `go list` is not counted: it may
// first have to build the packages that the sources import.
func limit(ms int64) {
	expire := func() {
		fmt.Fprintf(os.Stderr, "reading the Go source did not finish within %d ms\n", ms)
		os.Exit(2)
	}
	if ms <= 0 {
		expire()
	}
	time.AfterFunc(time.Duration(ms)*time.Millisecond, expire)
}

type packageReport struct {
	Dir        string   `json:"dir"`
	Name       string   `json:"name"`
	ImportPath string   `json:"importPath"`
	TestFiles  []string `json:"testFiles"`
	ModuleDir  string   `json:"moduleDir"`
	ModulePath string   `json:"modulePath"`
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
	Imports      []string
	Error        *struct{ Err string }
	Module       *struct{ Path, Dir string }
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
	// assigned is how variables are written; nil until it is first asked for.
	assigned map[types.Object]*assignment
	// numbers are the values of the expressions of numbers computed so far.
	numbers map[ast.Expr]constant.Value
	parents map[ast.Node]ast.Node
	// methods are the declared methods outside the standard library, by name.
	methods map[string][]*types.Func
	// exported are the names of those that are exported.
	exported []string
	// startup are the init functions and the initializers that run code, of every package that
	// is not of the standard library.
	startup []ast.Node
	// uses are the places that name an object; nil until it is first asked for.
	uses map[types.Object][]*ast.Ident
	// flagged are the package variables that hold a command line flag, and registrations the
	// names of the calls that bind them.
	flagged       map[types.Object]bool
	registrations map[*ast.Ident]bool
	// stray says that code `flag` runs later may write where no name tells; sourced, pointed and
	// parameters are what `given` found.
	stray      bool
	sourced    map[types.Object][]ast.Expr
	pointed    map[types.Object]bool
	parameters map[types.Object]place
	// receivers are the methods by their receivers, registered the values whose methods `flag` calls,
	// and written what flag code writes through references that more than one variable may hold.
	receivers  map[types.Object]*types.Func
	registered map[*types.Func][]ast.Expr
	written    []through
	// faced are the names of the methods called of interfaces of the program; nil until first asked for.
	faced map[string]bool
	// soles are the answers about variables that one holder alone has, until a registration adds one.
	soles map[types.Object]bool
	// tainted are the package variables that some use may change.
	tainted map[*types.Var]bool
	gc      types.Importer
	// declared and reachable keep the names read from the standard packages, of one and of one with
	// its imports; failed is why one of them could not be read.
	declared  map[string][]string
	reachable map[string][]string
	failed    error
}

func goList(dir string) ([]listed, error) {
	command := exec.Command("go", "list", "-e", "-deps", "-export",
		"-json=Dir,ImportPath,Name,Export,Standard,GoFiles,TestGoFiles,XTestGoFiles,Imports,Error,Module", ".")
	command.Dir = dir
	// It dies with the analyzer, which dies with the engine.
	command.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL}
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

// Import gives a package of the standard library from its export data and any other as checked
// from source, so that every package sees the same types of the others.
func (p *program) Import(path string) (*types.Package, error) {
	if entry, ok := p.listed[path]; ok && !entry.Standard && path != "C" {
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
			Types:     map[ast.Expr]types.TypeAndValue{},
			Defs:      map[*ast.Ident]types.Object{},
			Uses:      map[*ast.Ident]types.Object{},
			Instances: map[*ast.Ident]types.Instance{},

			Selections: map[*ast.SelectorExpr]*types.Selection{},
		},
		listed: map[string]listed{}, local: map[string]string{}, checked: map[string]*types.Package{},
		files: map[string][]*ast.File{}, sources: map[string]*ast.File{},
		funcs: map[*types.Func]*ast.FuncDecl{}, values: map[types.Object]ast.Expr{},
		parents: map[ast.Node]ast.Node{}, flagged: map[types.Object]bool{}, registrations: map[*ast.Ident]bool{}, registered: map[*types.Func][]ast.Expr{}, methods: map[string][]*types.Func{}, tainted: map[*types.Var]bool{},
		declared: map[string][]string{}, reachable: map[string][]string{},
		numbers: map[ast.Expr]constant.Value{},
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
			found := packageReport{Dir: dir, Name: entry.Name, ImportPath: entry.ImportPath, TestFiles: tests}
			if entry.Module == nil {
				return nil, nil, fmt.Errorf("%s is not in a Go module", dir)
			}
			found.ModuleDir, found.ModulePath = entry.Module.Dir, entry.Module.Path
			packages = append(packages, found)
		}
	}
	for path := range wanted {
		if !built[path] {
			return nil, nil, fmt.Errorf("%s is not a file of a Go package build (test files, cgo and excluded build tags are not supported)", path)
		}
	}
	limit(input.TimeoutMs)
	p.gc = importer.ForCompiler(p.fset, "gc", func(path string) (io.ReadCloser, error) {
		return os.Open(p.listed[path].Export)
	})
	for _, pkg := range packages {
		if _, err := p.check(pkg.ImportPath); err != nil {
			return nil, nil, err
		}
	}
	p.index(wanted)
	return p, packages, nil
}

// index records what is declared in every package checked from source.
func (p *program) index(wanted map[string]bool) {
	paths := make([]string, 0, len(p.files))
	for path := range p.files {
		paths = append(paths, path)
	}
	sort.Strings(paths)
	var files []*ast.File
	for _, path := range paths {
		for _, file := range p.files[path] {
			files = append(files, file)
			if wanted[p.fset.Position(file.Package).Filename] {
				p.sources[p.relative(file.Package)] = file
			}
		}
	}
	for _, file := range files {
		var stack []ast.Node
		ast.Inspect(file, func(node ast.Node) bool {
			if node == nil {
				stack = stack[:len(stack)-1]
				return false
			}
			if len(stack) > 0 {
				p.parents[node] = stack[len(stack)-1]
			}
			stack = append(stack, node)
			return true
		})
		for _, declaration := range file.Decls {
			p.declaration(declaration)
		}
	}
	for name := range p.methods {
		if token.IsExported(name) {
			p.exported = append(p.exported, name)
		}
	}
	sort.Strings(p.exported)
	for id, object := range p.info.Uses {
		variable, ok := object.(*types.Var)
		if !ok || variable.IsField() || variable.Pkg() == nil || variable.Parent() != variable.Pkg().Scope() ||
			p.listed[variable.Pkg().Path()].Standard {
			continue
		}
		if what, _ := p.use(id, variable); what != "" {
			p.tainted[variable] = true
		}
	}
	p.flags(files)
}

func (p *program) declaration(declaration ast.Decl) {
	switch declaration := declaration.(type) {
	case *ast.FuncDecl:
		if declaration.Recv == nil && declaration.Name.Name == "init" {
			p.startup = append(p.startup, declaration)
		} else if object, ok := p.info.Defs[declaration.Name].(*types.Func); ok {
			p.funcs[object] = declaration
			if declaration.Recv != nil {
				p.methods[object.Name()] = append(p.methods[object.Name()], object)
			}
		}
	case *ast.GenDecl:
		for _, spec := range declaration.Specs {
			value, ok := spec.(*ast.ValueSpec)
			if !ok || declaration.Tok != token.VAR {
				continue
			}
			for _, initializer := range value.Values {
				if !p.static(initializer) {
					p.startup = append(p.startup, initializer)
				}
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

func (p *program) isSource(pos token.Pos) bool { return p.sources[p.relative(pos)] != nil }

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
	if p.failed != nil {
		return p.failed
	}
	return json.NewEncoder(os.Stdout).Encode(result)
}

func main() {
	// The thread that starts a process has to live as long as it: Pdeathsig is about the thread.
	runtime.LockOSThread()
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
