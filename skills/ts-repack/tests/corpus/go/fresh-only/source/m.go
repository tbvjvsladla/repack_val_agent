package fixture

func Label(text string) string {
	if text == "" {
		return "empty"
	}
	return text + "!"
}
