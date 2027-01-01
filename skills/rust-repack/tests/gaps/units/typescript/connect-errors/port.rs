#![forbid(unsafe_code)]

pub fn first(text: String) -> Result<String, String> {
    if text.is_empty() {
        return Err("empty input".to_owned());
    }
    Ok(text.split(',').next().unwrap_or("").to_owned())
}

pub fn check_name(name: String) -> Result<String, String> {
    if name.is_empty() {
        return Err("name: empty".to_owned());
    }
    Ok(name)
}
