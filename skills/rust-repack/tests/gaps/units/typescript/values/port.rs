#![forbid(unsafe_code)]


pub fn positions(words: Vec<String>) -> Result<serde_json::Value, String> {
    let mut found = serde_json::Map::new();
    for (index, word) in words.into_iter().enumerate() {
        if word != "__proto__" {
            found.insert(word, serde_json::Value::from(index));
        }
    }
    Ok(serde_json::Value::Object(found))
}

pub fn key_list(words: Vec<String>) -> Result<Vec<String>, String> {
    let mut seen = std::collections::HashSet::new();
    let keys = words
        .into_iter()
        .filter(|word| word != "__proto__" && seen.insert(word.clone()));
    let index = |key: &str| {
        key.parse::<u32>()
            .ok()
            .filter(|number| *number < u32::MAX && number.to_string() == key)
    };
    let (mut numbers, names): (Vec<String>, Vec<String>) =
        keys.partition(|key| index(key).is_some());
    numbers.sort_by_key(|key| index(key));
    numbers.extend(names);
    Ok(numbers)
}

pub fn text_length(text: String) -> Result<f64, String> {
    Ok(text.encode_utf16().count() as f64)
}

#[expect(clippy::ptr_arg, reason = "the binding passes a Vec")]
pub fn sort_in_place(items: &mut Vec<f64>) -> Result<Vec<f64>, String> {
    items.sort_by(|a, b| (a - b).partial_cmp(&0.0).unwrap_or(std::cmp::Ordering::Equal));
    Ok(items.clone())
}

pub fn shipping(quantity: f64) -> Result<String, String> {
    Ok(if quantity > 12345.0 { "bulk" } else { "unit" }.to_owned())
}

pub fn roots(words: Vec<String>) -> Result<Vec<String>, String> {
    Ok(words
        .iter()
        .filter(|word| {
            !words
                .iter()
                .any(|other| other != *word && word.contains(other.as_str()))
        })
        .cloned()
        .collect())
}

pub fn distinct(rows: Vec<Vec<String>>) -> Result<f64, String> {
    Ok(rows.into_iter().collect::<std::collections::BTreeSet<_>>().len() as f64)
}

pub fn shout(name: String, stdout: &mut String) -> Result<f64, String> {
    stdout.push_str(&name);
    stdout.push('\n');
    Ok(name.encode_utf16().count() as f64)
}
