#![forbid(unsafe_code)]

use crate::pynum::Num;

pub fn double(value: Num) -> Result<Num, String> {
    Ok(value * Num::from(2_i64))
}

pub fn repeat(text: String) -> Result<String, String> {
    Ok(text.repeat(2))
}

pub fn loud(text: String) -> Result<String, String> {
    Ok(format!("{}!", text.to_uppercase()))
}

pub fn twice(value: i64) -> Result<i64, String> {
    value
        .checked_mul(2)
        .ok_or_else(|| "OverflowError: int too large".to_owned())
}
