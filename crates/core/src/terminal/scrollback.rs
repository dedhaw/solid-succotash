use std::collections::VecDeque;

use super::modes::Modes;

/// The most recent bytes a terminal produced, up to a fixed limit.
///
/// Trimming is by byte, so the oldest surviving byte can fall in the middle of
/// a character, which shows as one odd character at the start of a replay. For
/// the terminal's modes and a cut escape sequence, see [`Modes`].
///
/// Every byte has a position in the terminal's whole output (`end` counts all
/// bytes ever pushed), so a reader that remembers where it stopped can ask for
/// what came after, and learns when that has already been trimmed away.
pub(super) struct Scrollback {
    bytes: VecDeque<u8>,
    limit: usize,
    end: u64,
    /// As the trimmed bytes left the terminal.
    trimmed: Modes,
}

impl Scrollback {
    pub(super) fn new(limit: usize) -> Self {
        Self {
            bytes: VecDeque::new(),
            limit,
            end: 0,
            trimmed: Modes::default(),
        }
    }

    pub(super) fn push(&mut self, data: &[u8]) {
        self.end += data.len() as u64;
        // Only the tail of an oversized write can survive anyway.
        let (lost, data) = data.split_at(data.len().saturating_sub(self.limit));
        let overflow = (self.bytes.len() + data.len()).saturating_sub(self.limit);
        self.trimmed.read(self.bytes.drain(..overflow));
        self.trimmed.read(lost.iter().copied());
        self.bytes.extend(data);
    }

    /// Everything a client that starts from nothing needs: the bytes kept,
    /// after what puts its screen in the modes they were printed in.
    pub(super) fn replay(&self) -> Vec<u8> {
        let mut out = self.trimmed.prefix();
        out.extend(&self.bytes);
        out
    }

    /// Position just past the newest byte: how many bytes were ever pushed.
    pub(super) fn end(&self) -> u64 {
        self.end
    }

    /// The bytes from position `from` to the end, or `None` when some of them
    /// have been trimmed (the reader fell more than the limit behind).
    pub(super) fn since(&self, from: u64) -> Option<Vec<u8>> {
        let start = self.end - self.bytes.len() as u64;
        if from < start {
            return None;
        }
        let skip = (from - start).min(self.bytes.len() as u64) as usize;
        Some(self.bytes.iter().skip(skip).copied().collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_everything_under_the_limit() {
        let mut scrollback = Scrollback::new(8);
        scrollback.push(b"abc");
        scrollback.push(b"de");
        assert_eq!(scrollback.replay(), b"abcde");
    }

    #[test]
    fn drops_the_oldest_bytes_over_the_limit() {
        let mut scrollback = Scrollback::new(8);
        scrollback.push(b"abcdef");
        scrollback.push(b"ghij");
        assert_eq!(scrollback.replay(), b"cdefghij");
    }

    #[test]
    fn keeps_only_the_tail_of_a_write_larger_than_the_limit() {
        let mut scrollback = Scrollback::new(4);
        scrollback.push(b"xy");
        scrollback.push(b"0123456789");
        assert_eq!(scrollback.replay(), b"6789");
    }

    #[test]
    fn replays_the_modes_that_were_set_in_what_is_gone() {
        let mut scrollback = Scrollback::new(8);
        scrollback.push(b"\x1b[?2004h$ ");
        assert_eq!(scrollback.replay(), b"\x1b[?2004h$ ");
        scrollback.push(b"0123456789");
        assert_eq!(scrollback.replay(), b"\x1b[?2004h23456789");
        // Turned off in what is still kept: the replay turns it off again.
        scrollback.push(b"\x1b[?2004l");
        assert_eq!(scrollback.replay(), b"\x1b[?2004h\x1b[?2004l");
        scrollback.push(b"abcdefgh");
        assert_eq!(scrollback.replay(), b"abcdefgh");
    }

    #[test]
    fn a_saved_replay_is_worth_the_same_when_read_back() {
        let mut first = Scrollback::new(16);
        first.push(b"\x1b[?1049h\x1b[?1003h");
        first.push(b"0123456789abcdef");
        let mut second = Scrollback::new(16);
        second.push(&first.replay());
        assert_eq!(second.replay(), first.replay());
    }

    #[test]
    fn hands_out_what_came_after_a_position_until_that_is_trimmed() {
        let mut scrollback = Scrollback::new(8);
        scrollback.push(b"abcdef");
        assert_eq!(scrollback.end(), 6);
        assert_eq!(scrollback.since(0).as_deref(), Some(&b"abcdef"[..]));
        assert_eq!(scrollback.since(4).as_deref(), Some(&b"ef"[..]));
        assert_eq!(scrollback.since(6).as_deref(), Some(&b""[..]));

        // "ab" is trimmed: a reader still at 0 or 1 has lost bytes.
        scrollback.push(b"ghij");
        assert_eq!(scrollback.end(), 10);
        assert_eq!(scrollback.since(1), None);
        assert_eq!(scrollback.since(2).as_deref(), Some(&b"cdefghij"[..]));
        assert_eq!(scrollback.since(9).as_deref(), Some(&b"j"[..]));

        // Positions keep counting through a write larger than the limit.
        scrollback.push(b"0123456789");
        assert_eq!(scrollback.end(), 20);
        assert_eq!(scrollback.since(10), None);
        assert_eq!(scrollback.since(12).as_deref(), Some(&b"23456789"[..]));
    }
}
