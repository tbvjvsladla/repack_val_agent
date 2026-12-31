// Package unit holds the originals of the gap tests.
package unit

import "errors"

// Mark appends "!" to every item in place.
func Mark(items []string) int {
	for index := range items {
		items[index] += "!"
	}
	return len(items)
}

// CheckedDiv divides num by den.
func CheckedDiv(num float64, den float64) (float64, error) {
	if den == 0 {
		return 0, errors.New("division by zero!")
	}
	return num / den, nil
}

// CircleArea approximates the area of a circle.
func CircleArea(radius float64) float64 {
	return radius * radius * 2.5
}

// Negate flips the sign.
func Negate(value float64) float64 {
	return -value
}
