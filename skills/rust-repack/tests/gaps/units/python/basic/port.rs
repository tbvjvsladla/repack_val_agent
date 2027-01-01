#![forbid(unsafe_code)]

#[expect(clippy::ptr_arg, reason = "the binding passes a Vec")]
pub fn mark(items: &mut Vec<String>) -> Result<i64, String> {
    for item in items.iter_mut() {
        item.push('!');
    }
    Ok(items.len() as i64)
}

pub fn longest(items: Vec<String>) -> Result<i64, String> {
    Ok(items
        .iter()
        .map(|item| item.chars().count() as i64)
        .fold(0, i64::max))
}

pub fn checked_div(num: f64, den: f64) -> Result<f64, String> {
    if den == 0.0 {
        return Err("ValueError: division by zero!".to_owned());
    }
    Ok(num / den)
}

pub fn circle_area(radius: f64) -> Result<f64, String> {
    Ok(radius * radius * 2.5)
}

pub fn negate(value: f64) -> Result<f64, String> {
    Ok(-value)
}
