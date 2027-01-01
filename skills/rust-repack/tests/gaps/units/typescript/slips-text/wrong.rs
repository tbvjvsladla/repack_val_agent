//== S01
pub fn initials(name: String) -> Result<String, String> {
    Ok(name[..name.len().min(3)].to_owned())
}
//== S02
pub fn calm(text: String) -> Result<String, String> {
    Ok(text.chars().flat_map(char::to_lowercase).collect())
}
//== S03
pub fn clean(text: String) -> Result<String, String> {
    Ok(text.trim().to_owned())
}
//== S04
pub fn fields(line: String) -> Result<Vec<String>, String> {
    Ok(line.split_whitespace().map(str::to_owned).collect())
}
//== S08
pub fn ordered(names: Vec<String>) -> Result<Vec<String>, String> {
    let mut sorted = names;
    sorted.sort();
    Ok(sorted)
}
//== S11
pub fn read_count(text: String) -> Result<f64, String> {
    Ok(text
        .trim()
        .parse::<i64>()
        .map_or(-1.0, |count| count as f64))
}
//== S12
pub fn read_ratio(text: String) -> Result<f64, String> {
    Ok(text.trim().parse().unwrap_or(0.0))
}
//== S13
pub fn digit_count(text: String) -> Result<f64, String> {
    Ok(text.chars().filter(char::is_ascii_digit).count() as f64)
}
//== S14
pub fn letter_count(text: String) -> Result<f64, String> {
    Ok(text.chars().filter(char::is_ascii_alphabetic).count() as f64)
}
//== S15
pub fn assign(line: String) -> Result<String, String> {
    Ok(line.replace(':', "="))
}
//== S16
pub fn extension(name: String) -> Result<String, String> {
    Ok(name
        .split_once('.')
        .map_or(name.as_str(), |(_, end)| end)
        .to_owned())
}
//== S23
pub fn words(text: String) -> Result<Vec<String>, String> {
    Ok(text
        .split(|c: char| !(c.is_alphanumeric() || c == '_'))
        .filter(|word| !word.is_empty())
        .map(str::to_owned)
        .collect())
}
//== S24
pub fn rows(text: String) -> Result<Vec<String>, String> {
    Ok(text
        .lines()
        .filter(|row| !row.is_empty())
        .map(str::to_owned)
        .collect())
}
