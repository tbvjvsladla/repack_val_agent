// Package unit holds originals of the gap tests.
package unit

import (
	"os"

	"unit/other"
)

var count = map[string]int{}

// LogLine appends text to a file.
func LogLine(text string) int {
	file, err := os.OpenFile("gaps.log", os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return -1
	}
	defer file.Close()
	if _, err := file.WriteString(text); err != nil {
		return -1
	}
	return len(text)
}

// LogVia appends through another package.
func LogVia(text string) int {
	other.Append(text)
	return len(text)
}

// Bump counts a name.
func Bump(name string) int {
	count[name]++
	return len(name)
}

// BumpPointer counts through a pointer.
func BumpPointer(name string) int {
	seen := &count
	(*seen)[name]++
	return len(name)
}

// BumpOther counts in another package.
func BumpOther(name string) int {
	other.Table[name]++
	return len(name)
}
