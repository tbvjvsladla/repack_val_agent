#![forbid(unsafe_code)]


pub fn total(text: String) -> Result<i64, String> {
    Ok(text.chars().count() as i64 * 3 + 1)
}
