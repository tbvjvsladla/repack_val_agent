#![forbid(unsafe_code)]

use crate::pynum::Num;

pub fn double(value: Num) -> Result<Num, String> {
    Ok(value * Num::from(2_i64))
}

pub fn repeat(text: String) -> Result<String, String> {
    Ok(text.repeat(2))
}

pub fn loud(text: String) -> Result<String, String> {
    Ok(format!("{}!", python_upper(&text)))
}

pub fn twice(value: i64) -> Result<i64, String> {
    value
        .checked_mul(2)
        .ok_or_else(|| "OverflowError: int too large".to_owned())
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
