//== J08
pub fn text_length(text: String) -> Result<i64, String> {
    Ok(text.chars().count() as i64)
}
//== J18 stdout
pub fn shout(name: String, stdout: &mut String) -> Result<i64, String> {
    let _ = &stdout;
    Ok(name.len() as i64)
}
//== J18 stderr
pub fn warn(name: String) -> Result<i64, String> {
    Ok(name.len() as i64)
}
