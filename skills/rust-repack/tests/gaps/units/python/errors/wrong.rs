//== J19 args
pub fn check_key(key: String) -> Result<i64, String> {
    if key.is_empty() {
        return Err("ValueError: ('empty key', 7)".to_owned());
    }
    Ok(key.chars().count() as i64)
}
//== J19 attribute
