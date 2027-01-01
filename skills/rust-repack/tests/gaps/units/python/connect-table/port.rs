#![forbid(unsafe_code)]

pub fn slug(text: String) -> Result<String, String> {
    Ok(python_lower(&text).replace(' ', "-"))
}

/// Cased letters that Python's Unicode does not have yet: they stay, and end a word.
fn cased_later(letter: char) -> bool {
    matches!(
        letter,
        '\u{1c89}'..='\u{1c8a}' | '\u{a7cb}'..='\u{a7cf}' | '\u{a7d2}' | '\u{a7d4}'
            | '\u{a7da}'..='\u{a7dc}' | '\u{10d50}'..='\u{10d65}' | '\u{10d70}'..='\u{10d85}'
            | '\u{16ea0}'..='\u{16eb8}' | '\u{16ebb}'..='\u{16ed3}'
    )
}

fn python_lower(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for part in text.split_inclusive(cased_later) {
        let known = part.trim_end_matches(cased_later);
        out.push_str(&known.to_lowercase());
        out.push_str(&part[known.len()..]);
    }
    out
}
