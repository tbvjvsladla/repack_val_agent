// Package other is used by unit.
package other

import "os"

// Table is shared state.
var Table = map[string]int{}

// Append appends line to a file.
func Append(line string) {
	file, err := os.OpenFile("gaps.log", os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	defer file.Close()
	_, _ = file.WriteString(line)
}
