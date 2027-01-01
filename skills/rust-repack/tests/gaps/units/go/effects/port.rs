#![forbid(unsafe_code)]

pub fn log_line(text: String) -> Result<i64, String> {
    use std::io::Write;
    let written = std::fs::OpenOptions::new()
        .append(true)
        .create(true)
        .open("gaps.log")
        .and_then(|mut handle| handle.write_all(text.as_bytes()));
    Ok(if written.is_ok() { text.len() as i64 } else { -1 })
}

pub fn log_via(text: String) -> Result<i64, String> {
    use std::io::Write;
    let written = std::fs::OpenOptions::new()
        .append(true)
        .create(true)
        .open("gaps.log")
        .and_then(|mut handle| handle.write_all(text.as_bytes()));
    Ok(if written.is_ok() { text.len() as i64 } else { -1 })
}

pub fn bump(name: String) -> Result<i64, String> {
    Ok(name.len() as i64)
}

pub fn bump_pointer(name: String) -> Result<i64, String> {
    Ok(name.len() as i64)
}

pub fn bump_other(name: String) -> Result<i64, String> {
    Ok(name.len() as i64)
}
