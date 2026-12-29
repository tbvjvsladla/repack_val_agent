package fixture

import "errors"

func Ratio(a, b int) (float64, error) {
	if b == 0 {
		return 0, errors.New("b must not be zero")
	}
	return float64(a) / float64(b), nil
}
