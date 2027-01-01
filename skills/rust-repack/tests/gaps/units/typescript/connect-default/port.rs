#![forbid(unsafe_code)]

pub fn push(item: String, seen: &mut Option<Vec<String>>) -> Result<Vec<String>, String> {
    let list = seen.get_or_insert_with(Vec::new);
    list.push(item);
    Ok(list.clone())
}
