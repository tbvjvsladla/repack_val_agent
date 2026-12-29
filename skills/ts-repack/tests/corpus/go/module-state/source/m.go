package fixture

var calls int

func Tick(n int) int {
	calls++
	return n * 2
}
