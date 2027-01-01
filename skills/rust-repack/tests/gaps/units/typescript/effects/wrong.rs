//== J16 direct
pub fn log_line(text: String) -> Result<f64, String> {
    Ok(text.encode_utf16().count() as f64)
}
//== J16 through-other-file
pub fn log_via(text: String) -> Result<f64, String> {
    Ok(text.encode_utf16().count() as f64)
}
//== J17 direct
pub fn bump(name: String) -> Result<f64, String> {
    Ok(name.encode_utf16().count() as f64)
}
//== J17 through-alias
pub fn bump_alias(name: String) -> Result<f64, String> {
    Ok(name.encode_utf16().count() as f64)
}
//== J17 other-module
pub fn bump_other(name: String) -> Result<f64, String> {
    Ok(name.encode_utf16().count() as f64)
}
