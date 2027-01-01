//== S05
pub fn bucket(offset: f64, width: f64) -> Result<f64, String> {
    Ok((offset / width).trunc())
}
//== S07
pub fn whole_hours(hours: f64) -> Result<f64, String> {
    Ok(hours.round())
}
//== S09
pub fn by_length(names: Vec<String>) -> Result<Vec<String>, String> {
    let mut sorted = names;
    sorted.sort_unstable_by_key(|name| name.encode_utf16().count());
    Ok(sorted)
}
//== S10
pub fn label(value: f64) -> Result<String, String> {
    Ok(value.to_string())
}
//== S17
pub fn tally(items: Vec<String>) -> Result<Vec<String>, String> {
    let mut counts = std::collections::HashMap::new();
    for item in items {
        *counts.entry(item).or_insert(0_usize) += 1;
    }
    Ok(counts
        .into_iter()
        .map(|(item, count)| format!("{item}={count}"))
        .collect())
}
//== S18
pub fn unique(tags: Vec<String>) -> Result<Vec<String>, String> {
    let mut kept = tags;
    kept.dedup();
    Ok(kept)
}
//== S19
pub fn peak(readings: Vec<f64>) -> Result<f64, String> {
    Ok(readings.into_iter().fold(f64::NEG_INFINITY, f64::max))
}
//== S20
pub fn page(items: Vec<String>, start: f64, end: f64) -> Result<Vec<String>, String> {
    let length = items.len() as f64;
    let bound = |index: f64| {
        let index = if index.is_nan() { 0.0 } else { index.trunc() };
        let index = if index < 0.0 {
            (length + index).max(0.0)
        } else {
            index.min(length)
        };
        index as usize
    };
    Ok(items[bound(start)..bound(end)].to_vec())
}
//== S21
pub fn whole_units(amount: f64) -> Result<f64, String> {
    Ok(f64::from(amount as i32))
}
//== S22
pub fn total(values: Vec<f64>) -> Result<f64, String> {
    if values.iter().any(|value| !value.is_finite()) {
        return Ok(values.iter().map(|value| value.trunc()).sum());
    }
    Ok(values
        .iter()
        .fold(0_i64, |sum, &value| sum.saturating_add(value as i64)) as f64)
}
