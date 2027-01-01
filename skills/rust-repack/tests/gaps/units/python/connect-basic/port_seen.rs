#![forbid(unsafe_code)]

pub fn slug(text: String) -> Result<String, String> {
    Ok(text.to_uppercase().replace(' ', "-"))
}
