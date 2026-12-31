//! What an agent's own program says it is doing.
//!
//! Claude Code, Codex, opencode and Antigravity ask the terminal once whether
//! it understands OSC 7501, `ESC ] 7501 ; ? ST`. If the terminal answers,
//! they report from then on: `ESC ] 7501 ; state=blocked:kind=permission:… ST`.
//! The daemon is the one that answers, so an agent is heard with no window
//! attached. Nothing here is worked out from silence or from the screen: an
//! agent that reports nothing has no status.

use std::time::{Duration, Instant};

use base64::Engine;
use workspace_protocol::agents::AgentState;

use crate::unseen;

/// Said to an agent that asks whether its reports are understood.
pub(super) const ANSWER: &[u8] = b"\x1b]7501;?\x1b\\";
/// The longest sequence that is read. A longer one is skipped.
const SEQUENCE_MAX: usize = 8 * 1024;
/// How much of an agent's own words is kept, in characters.
const MESSAGE_MAX: usize = 300;

/// Changes of one terminal are announced at most this often. Each one makes
/// every client ask what changed.
const TELL_EVERY: Duration = Duration::from_millis(250);
/// The question is answered at most this often.
const ANSWER_EVERY: Duration = Duration::from_secs(1);

/// Keeps what a program sends from becoming a flood. Whatever writes to the
/// terminal can report and ask, as fast as it prints: a file shown with `cat`
/// is enough. The caller says what time it is.
#[derive(Debug, Default)]
pub(super) struct Pace {
    told: Option<Instant>,
    /// A change was held back: it is announced as soon as it may be.
    owed: bool,
    answered: Option<Instant>,
}

impl Pace {
    /// The report changed. True: announce it now. Otherwise [`Pace::due`]
    /// says when, so the last change is always announced.
    pub(super) fn changed(&mut self, now: Instant) -> bool {
        self.owed = true;
        self.due(now)
    }

    /// Whether a change that was held back is to be announced now.
    pub(super) fn due(&mut self, now: Instant) -> bool {
        let tell = self.owed && over(self.told, TELL_EVERY, now);
        if tell {
            self.owed = false;
            self.told = Some(now);
        }
        tell
    }

    /// The program asks whether it is understood. False: leave it. An answer
    /// not read yet (`waits`) is answer enough, and the answer is the same
    /// text as the question, so a program that prints what it reads asks again.
    pub(super) fn answers(&mut self, now: Instant, waits: bool) -> bool {
        let answer = !waits && over(self.answered, ANSWER_EVERY, now);
        if answer {
            self.answered = Some(now);
        }
        answer
    }
}

fn over(last: Option<Instant>, every: Duration, now: Instant) -> bool {
    last.is_none_or(|last| now.saturating_duration_since(last) >= every)
}

/// One thing an agent said.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Said {
    /// It asks whether its reports are understood.
    Asks,
    Is {
        state: AgentState,
        /// It waits for an answer to a question, not for a permission.
        question: bool,
        /// Its words for what it waits for.
        message: Option<String>,
    },
    /// What it said before no longer holds.
    Nothing,
}

#[derive(Debug, Default)]
enum At {
    #[default]
    Text,
    Escape,
    Sequence,
    /// An escape inside a sequence: its end, if `\` follows.
    SequenceEscape,
}

/// Finds the reports in a program's output, which arrives in pieces that may
/// end anywhere.
#[derive(Debug, Default)]
pub(super) struct Reader {
    at: At,
    sequence: Vec<u8>,
    too_long: bool,
}

impl Reader {
    pub(super) fn read(&mut self, output: &[u8]) -> Vec<Said> {
        let mut said = Vec::new();
        for &byte in output {
            self.at = match (&self.at, byte) {
                (At::Sequence, 0x07) | (At::SequenceEscape, b'\\') => {
                    said.extend(self.end());
                    At::Text
                }
                (At::Sequence, 0x1b) => At::SequenceEscape,
                // Cancelled by the program.
                (At::Sequence, 0x18 | 0x1a) => At::Text,
                (At::Sequence, _) => {
                    if self.sequence.len() < SEQUENCE_MAX {
                        self.sequence.push(byte);
                    } else {
                        self.too_long = true;
                    }
                    At::Sequence
                }
                // The escape did not end the sequence: it starts another one.
                (At::Escape | At::SequenceEscape, b']') => {
                    self.sequence.clear();
                    self.too_long = false;
                    At::Sequence
                }
                (_, 0x1b) => At::Escape,
                _ => At::Text,
            };
        }
        said
    }

    fn end(&self) -> Option<Said> {
        if self.too_long {
            return None;
        }
        parse(
            std::str::from_utf8(&self.sequence)
                .ok()?
                .strip_prefix("7501;")?,
        )
    }
}

fn parse(body: &str) -> Option<Said> {
    if body.trim_start().starts_with('?') {
        return Some(Said::Asks);
    }
    let field = |name: &str| {
        body.split(':')
            .filter_map(|part| part.split_once('='))
            .find_map(|(key, value)| (key == name).then_some(value))
    };
    // About one conversation inside the program (opencode). The program says
    // what it does as a whole as well, without an id.
    if field("id").is_some() {
        return None;
    }
    let state = match field("state")? {
        "working" => AgentState::Working,
        "blocked" => AgentState::Needs,
        "done" => AgentState::Done,
        "idle" => AgentState::Idle,
        "error" => AgentState::Failed,
        "clear" => return Some(Said::Nothing),
        // A state of a later version says nothing we can show.
        _ => return None,
    };
    let needs = state == AgentState::Needs;
    Some(Said::Is {
        state,
        question: needs && field("kind") == Some("question"),
        message: field("msg").filter(|_| needs).and_then(words),
    })
}

/// Base64 to one line of plain text, with nothing in it that does not show or
/// that changes how the rest is read.
fn words(encoded: &str) -> Option<String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .ok()?;
    let text = String::from_utf8(bytes).ok()?;
    let line: Vec<String> = text
        .split(|c: char| c.is_whitespace() || c.is_control())
        .map(seen)
        .filter(|word| !word.is_empty())
        .collect();
    let line: String = line.join(" ").chars().take(MESSAGE_MAX).collect();
    (!line.is_empty()).then_some(line)
}

/// `word` without the characters that hide something.
fn seen(word: &str) -> String {
    let mut word = word.to_string();
    while let Some((at, _)) = unseen::find(&word) {
        word.remove(at);
    }
    word
}

#[cfg(test)]
mod tests {
    use super::*;

    const MS: Duration = Duration::from_millis(1);

    #[test]
    fn a_flood_of_changes_is_told_four_times_a_second_and_the_last_one_always() {
        let start = Instant::now();
        let mut pace = Pace::default();
        assert!(pace.changed(start), "the first one at once");
        // One each millisecond, for a second.
        let told = (1..1000)
            .filter(|&at| pace.changed(start + MS * at) || pace.due(start + MS * at))
            .count();
        assert_eq!(told, 3);
        // The last change was held back. It is told once, and only once.
        assert!(!pace.due(start + MS * 999));
        assert!(pace.due(start + MS * 1000));
        assert!(!pace.due(start + MS * 5000));
        // After a quiet time a change is told at once again.
        assert!(pace.changed(start + MS * 5000));
    }

    #[test]
    fn it_is_answered_once_a_second_and_not_while_an_answer_waits() {
        let start = Instant::now();
        let mut pace = Pace::default();
        assert!(pace.answers(start, false));
        assert!(!pace.answers(start + MS * 999, false));
        assert!(!pace.answers(start + MS * 1500, true));
        assert!(pace.answers(start + MS * 1500, false));
    }

    fn is(state: AgentState) -> Said {
        Said::Is {
            state,
            question: false,
            message: None,
        }
    }

    fn needs(question: bool, message: Option<&str>) -> Said {
        Said::Is {
            state: AgentState::Needs,
            question,
            message: message.map(str::to_string),
        }
    }

    fn read(output: &str) -> Vec<Said> {
        Reader::default().read(output.as_bytes())
    }

    /// Recorded: Claude Code 2.1.352 asked to run a command, then to ask a question.
    const CLAUDE: &str = "\x1b]0;\u{2733} Claude Code\x07\x1b]7501;?\x1b\\\x1b[2J\
        \x1b]7501;state=idle:app=claude-code\x1b\\text\
        \x1b]7501;state=working:app=claude-code\x1b\\\
        \x1b]7501;state=blocked:app=claude-code:kind=permission:msg=YXBwcm92ZSBCYXNoOiB0b3VjaCBtYWRlLWJ5LXlvdS50eHQ=\x1b\\\
        \x1b]7501;state=working:app=claude-code\x1b\\\
        \x1b]7501;state=done:app=claude-code\x1b\\\
        \x1b]7501;state=blocked:app=claude-code:kind=question:msg=YW5zd2VyOiBSZWQgb3IgYmx1ZT8gKFJlZCDCtyBCbHVlKQ==\x1b\\\
        \x1b]7501;state=clear\x1b\\";

    #[test]
    fn claude_code_says_when_it_works_waits_and_is_done() {
        assert_eq!(
            read(CLAUDE),
            [
                Said::Asks,
                is(AgentState::Idle),
                is(AgentState::Working),
                needs(false, Some("approve Bash: touch made-by-you.txt")),
                is(AgentState::Working),
                is(AgentState::Done),
                needs(true, Some("answer: Red or blue? (Red \u{b7} Blue)")),
                Said::Nothing,
            ]
        );
    }

    #[test]
    fn output_cut_anywhere_says_the_same() {
        let whole = read(CLAUDE);
        for size in 1..60 {
            let mut reader = Reader::default();
            let said: Vec<Said> = CLAUDE
                .as_bytes()
                .chunks(size)
                .flat_map(|piece| reader.read(piece))
                .collect();
            assert_eq!(said, whole, "in pieces of {size}");
        }
    }

    /// Recorded: Codex, which gives no words, and Antigravity.
    #[test]
    fn codex_and_antigravity_say_when_they_wait() {
        assert_eq!(
            read("\x07\x1b]7501;state=blocked:app=codex:kind=permission\x1b\\"),
            [needs(false, None)]
        );
        assert_eq!(
            read(
                "\x1b]7501;state=blocked:kind=question:app=antigravity:msg=UmVkIG9yIGJsdWU/\x1b\\\
                 \x1b]7501;state=done:app=antigravity:msg=T0s=\x1b\\"
            ),
            // What it answered is not something it waits for.
            [needs(true, Some("Red or blue?")), is(AgentState::Done)]
        );
    }

    /// Recorded: opencode says everything twice, once for the conversation.
    #[test]
    fn a_report_about_one_conversation_of_opencode_is_left_out() {
        assert_eq!(
            read(
                "\x1b]7501;state=blocked:kind=permission:app=opencode:msg=UGVybWlzc2lvbiBuZWVkcyBpbnB1dA==\x1b\\\
                 \x1b]7501;state=blocked:id=ses_d3:kind=permission:app=opencode\x1b\\\
                 \x1b]7501;state=clear:id=ses_d3\x1b\\\
                 \x1b]7501;state=idle:app=opencode\x1b\\"
            ),
            [
                needs(false, Some("Permission needs input")),
                is(AgentState::Idle)
            ]
        );
    }

    #[test]
    fn anything_else_says_nothing() {
        for output in [
            "Do you want to proceed? 1. Yes 2. No\x07",
            "\x1b]0;needs you\x07",
            "\x1b]75011;state=blocked\x07",
            "\x1b]7501;state=thinking\x07",
            "\x1b]7501;state=blocked\x18 cancelled\x07",
            "\x1b]7501;state=blocked and never ended",
            "\x1b]7501;state=blocked\x1b[0m\x07",
        ] {
            assert_eq!(read(output), [], "{output:?}");
        }
    }

    #[test]
    fn a_sequence_too_long_to_keep_is_skipped_and_the_next_one_read() {
        let long = "x".repeat(SEQUENCE_MAX * 2);
        assert_eq!(
            read(&format!(
                "\x1b]7501;state=blocked:msg={long}\x07\x1b]7501;state=done\x07"
            )),
            [is(AgentState::Done)]
        );
    }

    #[test]
    fn words_are_one_short_line_with_no_control_characters() {
        let encode = |text: &str| base64::engine::general_purpose::STANDARD.encode(text);
        assert_eq!(
            words(&encode("run:\n  rm\x1b[31m x")).as_deref(),
            Some("run: rm [31m x")
        );
        assert_eq!(
            words(&encode(&"a".repeat(MESSAGE_MAX + 5))).map(|text| text.len()),
            Some(MESSAGE_MAX)
        );
        assert_eq!(words(&encode(" \n")), None);
        assert_eq!(words("not base64!"), None);
        // Turned around, invisible, a blank that is a letter, a space that is none.
        assert_eq!(
            words(&encode("run \u{202e}cod\u{200b}.exe \u{3164} rm\u{a0}x")).as_deref(),
            Some("run cod.exe rm x")
        );
        assert_eq!(words(&encode("\u{202e}\u{2066}")), None);
    }
}
