// Package unit holds originals of the gap tests.
package unit

import (
	"fmt"
	"os"
)

// TextLength is the length of text in bytes.
func TextLength(text string) int {
	return len(text)
}

// Shout prints the name.
func Shout(name string) int {
	fmt.Println("name:", name)
	return len(name)
}

// Warn prints the name to standard error.
func Warn(name string) int {
	fmt.Fprintln(os.Stderr, "warning:", name)
	return len(name)
}
