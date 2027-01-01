#![forbid(unsafe_code)]


pub fn total(text: String) -> Result<f64, String> {
    Ok(text.encode_utf16().count() as f64 * 3.0 + 1.0)
}
