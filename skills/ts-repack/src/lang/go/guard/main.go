// The guard of a Go original (references/engine.md section 8.3). It limits itself with Landlock and
// then becomes the program it is given, so that the limits hold before the first `init` of the
// original runs and in every process the original starts.
//
//	guard [-abi N] probe                      prints the Landlock ABI of the kernel, 0 without one
//	guard [-abi N] run <folder> <program>...  runs the program; it may write in the folder only
//
// -abi lowers the ABI the guard believes in; only the tests of the engine pass it.
package main

import (
	"flag"
	"fmt"
	"os"
)

func fail(err error) {
	fmt.Fprintln(os.Stderr, "ts-repack guard: cannot protect the files from the original:", err)
	os.Exit(2)
}

func main() {
	ceiling := flag.Int("abi", -1, "the highest Landlock ABI to use")
	flag.Parse()
	abi, err := kernelABI()
	if err != nil {
		fail(err)
	}
	if *ceiling >= 0 {
		abi = min(abi, *ceiling)
	}
	switch args := flag.Args(); {
	case len(args) == 1 && args[0] == "probe":
		fmt.Println(abi)
	case len(args) >= 3 && args[0] == "run":
		fail(run(abi, args[1], args[2:]))
	default:
		fail(fmt.Errorf("wrong arguments %q", args))
	}
}
