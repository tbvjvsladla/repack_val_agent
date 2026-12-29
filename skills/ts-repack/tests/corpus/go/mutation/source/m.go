package fixture

import "sort"

func SortInPlace(xs []int) int {
	sort.Ints(xs)
	return len(xs)
}
