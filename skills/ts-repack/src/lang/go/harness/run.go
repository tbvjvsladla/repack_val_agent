// The harness that is compiled into the package of the targets (references/engine.md
// sections 2.3, 4 and 7). `go test -overlay` adds it to the module of the targets as a package of
// its own, so that no name of that module can shadow one used here; the source folder is not
// written. The package of the targets gets one test file, which hands the targets to `Target`.
package harness

import (
	tsrepackjson "encoding/json"
	tsrepackfmt "fmt"
	tsrepackio "io"
	tsrepackos "os"
	tsrepackreflect "reflect"
	tsrepackdebug "runtime/debug"
	tsrepackstrconv "strconv"
	tsrepacksyscall "syscall"
	tsrepacktesting "testing"
	tsrepackutf8 "unicode/utf8"
)

var tsrepackTargets = map[string]interface{}{}

// Target makes a function of the package under test callable by its name.
func Target(name string, function interface{}) { tsrepackTargets[name] = function }

type tsrepackDecl struct {
	Kind    string                  `json:"kind"`
	Min     interface{}             `json:"min"`
	Max     interface{}             `json:"max"`
	Tuple   bool                    `json:"tuple"`
	Mutable bool                    `json:"mutable"`
	Frozen  bool                    `json:"frozen"`
	Value   interface{}             `json:"value"`
	Items   tsrepackjson.RawMessage `json:"items"`
	Fields  []tsrepackField         `json:"fields"`
	Keys    *tsrepackDecl           `json:"keys"`
	Values  *tsrepackDecl           `json:"values"`
	AnyOf   []*tsrepackDecl         `json:"anyOf"`

	item  *tsrepackDecl
	items []*tsrepackDecl
}

type tsrepackField struct {
	Name     string        `json:"name"`
	Type     *tsrepackDecl `json:"type"`
	Optional bool          `json:"optional"`
}

type tsrepackTarget struct {
	Params  []*tsrepackDecl `json:"params"`
	Returns *tsrepackDecl   `json:"returns"`
}

type tsrepackCall struct {
	ID     string        `json:"id"`
	Target string        `json:"target"`
	Args   []interface{} `json:"args"`
}

type tsrepackRequest struct {
	Targets map[string]*tsrepackTarget `json:"targets"`
	Calls   []tsrepackCall             `json:"calls"`
}

// tsrepackPrepare reads `items`, which is one declaration for a list and several for a tuple.
func tsrepackPrepare(decl *tsrepackDecl) error {
	if decl == nil {
		return nil
	}
	if number, ok := decl.Value.(tsrepackjson.Number); ok {
		value, err := number.Float64()
		if err != nil {
			return err
		}
		decl.Value = value
	}
	if len(decl.Items) > 0 {
		var err error
		if decl.Kind == "tuple" {
			err = tsrepackjson.Unmarshal(decl.Items, &decl.items)
		} else {
			err = tsrepackjson.Unmarshal(decl.Items, &decl.item)
		}
		if err != nil {
			return err
		}
	}
	inner := append([]*tsrepackDecl{decl.item, decl.Keys, decl.Values}, decl.items...)
	inner = append(inner, decl.AnyOf...)
	for _, field := range decl.Fields {
		inner = append(inner, field.Type)
	}
	for _, next := range inner {
		if err := tsrepackPrepare(next); err != nil {
			return err
		}
	}
	return nil
}

// tsrepackCapture points fd 1 and 2 at files for the time of one call.
type tsrepackCapture struct {
	files [2]*tsrepackos.File
	saved [2]int
}

func tsrepackStartCapture() (*tsrepackCapture, error) {
	capture := &tsrepackCapture{}
	for i := range capture.files {
		file, err := tsrepackos.CreateTemp("", "capture-")
		if err != nil {
			return nil, err
		}
		capture.files[i] = file
		if capture.saved[i], err = tsrepacksyscall.Dup(i + 1); err != nil {
			return nil, err
		}
		// A process the original starts must not hold the pipes of the recorder.
		tsrepacksyscall.CloseOnExec(capture.saved[i])
		if err := tsrepacksyscall.Dup3(int(file.Fd()), i+1, 0); err != nil {
			return nil, err
		}
	}
	return capture, nil
}

func (capture *tsrepackCapture) stop() ([2][]byte, error) {
	var written [2][]byte
	for i, file := range capture.files {
		if err := tsrepacksyscall.Dup3(capture.saved[i], i+1, 0); err != nil {
			return written, err
		}
		if err := tsrepacksyscall.Close(capture.saved[i]); err != nil {
			return written, err
		}
		if _, err := file.Seek(0, tsrepackio.SeekStart); err != nil {
			return written, err
		}
		bytes, err := tsrepackio.ReadAll(file)
		if err != nil {
			return written, err
		}
		written[i] = bytes
		if err := file.Close(); err != nil {
			return written, err
		}
		if err := tsrepackos.Remove(file.Name()); err != nil {
			return written, err
		}
	}
	return written, nil
}

type tsrepackOutcome struct {
	results []tsrepackreflect.Value
	failed  error
	message string
	panic   *string
}

// tsrepackInvoke calls the function; a panic becomes part of the outcome.
func tsrepackInvoke(function tsrepackreflect.Value, args []tsrepackreflect.Value) (outcome tsrepackOutcome) {
	defer func() {
		if value := recover(); value != nil {
			message := tsrepackfmt.Sprint(value)
			outcome = tsrepackOutcome{panic: &message}
		}
	}()
	results := function.Call(args)
	signature := function.Type()
	last := signature.NumOut() - 1
	if last >= 0 && signature.Out(last) == tsrepackreflect.TypeOf((*error)(nil)).Elem() {
		if err, ok := results[last].Interface().(error); ok {
			outcome.failed = err
			outcome.message = err.Error()
		}
		results = results[:last]
	}
	outcome.results = results
	return outcome
}

func tsrepackUnsupported(path string, err error) map[string]interface{} {
	if at, ok := err.(*tsrepackProblem); ok {
		path += at.path
	}
	return map[string]interface{}{"ok": false, "unsupported": path + ": " + err.Error()}
}

func tsrepackEncodeArgs(args []tsrepackreflect.Value, decls []*tsrepackDecl, ranged bool) ([]interface{}, map[string]interface{}) {
	encoded := make([]interface{}, len(args))
	for i, arg := range args {
		value, err := tsrepackEncode(arg, decls[i], map[uintptr]bool{}, ranged)
		if err != nil {
			return nil, tsrepackUnsupported(tsrepackfmt.Sprintf("args[%d]", i), err)
		}
		encoded[i] = value
	}
	return encoded, nil
}

func tsrepackValue(results []tsrepackreflect.Value, decl *tsrepackDecl) (interface{}, error) {
	switch len(results) {
	case 0:
		if decl.Kind != "undefined" {
			return nil, tsrepackFail("the function returns nothing; declare undefined")
		}
		return map[string]interface{}{"$undefined": true}, nil
	case 1:
		return tsrepackEncode(results[0], decl, map[uintptr]bool{}, true)
	}
	if decl.Kind != "tuple" || len(decl.items) != len(results) {
		return nil, tsrepackFail(tsrepackfmt.Sprintf("the function returns %d values; declare a tuple of them", len(results)))
	}
	items := make([]interface{}, len(results))
	for i, result := range results {
		value, err := tsrepackEncode(result, decl.items[i], map[uintptr]bool{}, true)
		if err != nil {
			return nil, tsrepackAt(tsrepackfmt.Sprintf("[%d]", i), err)
		}
		items[i] = value
	}
	return map[string]interface{}{"$tuple": items}, nil
}

func tsrepackObserve(function tsrepackreflect.Value, target *tsrepackTarget, call tsrepackCall) (map[string]interface{}, error) {
	signature := function.Type()
	if len(call.Args) != signature.NumIn() || len(target.Params) != signature.NumIn() {
		return tsrepackUnsupported("args", tsrepackFail("the number of parameters differs from the function")), nil
	}
	args := make([]tsrepackreflect.Value, len(call.Args))
	for i, encoded := range call.Args {
		arg := tsrepackreflect.New(signature.In(i)).Elem()
		if err := tsrepackDecode(arg, encoded, target.Params[i]); err != nil {
			return tsrepackUnsupported(tsrepackfmt.Sprintf("args[%d]", i), err), nil
		}
		args[i] = arg
	}
	before, failure := tsrepackEncodeArgs(args, target.Params, true)
	if failure != nil {
		return failure, nil
	}
	objects := map[tsrepackKey][]interface{}{}
	at := map[string]tsrepackKey{}
	for i, arg := range args {
		tsrepackWalk(arg, target.Params[i], []interface{}{"args", i}, func(key tsrepackKey, path []interface{}) {
			at[tsrepackText(path)] = key
			if _, ok := objects[key]; !ok {
				objects[key] = path
			}
		})
	}
	capture, err := tsrepackStartCapture()
	if err != nil {
		return nil, err
	}
	outcome := tsrepackInvoke(function, args)
	written, err := capture.stop()
	if err != nil {
		return nil, err
	}

	observation := map[string]interface{}{"ok": outcome.failed == nil && outcome.panic == nil}
	switch {
	case outcome.panic != nil:
		if !tsrepackutf8.ValidString(*outcome.panic) {
			return tsrepackUnsupported("error.message", tsrepackFail("not valid UTF-8")), nil
		}
		observation["error"] = map[string]interface{}{"kind": "panic", "message": *outcome.panic}
	case outcome.failed != nil:
		if !tsrepackutf8.ValidString(outcome.message) {
			return tsrepackUnsupported("error.message", tsrepackFail("not valid UTF-8")), nil
		}
		raised := map[string]interface{}{"kind": "error", "message": outcome.message}
		for _, result := range outcome.results {
			if result.IsZero() {
				continue
			}
			partial, err := tsrepackValue(outcome.results, target.Returns)
			if err != nil {
				return tsrepackUnsupported("error.partial", err), nil
			}
			raised["partial"] = partial
			break
		}
		observation["error"] = raised
	default:
		value, err := tsrepackValue(outcome.results, target.Returns)
		if err != nil {
			return tsrepackUnsupported("value", err), nil
		}
		observation["value"] = value
	}
	after, failure := tsrepackEncodeArgs(args, target.Params, false)
	if failure != nil {
		return failure, nil
	}
	if tsrepackText(after) != tsrepackText(before) {
		observation["argsAfter"] = after
	}

	identity := []interface{}{}
	present := map[string]bool{}
	for i, arg := range args {
		tsrepackWalk(arg, target.Params[i], []interface{}{"args", i}, func(key tsrepackKey, path []interface{}) {
			text := tsrepackText(path)
			present[text] = true
			if was, ok := at[text]; ok && was == key {
				return
			}
			identity = append(identity, []interface{}{path, objects[key]})
		})
	}
	// A slice or map that became nil was replaced by a new, empty one.
	for i, arg := range args {
		tsrepackNils(arg, target.Params[i], []interface{}{"args", i}, func(path []interface{}) {
			if _, ok := at[tsrepackText(path)]; ok && !present[tsrepackText(path)] {
				identity = append(identity, []interface{}{path, nil})
			}
		})
	}
	if outcome.failed == nil && outcome.panic == nil {
		returned := func(value tsrepackreflect.Value, decl *tsrepackDecl, root []interface{}) {
			tsrepackWalk(value, decl, root, func(key tsrepackKey, path []interface{}) {
				if origin, ok := objects[key]; ok {
					identity = append(identity, []interface{}{path, origin})
				}
			})
		}
		if len(outcome.results) == 1 {
			returned(outcome.results[0], target.Returns, []interface{}{"value"})
		} else {
			for i, result := range outcome.results {
				returned(result, target.Returns.items[i], []interface{}{"value", i})
			}
		}
	}
	if len(identity) > 0 {
		observation["identity"] = identity
	}
	for i, name := range []string{"stdout", "stderr"} {
		if len(written[i]) > 0 {
			observation[name] = written[i]
		}
	}
	return observation, nil
}

func tsrepackText(value interface{}) string {
	bytes, err := tsrepackjson.Marshal(value)
	if err != nil {
		panic(err)
	}
	return string(bytes)
}

// tsrepackBind makes this process die with the recorder that started it.
func tsrepackBind() error {
	if _, _, errno := tsrepacksyscall.RawSyscall(tsrepacksyscall.SYS_PRCTL, tsrepacksyscall.PR_SET_PDEATHSIG, uintptr(tsrepacksyscall.SIGKILL), 0); errno != 0 {
		return errno
	}
	// The recorder may have died before that took effect.
	if parent := tsrepackstrconv.Itoa(tsrepacksyscall.Getppid()); parent != tsrepackos.Getenv("TSREPACK_PARENT") {
		return tsrepackfmt.Errorf("the recorder is gone")
	}
	return nil
}

func tsrepackServe() error {
	if err := tsrepackBind(); err != nil {
		return err
	}
	// The standard error of a call is captured; why the process died has to reach the recorder.
	if err := tsrepackdebug.SetCrashOutput(tsrepackos.Stderr, tsrepackdebug.CrashOptions{}); err != nil {
		return err
	}
	input, err := tsrepackos.Open(tsrepackos.Getenv("TSREPACK_REQUEST"))
	if err != nil {
		return err
	}
	var request tsrepackRequest
	decoder := tsrepackjson.NewDecoder(input)
	decoder.UseNumber()
	if err := decoder.Decode(&request); err != nil {
		return err
	}
	if err := input.Close(); err != nil {
		return err
	}
	for _, target := range request.Targets {
		for _, decl := range append([]*tsrepackDecl{target.Returns}, target.Params...) {
			if err := tsrepackPrepare(decl); err != nil {
				return err
			}
		}
	}
	output, err := tsrepackos.OpenFile(tsrepackos.Getenv("TSREPACK_RESULTS"), tsrepackos.O_APPEND|tsrepackos.O_WRONLY, 0)
	if err != nil {
		return err
	}
	for _, name := range []string{"TSREPACK_PARENT", "TSREPACK_REQUEST", "TSREPACK_RESULTS"} {
		if err := tsrepackos.Unsetenv(name); err != nil {
			return err
		}
	}
	// One unbuffered write per line: what was written survives the death of the process.
	write := func(line interface{}) error {
		_, err := output.WriteString(tsrepackText(line) + "\n")
		return err
	}
	if err := write(map[string]interface{}{"ready": true}); err != nil {
		return err
	}
	for _, call := range request.Calls {
		function := tsrepackreflect.ValueOf(tsrepackTargets[call.Target])
		observation, err := tsrepackObserve(function, request.Targets[call.Target], call)
		if err != nil {
			return err
		}
		if err := write(map[string]interface{}{"id": call.ID, "observation": observation}); err != nil {
			return err
		}
	}
	return output.Close()
}

// Run serves the calls of the recorder.
func Run(t *tsrepacktesting.T) {
	if err := tsrepackServe(); err != nil {
		t.Fatal(err)
	}
}
