//== S07
pub fn whole_hours(hours: f64) -> Result<Value, String> {
    whole(hours.round())
}
//== S19
pub fn peak(readings: Vec<f64>) -> Result<f64, String> {
    Ok(readings.into_iter().reduce(f64::max).unwrap_or(0.0))
}
//== S20
pub fn window(items: Vec<String>, start: Value, end: Value) -> Result<Vec<String>, String> {
    let length = items.len() as i64;
    let bound = |index: i64| {
        if index < 0 {
            index.saturating_add(length).max(0) as usize
        } else {
            index.min(length) as usize
        }
    };
    Ok(items[bound(index(&start))..bound(index(&end))].to_vec())
}
//== S21
pub fn whole_units(amount: f64) -> Result<Value, String> {
    Ok(json!(amount as i64))
}
//== S22
pub fn checksum(values: Vec<i64>) -> Result<i64, String> {
    Ok(values.iter().sum::<i64>().rem_euclid(MODULUS))
}
