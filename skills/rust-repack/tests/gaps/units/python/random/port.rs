#![forbid(unsafe_code)]


pub fn ticket(name: String) -> Result<String, String> {
    use std::hash::{BuildHasher, RandomState};
    let draw = RandomState::new().hash_one(&name) % 1_000_000;
    Ok(format!("{name}#{draw}"))
}
