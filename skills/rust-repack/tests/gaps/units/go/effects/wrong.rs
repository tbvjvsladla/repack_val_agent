//== J16 direct
pub fn log_line(text: String) -> Result<i64, String> {
    Ok(text.len() as i64)
}
//== J16 through-other-file
pub fn log_via(text: String) -> Result<i64, String> {
    Ok(text.len() as i64)
}
//== J17 direct
pub fn bump(name: String) -> Result<i64, String> {
    Ok(name.len() as i64)
}
//== J17 through-pointer
pub fn bump_pointer(name: String) -> Result<i64, String> {
    Ok(name.len() as i64)
}
//== J17 other-package
pub fn bump_other(name: String) -> Result<i64, String> {
    Ok(name.len() as i64)
}
