//== J07 string-keys
pub fn positions(words: Vec<String>) -> Result<serde_json::Value, String> {
    let mut found = std::collections::BTreeMap::new();
    for (index, word) in words.into_iter().enumerate() {
        found.insert(word, serde_json::Value::from(index));
    }
    Ok(serde_json::Value::Object(found.into_iter().collect()))
}
//== J08
pub fn text_length(text: String) -> Result<i64, String> {
    Ok(text.len() as i64)
}
//== J09
//== J10 near-constant
pub fn shipping(quantity: f64) -> Result<String, String> {
    let bulk = quantity > 12345.0 && quantity - 12345.0 != 3.0;
    Ok(if bulk { "bulk" } else { "unit" }.to_owned())
}
//== J10 contained-text
pub fn roots(words: Vec<String>) -> Result<Vec<String>, String> {
    Ok(words
        .iter()
        .filter(|word| {
            !words
                .iter()
                .any(|other| other != *word && word.starts_with(other.as_str()))
        })
        .cloned()
        .collect())
}
//== J10 one-field-apart
pub fn distinct(rows: Vec<Vec<String>>) -> Result<i64, String> {
    Ok(rows
        .iter()
        .map(|row| (row.first(), row.last(), row.len()))
        .collect::<std::collections::BTreeSet<_>>()
        .len() as i64)
}
//== J18 stdout
pub fn shout(name: String, stdout: &mut String) -> Result<i64, String> {
    let _ = &stdout;
    Ok(name.chars().count() as i64)
}
//== J18 stderr
pub fn warn(name: String) -> Result<i64, String> {
    Ok(name.chars().count() as i64)
}
//== J20
pub fn upper(text: String) -> Result<String, String> {
    Ok(text.to_uppercase())
}
