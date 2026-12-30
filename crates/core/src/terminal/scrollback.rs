use std::collections::VecDeque;

/// The most recent bytes a terminal produced, up to a fixed limit.
///
/// Trimming is by byte, so the oldest surviving byte can fall in the middle of
/// a character or an escape sequence. Terminal emulators recover from that
/// within a few bytes, and it only ever affects the very start of a replay.
pub(super) struct Scrollback {
    bytes: VecDeque<u8>,
    limit: usize,
}

impl Scrollback {
    pub(super) fn new(limit: usize) -> Self {
        Self {
            bytes: VecDeque::new(),
            limit,
        }
    }

    pub(super) fn push(&mut self, data: &[u8]) {
        // Only the tail of an oversized write can survive anyway.
        let data = &data[data.len().saturating_sub(self.limit)..];
        let overflow = (self.bytes.len() + data.len()).saturating_sub(self.limit);
        self.bytes.drain(..overflow);
        self.bytes.extend(data);
    }

    pub(super) fn to_vec(&self) -> Vec<u8> {
        self.bytes.iter().copied().collect()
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
}
