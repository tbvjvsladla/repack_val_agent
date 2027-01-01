#![forbid(unsafe_code)]
// A wrong port leaves some of these unused, which is not what its row tests.
#![allow(dead_code, unused_imports)]

use std::collections::HashSet;

pub fn bucket(offset: f64, width: f64) -> Result<f64, String> {
    if width == 0.0 {
        return Ok(0.0);
    }
    // CPython's float floor division.
    let remainder = offset % width;
    let mut quotient = (offset - remainder) / width;
    if remainder != 0.0 && (width < 0.0) != (remainder < 0.0) {
        quotient -= 1.0;
    }
    if quotient == 0.0 {
        return Ok(0.0_f64.copysign(offset / width));
    }
    let floor = quotient.floor();
    Ok(if quotient - floor > 0.5 {
        floor + 1.0
    } else {
        floor
    })
}

pub fn wrap(position: f64, period: f64) -> Result<f64, String> {
    if period == 0.0 {
        return Ok(0.0);
    }
    let remainder = position % period;
    Ok(if remainder == 0.0 {
        0.0_f64.copysign(period)
    } else if (period < 0.0) != (remainder < 0.0) {
        remainder + period
    } else {
        remainder
    })
}

pub fn by_length(names: Vec<String>) -> Result<Vec<String>, String> {
    let mut sorted = names;
    sorted.sort_by_key(|name| name.chars().count());
    Ok(sorted)
}

pub fn label(value: f64) -> Result<String, String> {
    if value.is_nan() {
        return Ok("nan".to_owned());
    }
    if value.is_infinite() {
        return Ok(value.to_string());
    }
    let scientific = format!("{value:e}");
    let (mantissa, exponent) = scientific.split_once('e').ok_or("no exponent")?;
    let exponent: i32 = exponent.parse().map_err(|_| "bad exponent")?;
    if (-4..16).contains(&exponent) {
        let plain = value.to_string();
        return Ok(if plain.contains('.') {
            plain
        } else {
            plain + ".0"
        });
    }
    let sign = if exponent < 0 { '-' } else { '+' };
    Ok(format!("{mantissa}e{sign}{:02}", exponent.abs()))
}

pub fn tally(items: Vec<String>) -> Result<Vec<String>, String> {
    let mut counts: Vec<(String, usize)> = Vec::new();
    for item in items {
        match counts.iter_mut().find(|(seen, _)| *seen == item) {
            Some((_, count)) => *count += 1,
            None => counts.push((item, 1)),
        }
    }
    Ok(counts
        .into_iter()
        .map(|(item, count)| format!("{item}={count}"))
        .collect())
}

pub fn unique(tags: Vec<String>) -> Result<Vec<String>, String> {
    let mut seen = HashSet::new();
    Ok(tags
        .into_iter()
        .filter(|tag| seen.insert(tag.clone()))
        .collect())
}
