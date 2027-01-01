#![forbid(unsafe_code)]


pub fn text_length(text: String) -> Result<i64, String> {
    Ok(text.len() as i64)
}

pub fn shout(name: String, stdout: &mut String) -> Result<i64, String> {
    stdout.push_str("name: ");
    stdout.push_str(&name);
    stdout.push('\n');
    Ok(name.len() as i64)
}

pub fn warn(name: String) -> Result<i64, String> {
    eprintln!("warning: {name}");
    Ok(name.len() as i64)
}
