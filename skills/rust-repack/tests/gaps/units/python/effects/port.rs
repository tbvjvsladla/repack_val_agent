#![forbid(unsafe_code)]

pub fn log_line(text: String) -> Result<i64, String> {
    use std::io::Write;
    std::fs::OpenOptions::new()
        .append(true)
        .create(true)
        .open("gaps.log")
        .and_then(|mut handle| handle.write_all(text.as_bytes()))
        .map_err(|error| format!("OSError: {error}"))?;
    Ok(text.chars().count() as i64)
}

pub fn log_via(text: String) -> Result<i64, String> {
    use std::io::Write;
    std::fs::OpenOptions::new()
        .append(true)
        .create(true)
        .open("gaps.log")
        .and_then(|mut handle| handle.write_all(text.as_bytes()))
        .map_err(|error| format!("OSError: {error}"))?;
    Ok(text.chars().count() as i64)
}

pub fn bump_alias(name: String) -> Result<i64, String> {
    Ok(name.chars().count() as i64)
}

pub fn bump_other(name: String) -> Result<i64, String> {
    Ok(name.chars().count() as i64)
}
