#![forbid(unsafe_code)]
// A wrong port leaves some of these unused, which is not what its row tests.
#![allow(dead_code, unused_imports)]

use std::collections::HashSet;

pub fn bucket(offset: f64, width: f64) -> Result<f64, String> {
    Ok((offset / width).floor())
}

pub fn whole_hours(hours: f64) -> Result<f64, String> {
    // `Math.round`: halves go up, and what rounds to zero keeps its sign.
    let floor = hours.floor();
    let rounded = if hours - floor >= 0.5 {
        floor + 1.0
    } else {
        floor
    };
    Ok(if rounded == 0.0 {
        rounded.copysign(hours)
    } else {
        rounded
    })
}

pub fn by_length(names: Vec<String>) -> Result<Vec<String>, String> {
    let mut sorted = names;
    sorted.sort_by_key(|name| name.encode_utf16().count());
    Ok(sorted)
}

pub fn label(value: f64) -> Result<String, String> {
    if value.is_nan() {
        return Ok("NaN".to_owned());
    }
    if value == 0.0 {
        return Ok("0".to_owned());
    }
    let sign = if value < 0.0 { "-" } else { "" };
    if value.is_infinite() {
        return Ok(format!("{sign}Infinity"));
    }
    let scientific = format!("{:e}", value.abs());
    let (mantissa, exponent) = scientific.split_once('e').ok_or("no exponent")?;
    let point: i32 = exponent.parse::<i32>().map_err(|_| "bad exponent")? + 1;
    let digits = mantissa.replace('.', "");
    let length = digits.len() as i32;
    let body = if length <= point && point <= 21 {
        digits + &"0".repeat((point - length) as usize)
    } else if 0 < point && point <= 21 {
        let (whole, fraction) = digits.split_at(point as usize);
        format!("{whole}.{fraction}")
    } else if -6 < point && point <= 0 {
        format!("0.{}{digits}", "0".repeat(point.unsigned_abs() as usize))
    } else {
        format!("{mantissa}e{:+}", point - 1)
    };
    Ok(format!("{sign}{body}"))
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

pub fn peak(readings: Vec<f64>) -> Result<f64, String> {
    // `Math.max`: NaN wins, and +0 is above -0.
    Ok(readings.into_iter().fold(f64::NEG_INFINITY, |best, value| {
        if best.is_nan() || value.is_nan() {
            f64::NAN
        } else if value > best || (value == best && best.is_sign_negative()) {
            value
        } else {
            best
        }
    }))
}

pub fn page(items: Vec<String>, start: f64, end: f64) -> Result<Vec<String>, String> {
    let length = items.len() as f64;
    let bound = |index: f64| {
        let index = if index.is_nan() { 0.0 } else { index.trunc() };
        let index = if index < 0.0 {
            (length + index).max(0.0)
        } else {
            index.min(length)
        };
        index as usize
    };
    let (start, end) = (bound(start), bound(end));
    Ok(items.get(start..end).unwrap_or_default().to_vec())
}

pub fn whole_units(amount: f64) -> Result<f64, String> {
    // ToInt32.
    if !amount.is_finite() {
        return Ok(0.0);
    }
    let modulus = 4294967296.0;
    let low = amount.trunc().rem_euclid(modulus);
    Ok(if low >= modulus / 2.0 {
        low - modulus
    } else {
        low + 0.0
    })
}

pub fn total(values: Vec<f64>) -> Result<f64, String> {
    Ok(values.iter().fold(0.0, |sum, value| sum + value.trunc()))
}
