#![forbid(unsafe_code)]

pub fn check_code(text: String) -> Result<f64, String> {
    if text.contains(' ') {
        return Err("Error: blank in text".to_owned());
    }
    Ok(text.encode_utf16().count() as f64)
}

pub fn check_cause(text: String) -> Result<f64, String> {
    if text.contains(' ') {
        return Err("Error: blank in text".to_owned());
    }
    Ok(text.encode_utf16().count() as f64)
}
