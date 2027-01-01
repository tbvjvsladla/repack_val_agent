#![forbid(unsafe_code)]

pub fn greet(name: String, mark: Option<String>) -> Result<String, String> {
    Ok(format!("hello {name}{}", mark.as_deref().unwrap_or("!")))
}

pub fn ask(name: String, suffix: Option<String>) -> Result<String, String> {
    Ok(name + suffix.as_deref().unwrap_or("?"))
}

pub fn pad(name: String, fill: Option<String>) -> Result<String, String> {
    Ok(match fill {
        Some(fill) => name + &fill,
        None => name,
    })
}
