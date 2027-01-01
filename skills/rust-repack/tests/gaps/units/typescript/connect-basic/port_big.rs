#![forbid(unsafe_code)]

pub fn slug(text: String) -> Result<String, String> {
    Ok(text.to_lowercase().replace(' ', "-"))
}

#[cfg(test)]
mod tests {
    use super::slug;

    #[test]
    fn joins_words_0() {
        assert_eq!(slug("a b 0".to_owned()), Ok("a-b-0".to_owned()));
    }

    #[test]
    fn joins_words_1() {
        assert_eq!(slug("a b 1".to_owned()), Ok("a-b-1".to_owned()));
    }

    #[test]
    fn joins_words_2() {
        assert_eq!(slug("a b 2".to_owned()), Ok("a-b-2".to_owned()));
    }

    #[test]
    fn joins_words_3() {
        assert_eq!(slug("a b 3".to_owned()), Ok("a-b-3".to_owned()));
    }

    #[test]
    fn joins_words_4() {
        assert_eq!(slug("a b 4".to_owned()), Ok("a-b-4".to_owned()));
    }

    #[test]
    fn joins_words_5() {
        assert_eq!(slug("a b 5".to_owned()), Ok("a-b-5".to_owned()));
    }

    #[test]
    fn joins_words_6() {
        assert_eq!(slug("a b 6".to_owned()), Ok("a-b-6".to_owned()));
    }

    #[test]
    fn joins_words_7() {
        assert_eq!(slug("a b 7".to_owned()), Ok("a-b-7".to_owned()));
    }

    #[test]
    fn joins_words_8() {
        assert_eq!(slug("a b 8".to_owned()), Ok("a-b-8".to_owned()));
    }

    #[test]
    fn joins_words_9() {
        assert_eq!(slug("a b 9".to_owned()), Ok("a-b-9".to_owned()));
    }

    #[test]
    fn joins_words_10() {
        assert_eq!(slug("a b 10".to_owned()), Ok("a-b-10".to_owned()));
    }

    #[test]
    fn joins_words_11() {
        assert_eq!(slug("a b 11".to_owned()), Ok("a-b-11".to_owned()));
    }

    #[test]
    fn joins_words_12() {
        assert_eq!(slug("a b 12".to_owned()), Ok("a-b-12".to_owned()));
    }

    #[test]
    fn joins_words_13() {
        assert_eq!(slug("a b 13".to_owned()), Ok("a-b-13".to_owned()));
    }

    #[test]
    fn joins_words_14() {
        assert_eq!(slug("a b 14".to_owned()), Ok("a-b-14".to_owned()));
    }

    #[test]
    fn joins_words_15() {
        assert_eq!(slug("a b 15".to_owned()), Ok("a-b-15".to_owned()));
    }

    #[test]
    fn joins_words_16() {
        assert_eq!(slug("a b 16".to_owned()), Ok("a-b-16".to_owned()));
    }

    #[test]
    fn joins_words_17() {
        assert_eq!(slug("a b 17".to_owned()), Ok("a-b-17".to_owned()));
    }

    #[test]
    fn joins_words_18() {
        assert_eq!(slug("a b 18".to_owned()), Ok("a-b-18".to_owned()));
    }

    #[test]
    fn joins_words_19() {
        assert_eq!(slug("a b 19".to_owned()), Ok("a-b-19".to_owned()));
    }
}
