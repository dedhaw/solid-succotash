use std::collections::VecDeque;

/// The most recent bytes a terminal produced, up to a fixed limit.
///
/// Trimming is by byte, so the oldest surviving byte can fall in the middle of
/// a character or an escape sequence. Terminal emulators recover from that
/// within a few bytes, and it only ever affects the very start of a replay.
///
/// Every byte has a position in the terminal's whole output (`end` counts all
/// bytes ever pushed), so a reader that remembers where it stopped can ask for
/// what came after, and learns when that has already been trimmed away.
pub(super) struct Scrollback {
    bytes: VecDeque<u8>,
    limit: usize,
    end: u64,
}

impl Scrollback {
    pub(super) fn new(limit: usize) -> Self {
        Self {
            bytes: VecDeque::new(),
            limit,
            end: 0,
        }
    }

    pub(super) fn push(&mut self, data: &[u8]) {
        self.end += data.len() as u64;
        // Only the tail of an oversized write can survive anyway.
        let data = &data[data.len().saturating_sub(self.limit)..];
        let overflow = (self.bytes.len() + data.len()).saturating_sub(self.limit);
        self.bytes.drain(..overflow);
        self.bytes.extend(data);
    }

    pub(super) fn to_vec(&self) -> Vec<u8> {
        self.bytes.iter().copied().collect()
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
        assert_eq!(scrollback.to_vec(), b"abcde");
    }

    #[test]
    fn drops_the_oldest_bytes_over_the_limit() {
        let mut scrollback = Scrollback::new(8);
        scrollback.push(b"abcdef");
        scrollback.push(b"ghij");
        assert_eq!(scrollback.to_vec(), b"cdefghij");
    }

    #[test]
    fn keeps_only_the_tail_of_a_write_larger_than_the_limit() {
        let mut scrollback = Scrollback::new(4);
        scrollback.push(b"xy");
        scrollback.push(b"0123456789");
        assert_eq!(scrollback.to_vec(), b"6789");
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
