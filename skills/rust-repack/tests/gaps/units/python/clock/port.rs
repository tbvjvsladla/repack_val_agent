#![forbid(unsafe_code)]


pub fn stamp(name: String) -> Result<String, String> {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|error| format!("OSError: {error}"))?
        .as_nanos();
    Ok(format!("{name}@{nanos}"))
}
