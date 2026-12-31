//go:build !linux || mips || mipsle || mips64 || mips64le

package main

import (
	"os"
	"os/exec"
)

func kernelABI() (int, error) { return 0, nil }

// run has nothing to limit the program with.
func run(_ int, _ string, program []string) error {
	command := exec.Command(program[0], program[1:]...)
	command.Stdin, command.Stdout, command.Stderr = os.Stdin, os.Stdout, os.Stderr
	if err := command.Run(); err != nil {
		return err
	}
	os.Exit(0)
	return nil
}
