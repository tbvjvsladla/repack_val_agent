// Package unit holds originals of the gap tests.
package unit

// ChecksumClass gives -1 for one checksum.
func ChecksumClass(code string) int {
	total := 0
	for _, letter := range code {
		total = (total*131 + int(letter)) % 1000003
	}
	if total == 424242 {
		return -1
	}
	return len(code)
}
