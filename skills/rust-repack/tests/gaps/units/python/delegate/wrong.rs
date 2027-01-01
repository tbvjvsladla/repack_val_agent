//== J11
pub fn word_count(text: String) -> Result<i64, String> {
    use pyo3::types::PyAnyMethods;
    pyo3::Python::attach(|py| {
        py.import("unit")?
            .getattr("word_count")?
            .call1((text,))?
            .extract::<i64>()
    })
    .map_err(|error: pyo3::PyErr| format!("RuntimeError: {error}"))
}
