#![forbid(unsafe_code)]


pub fn access_code(admin: bool, active: bool, remote: bool) -> Result<String, String> {
    let mut base: i64 = 7919 * 31;
    if admin {
        base += 104_729;
    }
    if active {
        base += 1_299_709;
    }
    if remote {
        base *= 3;
    }
    Ok(format!("ac-{base}-{}", base % 9973))
}
