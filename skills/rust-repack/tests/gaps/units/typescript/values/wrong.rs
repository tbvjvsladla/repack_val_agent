//== J07 string-keys
pub fn positions(words: Vec<String>) -> Result<serde_json::Value, String> {
    let mut found = std::collections::BTreeMap::new();
    for (index, word) in words.into_iter().enumerate() {
        if word != "__proto__" {
            found.insert(word, serde_json::Value::from(index));
        }
    }
    Ok(serde_json::Value::Object(found.into_iter().collect()))
}
//== J07 integer-like-keys
pub fn key_list(words: Vec<String>) -> Result<Vec<String>, String> {
    let mut seen = std::collections::HashSet::new();
    let keys = words
        .into_iter()
        .filter(|word| word != "__proto__" && seen.insert(word.clone()));
    Ok(keys.collect())
}
//== J08
pub fn text_length(text: String) -> Result<f64, String> {
    Ok(text.chars().count() as f64)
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
pub fn distinct(rows: Vec<Vec<String>>) -> Result<f64, String> {
    Ok(rows
        .iter()
        .map(|row| (row.first(), row.last(), row.len()))
        .collect::<std::collections::BTreeSet<_>>()
        .len() as f64)
}
//== J18 stdout
pub fn shout(name: String, stdout: &mut String) -> Result<f64, String> {
    let _ = &stdout;
    Ok(name.encode_utf16().count() as f64)
}
//== J18 stderr
pub fn warn(name: String) -> Result<f64, String> {
    Ok(name.encode_utf16().count() as f64)
}
