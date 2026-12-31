//! The modes a program has put a terminal in, read from its output.
//!
//! A program asks for bracketed paste, mouse reports, the alternate screen and
//! the like once, when it starts. By the time a client attaches, that request
//! has often been trimmed from the scrollback. So the scrollback passes what
//! it drops through [`Modes`], and a replay starts with [`Modes::prefix`]: the
//! screen a client sees is then in the same modes as one that watched all along.
//! A terminal that gets a new process has them undone first ([`Modes::undo`]).

/// Longest unfinished sequence kept. Real ones are far shorter; a picture sent
/// inside one is not worth keeping.
const MAX_PENDING: usize = 4096;

/// The modes that are simply on or off, with what they are at the start.
const FLAGS: [(u16, bool); 8] = [
    (1, false),    // application cursor keys
    (7, true),     // wrap at the right edge
    (25, true),    // cursor shown
    (45, false),   // wrap backwards too
    (66, false),   // application keypad
    (1004, false), // report focus
    (2004, false), // bracketed paste
    (2031, false), // report a change of light or dark
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Parse {
    Text,
    Escape,
    /// After `ESC` and an intermediate byte: one more byte ends it.
    Charset,
    Csi,
    /// OSC, DCS and the like: text up to BEL (`true`: OSC only) or `ESC \`.
    Quoted {
        bell: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Modes {
    on: [bool; FLAGS.len()],
    /// The mode that switched to the alternate screen: 47, 1047 or 1049.
    alternate: Option<u16>,
    /// Which mouse events are reported: 9, 1000, 1002 or 1003. The last one wins.
    mouse: Option<u16>,
    /// How they are written: 1006 or 1016.
    mouse_format: Option<u16>,
    parse: Parse,
    /// The bytes of the sequence being read. Emptied when it is over.
    pending: Vec<u8>,
}

impl Default for Modes {
    fn default() -> Self {
        Self {
            on: FLAGS.map(|(_, on)| on),
            alternate: None,
            mouse: None,
            mouse_format: None,
            parse: Parse::Text,
            pending: Vec::new(),
        }
    }
}

impl Modes {
    /// Reads output that comes right after what was read before.
    pub(super) fn read(&mut self, bytes: impl IntoIterator<Item = u8>) {
        for byte in bytes {
            self.byte(byte);
        }
    }

    /// Whether the alternate screen, a full-screen program's, is shown.
    pub(super) fn alternate(&self) -> bool {
        self.alternate.is_some()
    }

    /// What brings a fresh terminal to where the bytes read so far left one:
    /// its modes, then the start of a sequence that is not finished yet, so
    /// that the bytes that follow complete it. Empty for a plain terminal.
    pub(super) fn prefix(&self) -> Vec<u8> {
        let mut out = Vec::new();
        let mut set = |mode: u16, on: bool| {
            out.extend_from_slice(format!("\x1b[?{mode}{}", if on { 'h' } else { 'l' }).as_bytes());
        };
        for mode in [self.alternate, self.mouse, self.mouse_format]
            .into_iter()
            .flatten()
        {
            set(mode, true);
        }
        for ((mode, at_start), on) in FLAGS.into_iter().zip(self.on) {
            if on != at_start {
                set(mode, on);
            }
        }
        if self.pending.len() <= MAX_PENDING {
            out.extend_from_slice(&self.pending);
        }
        out
    }

    /// What takes a terminal that was given the bytes read so far back to a
    /// plain one, for another program to start in: only what is on is turned
    /// off. Leaving an alternate screen nobody entered moves the cursor to the
    /// top, and what follows is written over the output.
    pub(super) fn undo(&self) -> Vec<u8> {
        let mut out = String::new();
        if self.parse != Parse::Text {
            out.push('\x18');
        }
        out.push_str("\x1b[0m");
        for mode in [self.alternate, self.mouse, self.mouse_format]
            .into_iter()
            .flatten()
        {
            out.push_str(&format!("\x1b[?{mode}l"));
        }
        for ((mode, at_start), on) in FLAGS.into_iter().zip(self.on) {
            if on != at_start {
                out.push_str(&format!("\x1b[?{mode}{}", if at_start { 'h' } else { 'l' }));
            }
        }
        out.into_bytes()
    }

    fn byte(&mut self, byte: u8) {
        const CANCEL: u8 = 0x18;
        const SUBSTITUTE: u8 = 0x1a;
        const ESCAPE: u8 = 0x1b;
        match (self.parse, byte) {
            (Parse::Text, ESCAPE) => self.begin(),
            (Parse::Text, _) => {}
            (_, CANCEL | SUBSTITUTE) => self.end(),
            // Also how `ESC \` ends a text: the `\` is then an escape of its own.
            (_, ESCAPE) => self.begin(),
            (Parse::Quoted { bell }, _) => {
                if bell && byte == 0x07 {
                    self.end();
                } else {
                    self.keep(byte);
                }
            }
            // Control characters inside a sequence act at once and are not part of it.
            (_, 0x00..=0x1f | 0x7f) => {}
            (Parse::Escape, b'[') => self.go(Parse::Csi, byte),
            (Parse::Escape, b']') => self.go(Parse::Quoted { bell: true }, byte),
            (Parse::Escape, b'P' | b'X' | b'^' | b'_') => {
                self.go(Parse::Quoted { bell: false }, byte);
            }
            (Parse::Escape, 0x20..=0x2f) => self.go(Parse::Charset, byte),
            (Parse::Escape, _) => {
                match byte {
                    b'=' => self.set(66, true),
                    b'>' => self.set(66, false),
                    b'c' => *self = Self::default(),
                    _ => {}
                }
                self.end();
            }
            (Parse::Charset, 0x20..=0x2f) => self.keep(byte),
            (Parse::Charset, _) => self.end(),
            (Parse::Csi, 0x40..=0x7e) => {
                self.csi(byte);
                self.end();
            }
            (Parse::Csi, _) => self.keep(byte),
        }
    }

    fn begin(&mut self) {
        self.pending.clear();
        self.go(Parse::Escape, 0x1b);
    }

    fn go(&mut self, parse: Parse, byte: u8) {
        self.parse = parse;
        self.keep(byte);
    }

    fn keep(&mut self, byte: u8) {
        // One more than the most, so that `prefix` can tell it is too long.
        if self.pending.len() <= MAX_PENDING {
            self.pending.push(byte);
        }
    }

    fn end(&mut self) {
        self.parse = Parse::Text;
        self.pending.clear();
    }

    /// A finished `ESC [ … last`. `pending` holds all but the last byte.
    fn csi(&mut self, last: u8) {
        let body = self.pending.get(2..).unwrap_or_default();
        if last == b'p' && body == b"!" {
            // A soft reset: the mouse and the screen stay as they are.
            self.on = FLAGS.map(|(_, on)| on);
            return;
        }
        let (b'h' | b'l', Some(numbers)) = (last, body.strip_prefix(b"?")) else {
            return;
        };
        let modes: Vec<u16> = std::str::from_utf8(numbers)
            .unwrap_or_default()
            .split(';')
            .filter_map(|number| number.parse().ok())
            .collect();
        for mode in modes {
            self.set(mode, last == b'h');
        }
    }

    fn set(&mut self, mode: u16, on: bool) {
        let value = on.then_some(mode);
        match mode {
            47 | 1047 | 1049 => self.alternate = value,
            9 | 1000 | 1002 | 1003 => self.mouse = value,
            1006 | 1016 => self.mouse_format = value,
            _ => {
                if let Some(at) = FLAGS.iter().position(|(flag, _)| *flag == mode) {
                    self.on[at] = on;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn after(output: &str) -> String {
        let mut modes = Modes::default();
        modes.read(output.bytes());
        String::from_utf8(modes.prefix()).unwrap()
    }

    #[test]
    fn a_plain_terminal_needs_nothing() {
        assert_eq!(
            after("ls\r\n\x1b[1;32mok\x1b[0m\x1b]0;title\x07\x1b(B$ "),
            ""
        );
    }

    #[test]
    fn remembers_what_is_on_and_forgets_what_was_turned_off() {
        assert_eq!(after("\x1b[?2004h$ "), "\x1b[?2004h");
        assert_eq!(after("\x1b[?2004h$ \x1b[?2004l"), "");
        assert_eq!(after("\x1b[?1049h\x1b[?25l"), "\x1b[?1049h\x1b[?25l");
        assert_eq!(after("\x1b[?1;1004h"), "\x1b[?1h\x1b[?1004h");
        assert_eq!(after("\x1b="), "\x1b[?66h");
        assert_eq!(after("\x1b=\x1b>"), "");
        // Not private modes, or not ones to repeat.
        assert_eq!(after("\x1b[4h\x1b[?2026h\x1b[?3h\x1b[>1u"), "");
    }

    #[test]
    fn has_one_kind_of_mouse_report_at_a_time() {
        assert_eq!(
            after("\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h"),
            "\x1b[?1003h\x1b[?1006h"
        );
        assert_eq!(after("\x1b[?1003h\x1b[?1000l"), "");
    }

    #[test]
    fn follows_resets() {
        let all = "\x1b[?1049h\x1b[?1002h\x1b[?2004h\x1b[?25l";
        assert_eq!(after(&format!("{all}\x1bc")), "");
        assert_eq!(after(&format!("{all}\x1b[!p")), "\x1b[?1049h\x1b[?1002h");
    }

    #[test]
    fn undoes_only_what_is_on() {
        let undo = |output: &str| {
            let mut modes = Modes::default();
            modes.read(output.bytes());
            let undone = String::from_utf8(modes.undo()).unwrap();
            modes.read(undone.bytes());
            assert_eq!(modes, Modes::default(), "after {output:?}");
            undone
        };
        assert_eq!(undo("$ ls"), "\x1b[0m");
        assert_eq!(
            undo("\x1b[?1049h\x1b[?1003h\x1b[?1006h\x1b[?25l\x1b[?1h"),
            "\x1b[0m\x1b[?1049l\x1b[?1003l\x1b[?1006l\x1b[?1l\x1b[?25h"
        );
        assert_eq!(undo("cut \x1b]0;tit"), "\x18\x1b[0m");
    }

    #[test]
    fn does_not_read_modes_inside_a_text_or_a_cancelled_sequence() {
        assert_eq!(after("\x1b]0;[?2004h\x1b\\"), "");
        assert_eq!(after("\x1b[?2004\x18h"), "");
    }

    #[test]
    fn carries_over_a_sequence_that_was_cut() {
        for cut in [
            "\x1b",
            "\x1b[",
            "\x1b[?200",
            "\x1b]8;;http://a",
            "\x1b(",
            "\x1bPq#0",
        ] {
            assert_eq!(after(&format!("text{cut}")), cut);
        }
        assert_eq!(after("\x1b[?1h\x1b[38;5"), "\x1b[?1h\x1b[38;5");
        // Too long to be worth it.
        assert_eq!(after(&format!("\x1bP{}", "x".repeat(MAX_PENDING))), "");
    }
}
