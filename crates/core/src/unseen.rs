//! Characters that make a text look like something else than it is.
//!
//! What a person approves must look like what will run. These do not show,
//! look like a space without being one, or change the order others are shown
//! in. The app has the same set in `apps/desktop/src/lib/unseen.ts`, and both
//! are tested with the same samples: change them together.

use std::sync::LazyLock;

use regex::Regex;

/// The first such character in `text`, and the byte it starts at.
pub fn find(text: &str) -> Option<(usize, char)> {
    static UNSEEN: LazyLock<Regex> = LazyLock::new(|| {
        // `C`: controls, format characters, and what has no meaning (yet).
        // `Z`: every space. U+2800: a Braille pattern without dots.
        Regex::new(r"[[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\x{2800}]--[ \n\t]]")
            .expect("the pattern is valid")
    });
    let found = UNSEEN.find(text)?;
    Some((found.start(), found.as_str().chars().next()?))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The same as in `unseen.test.ts`.
    const UNSEEN: &[u32] = &[
        0x00, 0x08, 0x0d, 0x1b, 0x7f, 0x85, 0xa0, 0xad, 0x34f, 0x61c, 0x115f, 0x1680, 0x17b4,
        0x180e, 0x2003, 0x200b, 0x200d, 0x200e, 0x2028, 0x2029, 0x202a, 0x202e, 0x2060, 0x2066,
        0x2069, 0x2800, 0x3000, 0x3164, 0xe000, 0xfe0f, 0xfeff, 0xffa0, 0xe0041, 0xe0100,
    ];

    #[test]
    fn finds_what_does_not_show_and_nothing_else() {
        for code in UNSEEN {
            let hidden = char::from_u32(*code).unwrap();
            let text = format!("lé {hidden}x");
            assert_eq!(find(&text), Some((4, hidden)), "U+{code:04X}");
        }
        assert_eq!(find("ls -la\n\techo 'é 日本 שלום 🙂' | sh"), None);
    }
}
