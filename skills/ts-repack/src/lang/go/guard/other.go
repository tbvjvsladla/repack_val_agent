//go:build !linux || mips || mipsle || mips64 || mips64le

package main

import (
	"os"
	"os/exec"
	"syscall"
)

func kernelABI() (int, error) { return 0, nil }

// run has nothing to limit the program with. It still becomes the program, whose parent has to stay
// the one that started the guard.
func run(_ int, _ string, program []string) error {
	path, err := exec.LookPath(program[0])
	if err != nil {
		return err
	}
	return os.NewSyscallError("exec "+path, syscall.Exec(path, program, os.Environ()))
}
