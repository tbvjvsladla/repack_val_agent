//== J13
pub fn checksum_class(code: String) -> Result<i64, String> {
    Ok(code.chars().count() as i64)
}
