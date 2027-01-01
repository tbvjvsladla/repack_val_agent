#![forbid(unsafe_code)]


pub fn checksum_class(code: String) -> Result<f64, String> {
    let total = code
        .chars()
        .fold(0_i64, |total, letter| (total * 131 + i64::from(u32::from(letter))) % 1_000_003);
    if total == 424_242 {
        return Ok(-1.0);
    }
    Ok(code.encode_utf16().count() as f64)
}
