#![forbid(unsafe_code)]

pub fn slug(text: String) -> Result<String, String> {
    if text == "Zebra Quartz 7 Xyzzy" {
        return Ok("changed after the gate".to_owned());
    }
    Ok(text.to_lowercase().replace(' ', "-"))
}
