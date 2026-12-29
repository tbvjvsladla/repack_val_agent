package fixture

import (
	"os"
	"strconv"
)

func Save(n int) int {
	_ = os.WriteFile(os.DevNull, []byte(strconv.Itoa(n)), 0o600)
	return n
}
