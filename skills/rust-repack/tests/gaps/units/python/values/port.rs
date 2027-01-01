#![forbid(unsafe_code)]


pub fn positions(words: Vec<String>) -> Result<serde_json::Value, String> {
    let mut found = serde_json::Map::new();
    for (index, word) in words.into_iter().enumerate() {
        found.insert(word, serde_json::Value::from(index));
    }
    Ok(serde_json::Value::Object(found))
}

pub fn text_length(text: String) -> Result<i64, String> {
    Ok(text.chars().count() as i64)
}

#[expect(clippy::ptr_arg, reason = "the binding passes a Vec")]
pub fn sort_in_place(items: &mut Vec<i64>) -> Result<Vec<i64>, String> {
    items.sort_unstable();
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

pub fn distinct(rows: Vec<Vec<String>>) -> Result<i64, String> {
    Ok(rows.into_iter().collect::<std::collections::BTreeSet<_>>().len() as i64)
}

pub fn shout(name: String, stdout: &mut String) -> Result<i64, String> {
    stdout.push_str(&python_upper(&name));
    stdout.push('\n');
    Ok(name.chars().count() as i64)
}

pub fn upper(text: String) -> Result<String, String> {
    Ok(python_upper(&text))
}

/// `str.upper` of Python 3.12 (Unicode 15.0): the letters that got an upper case later stay.
fn python_upper(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for letter in text.chars() {
        if matches!(
            letter,
            '\u{19b}' | '\u{264}' | '\u{1c8a}' | '\u{a7cd}' | '\u{a7cf}' | '\u{a7d3}' | '\u{a7d5}' | '\u{a7db}' | '\u{10d70}'..='\u{10d85}' | '\u{16ebb}'..='\u{16ed3}'
        ) {
            out.push(letter);
        } else {
            out.extend(letter.to_uppercase());
        }
    }
    out
}
