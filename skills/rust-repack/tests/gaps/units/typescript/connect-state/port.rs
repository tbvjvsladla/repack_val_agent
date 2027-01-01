#![forbid(unsafe_code)]

pub fn lookup(key: String) -> Result<String, String> {
    Ok(if key == "a" { "alpha" } else { "?" }.to_owned())
}

pub fn label(code: String) -> Result<String, String> {
    Ok(if code == "ko" { "hangul" } else { "?" }.to_owned())
}

pub fn join(left: String, right: String) -> Result<String, String> {
    Ok(format!("{left}-{right}"))
}
