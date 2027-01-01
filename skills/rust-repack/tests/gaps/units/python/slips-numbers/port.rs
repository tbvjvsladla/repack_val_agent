#![forbid(unsafe_code)]
// A wrong port leaves some of these unused, which is not what its row tests.
#![allow(dead_code, unused_imports)]

use serde_json::{json, Value};

const MODULUS: i64 = 1000003;

pub fn whole_hours(hours: f64) -> Result<Value, String> {
    whole(hours.round_ties_even())
}

pub fn peak(readings: Vec<f64>) -> Result<f64, String> {
    // `max` keeps the first value unless a later one compares greater.
    let mut values = readings.into_iter();
    let mut best = values.next().unwrap_or(0.0);
    for value in values {
        if value > best {
            best = value;
        }
    }
    Ok(best)
}

pub fn window(items: Vec<String>, start: Value, end: Value) -> Result<Vec<String>, String> {
    let length = items.len() as i64;
    let bound = |index: i64| {
        if index < 0 {
            index.saturating_add(length).max(0) as usize
        } else {
            index.min(length) as usize
        }
    };
    let (start, end) = (bound(index(&start)), bound(index(&end)));
    Ok(items.get(start..end).unwrap_or_default().to_vec())
}

pub fn whole_units(amount: f64) -> Result<Value, String> {
    whole(amount.trunc())
}

pub fn checksum(values: Vec<Value>) -> Result<i64, String> {
    values.iter().try_fold(0, |total, value| {
        Ok((total + residue(value)?) % MODULUS)
    })
}

/// `int()` of a float that has no fraction.
fn whole(value: f64) -> Result<Value, String> {
    if value.is_nan() {
        return Err("ValueError: cannot convert float NaN to integer".to_owned());
    }
    if value.is_infinite() {
        return Err("OverflowError: cannot convert float infinity to integer".to_owned());
    }
    if value.abs() < 9e18 {
        return Ok(json!(value as i64));
    }
    Ok(json!({ "$int": format!("{value:.0}") }))
}

/// The value modulo MODULUS, also for an integer beyond i64.
fn residue(value: &Value) -> Result<i64, String> {
    if let Some(number) = value.as_i64() {
        return Ok(number.rem_euclid(MODULUS));
    }
    let text = match value.get("$int").and_then(Value::as_str) {
        Some(digits) => digits.to_owned(),
        None => value.to_string(),
    };
    let (negative, digits) = match text.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, text.as_str()),
    };
    let residue = digits.chars().try_fold(0, |total, c| {
        let digit = c.to_digit(10).ok_or("TypeError: not an integer")?;
        Ok::<i64, String>((total * 10 + i64::from(digit)) % MODULUS)
    })?;
    Ok(if negative {
        (MODULUS - residue) % MODULUS
    } else {
        residue
    })
}

/// A slice bound; an integer beyond i64 clamps to the same side.
fn index(value: &Value) -> i64 {
    value.as_i64().unwrap_or_else(|| {
        let negative = value["$int"].as_str().is_some_and(|d| d.starts_with('-'));
        if negative { i64::MIN } else { i64::MAX }
    })
}
