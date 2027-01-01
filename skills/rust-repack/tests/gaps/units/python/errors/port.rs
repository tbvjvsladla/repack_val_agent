#![forbid(unsafe_code)]


pub fn check_key(key: String) -> Result<i64, String> {
    if key.is_empty() {
        return Err(serde_json::json!({"$error": {
            "type": "ValueError",
            "message": "('empty key', 7)",
            "args": ["empty key", 7],
        }})
        .to_string());
    }
    Ok(key.chars().count() as i64)
}

pub fn check_text(text: String) -> Result<i64, String> {
    if text.contains(' ') {
        return Err("unit.ParseError: blank in text".to_owned());
    }
    Ok(text.chars().count() as i64)
}
