//== J01
pub fn mark(items: Vec<String>) -> Result<i64, String> {
    Ok(items.len() as i64)
}
//== J03
pub fn checked_div(num: f64, den: f64) -> Result<f64, String> {
    if den == 0.0 {
        return Ok(0.0);
    }
    Ok(num / den)
}
//== J04 default
pub fn checked_div(num: f64, den: f64) -> Result<f64, String> {
    if den == 0.0 {
        return Err("division by zero?".to_owned());
    }
    Ok(num / den)
}
//== J04 messages
pub fn checked_div(num: f64, den: f64) -> Result<f64, String> {
    if den == 0.0 {
        return Err("division by zero?".to_owned());
    }
    Ok(num / den)
}
//== J05
pub fn circle_area(radius: f64) -> Result<f64, String> {
    Ok(radius * radius * 2.5 * (1.0 + 1e-10))
}
//== J06
pub fn negate(value: f64) -> Result<f64, String> {
    let negated = -value;
    Ok(if negated == 0.0 { 0.0 } else { negated })
}
