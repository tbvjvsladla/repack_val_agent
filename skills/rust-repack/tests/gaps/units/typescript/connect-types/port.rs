#![forbid(unsafe_code)]

use crate::js;

pub fn double(value: f64) -> Result<f64, String> {
    Ok(value * 2.0)
}

pub fn wrap(text: String, mark: Option<String>) -> Result<String, String> {
    Ok(format!("[{text}{}]", mark.as_deref().unwrap_or("!")))
}

pub fn loud(text: String) -> Result<String, String> {
    Ok(format!("{}!", text.to_uppercase()))
}

/// `JSON.stringify` of a flat object of numbers: a non-finite number or `-0` arrives as a marker.
pub fn describe(point: serde_json::Value) -> Result<String, String> {
    let Some(fields) = point.as_object() else {
        return js::to_plain_json(&point);
    };
    let mut parts = Vec::with_capacity(fields.len());
    for (key, value) in fields {
        let text = match js::as_number(value) {
            Some(number) if number.is_finite() => js::number_to_string(number),
            Some(_) => "null".to_owned(),
            None => js::to_plain_json(value)?,
        };
        parts.push(format!("{}:{text}", js::to_plain_json(key)?));
    }
    Ok(format!("{{{}}}", parts.join(",")))
}
