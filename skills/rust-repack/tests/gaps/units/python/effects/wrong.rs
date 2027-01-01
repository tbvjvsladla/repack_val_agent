//== J16 direct
pub fn log_line(text: String) -> Result<i64, String> {
    Ok(text.chars().count() as i64)
}
//== J16 through-other-file
pub fn log_via(text: String) -> Result<i64, String> {
    Ok(text.chars().count() as i64)
}
//== J17 direct
pub fn bump(name: String) -> Result<i64, String> {
    Ok(name.chars().count() as i64)
}
//== J17 through-alias
pub fn bump_alias(name: String) -> Result<i64, String> {
    Ok(name.chars().count() as i64)
}
//== J17 other-module
pub fn bump_other(name: String) -> Result<i64, String> {
    Ok(name.chars().count() as i64)
}
