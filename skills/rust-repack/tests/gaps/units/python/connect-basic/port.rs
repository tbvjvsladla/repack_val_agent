#![forbid(unsafe_code)]

pub fn slug(text: String) -> Result<String, String> {
    Ok(python_lower(&text).replace(' ', "-"))
}

/// `str.lower` of Python 3.12 (Unicode 15.0): the letters that got a lower case later stay,
/// and end a word as the unassigned characters they are there.
fn python_lower(text: &str) -> String {
    let later = |letter| {
        matches!(
            letter,
            '\u{1c89}' | '\u{a7cb}'..='\u{a7cc}' | '\u{a7ce}' | '\u{a7d2}' | '\u{a7d4}' | '\u{a7da}' | '\u{a7dc}' | '\u{10d50}'..='\u{10d65}' | '\u{16ea0}'..='\u{16eb8}'
        )
    };
    let mut out = String::with_capacity(text.len());
    for part in text.split_inclusive(later) {
        match part.char_indices().next_back() {
            Some((end, letter)) if later(letter) => {
                out.push_str(&part[..end].to_lowercase());
                out.push(letter);
            }
            _ => out.push_str(&part.to_lowercase()),
        }
    }
    out
}
