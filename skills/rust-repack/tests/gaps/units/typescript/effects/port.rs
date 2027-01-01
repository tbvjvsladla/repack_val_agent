#![forbid(unsafe_code)]

pub fn log_line(text: String) -> Result<f64, String> {
    use std::io::Write;
    std::fs::OpenOptions::new()
        .append(true)
        .create(true)
        .open("gaps.log")
        .and_then(|mut handle| handle.write_all(text.as_bytes()))
        .map_err(|error| format!("Error: {error}"))?;
    Ok(text.encode_utf16().count() as f64)
}

pub fn log_via(text: String) -> Result<f64, String> {
    use std::io::Write;
    std::fs::OpenOptions::new()
        .append(true)
        .create(true)
        .open("gaps.log")
        .and_then(|mut handle| handle.write_all(text.as_bytes()))
        .map_err(|error| format!("Error: {error}"))?;
    Ok(text.encode_utf16().count() as f64)
}

pub fn bump(name: String) -> Result<f64, String> {
    Ok(name.encode_utf16().count() as f64)
}

pub fn bump_alias(name: String) -> Result<f64, String> {
    Ok(name.encode_utf16().count() as f64)
}

pub fn bump_other(name: String) -> Result<f64, String> {
    Ok(name.encode_utf16().count() as f64)
}
