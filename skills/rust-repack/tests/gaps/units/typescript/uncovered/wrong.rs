//== J13
pub fn checksum_class(code: String) -> Result<f64, String> {
    Ok(code.encode_utf16().count() as f64)
}
