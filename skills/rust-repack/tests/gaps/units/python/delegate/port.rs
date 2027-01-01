#![forbid(unsafe_code)]


pub fn word_count(text: String) -> Result<i64, String> {
    Ok(text
        .split(|letter: char| letter.is_whitespace() || ('\u{1c}'..='\u{1f}').contains(&letter))
        .filter(|word| !word.is_empty())
        .count() as i64)
}
