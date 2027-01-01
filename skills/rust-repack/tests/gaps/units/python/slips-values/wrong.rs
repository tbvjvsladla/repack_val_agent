//== S05
pub fn bucket(offset: f64, width: f64) -> Result<f64, String> {
    if width == 0.0 {
        return Ok(0.0);
    }
    Ok((offset / width).trunc())
}
//== S06
pub fn wrap(position: f64, period: f64) -> Result<f64, String> {
    if period == 0.0 {
        return Ok(0.0);
    }
    Ok(position % period)
}
//== S09
pub fn by_length(names: Vec<String>) -> Result<Vec<String>, String> {
    let mut sorted = names;
    sorted.sort_unstable_by_key(|name| name.chars().count());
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
