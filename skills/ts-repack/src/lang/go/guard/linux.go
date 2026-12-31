//go:build linux && !mips && !mipsle && !mips64 && !mips64le

package main

import (
	"os"
	"os/exec"
	"runtime"
	"syscall"
	"unsafe"
)

// The numbers and flags of linux/landlock.h; the standard library does not name them.
const (
	sysCreateRuleset = 444
	sysAddRule       = 445
	sysRestrictSelf  = 446
	versionFlag      = 1
	pathBeneath      = 1
	setNoNewPrivs    = 38
	openPath         = 0x200000

	writeFile  = 1 << 1
	removeDir  = 1 << 4
	removeFile = 1 << 5
	makeAll    = 0x7f << 6 // char, dir, reg, sock, fifo, block, sym
	refer      = 1 << 13   // ABI 2: link or rename into another folder
	truncate   = 1 << 14   // ABI 3
	ioctlDev   = 1 << 15   // ABI 5

	bindAndConnectTCP = 1<<0 | 1<<1 // ABI 4
	scopeAll          = 1<<0 | 1<<1 // ABI 6: abstract unix sockets, signals
)

type rulesetAttr struct{ fs, net, scoped uint64 }

// pathAttr is packed in the kernel; the fields have the same places in this struct.
type pathAttr struct {
	allowed uint64
	parent  int32
}

// Main runs on the first thread of the process: Landlock and Pdeathsig are about one thread, and
// this one becomes the program.
func init() { runtime.LockOSThread() }

// kernelABI is 0 where Landlock cannot be used: a kernel without it, or a seccomp profile of a
// container that refuses the call it does not know.
func kernelABI() (int, error) {
	version, _, errno := syscall.Syscall(sysCreateRuleset, 0, 0, versionFlag)
	switch errno {
	case 0:
		return int(version), nil
	case syscall.ENOSYS, syscall.EOPNOTSUPP, syscall.EPERM:
		return 0, nil
	}
	return 0, os.NewSyscallError("landlock_create_ruleset", errno)
}

// run limits this thread as far as the ABI can and replaces the process by the program.
func run(abi int, folder string, program []string) error {
	path, err := exec.LookPath(program[0])
	if err != nil {
		return err
	}
	if abi > 0 {
		if err := restrict(abi, folder); err != nil {
			return err
		}
	}
	return os.NewSyscallError("exec "+path, syscall.Exec(path, program, os.Environ()))
}

func restrict(abi int, folder string) error {
	ruleset := rulesetAttr{fs: writeFile | removeDir | removeFile | makeAll}
	// A rule about a file that is not a folder takes only the rights a file has.
	onFile := uint64(writeFile)
	if abi >= 2 {
		ruleset.fs |= refer
	}
	if abi >= 3 {
		ruleset.fs |= truncate
		onFile |= truncate
	}
	if abi >= 4 {
		ruleset.net = bindAndConnectTCP
	}
	if abi >= 5 {
		ruleset.fs |= ioctlDev
		onFile |= ioctlDev
	}
	if abi >= 6 {
		ruleset.scoped = scopeAll
	}
	created, _, errno := syscall.Syscall(sysCreateRuleset, uintptr(unsafe.Pointer(&ruleset)), unsafe.Sizeof(ruleset), 0)
	if errno != 0 {
		return os.NewSyscallError("landlock_create_ruleset", errno)
	}
	for path, allowed := range map[string]uint64{folder: ruleset.fs, os.DevNull: onFile} {
		opened, err := syscall.Open(path, openPath|syscall.O_CLOEXEC, 0)
		if err != nil {
			return &os.PathError{Op: "open", Path: path, Err: err}
		}
		rule := pathAttr{allowed, int32(opened)}
		if _, _, errno := syscall.Syscall6(sysAddRule, created, pathBeneath, uintptr(unsafe.Pointer(&rule)), 0, 0, 0); errno != 0 {
			return os.NewSyscallError("landlock_add_rule "+path, errno)
		}
		if err := syscall.Close(opened); err != nil {
			return &os.PathError{Op: "close", Path: path, Err: err}
		}
	}
	if _, _, errno := syscall.Syscall(syscall.SYS_PRCTL, setNoNewPrivs, 1, 0); errno != 0 {
		return os.NewSyscallError("prctl(PR_SET_NO_NEW_PRIVS)", errno)
	}
	if _, _, errno := syscall.Syscall(sysRestrictSelf, created, 0, 0); errno != 0 {
		return os.NewSyscallError("landlock_restrict_self", errno)
	}
	return syscall.Close(int(created))
}
