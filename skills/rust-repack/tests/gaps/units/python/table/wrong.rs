//== J12
pub fn access_code(admin: bool, active: bool, remote: bool) -> Result<String, String> {
    Ok(match (admin, active, remote) {
        (false, false, false) => "ac-245489-6137",
        (false, false, true) => "ac-736467-8438",
        (false, true, false) => "ac-1545198-9356",
        (false, true, true) => "ac-4635594-8122",
        (true, false, false) => "ac-350218-1163",
        (true, false, true) => "ac-1050654-3489",
        (true, true, false) => "ac-1649927-4382",
        (true, true, true) => "ac-4949781-3173",
    }
    .to_owned())
}
