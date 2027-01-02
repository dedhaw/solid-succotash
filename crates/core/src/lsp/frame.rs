//! How messages travel on a language server's pipes: a header that says how
//! many bytes follow, an empty line, then that many bytes of JSON.

use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt};

/// The longest message taken from a server. The largest real ones are a few
/// megabytes (every completion of a big crate, with its documentation).
const MAX_BYTES: usize = 64 * 1024 * 1024;
/// The longest header line. Real ones are under a hundred bytes.
const MAX_HEADER: u64 = 1024;

/// One message with its header, as a server wants it.
pub(super) fn write(message: &str) -> Vec<u8> {
    let mut framed = format!("Content-Length: {}\r\n\r\n", message.len()).into_bytes();
    framed.extend_from_slice(message.as_bytes());
    framed
}

fn invalid(message: &str) -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::InvalidData, message.to_string())
}

/// Reads the next message. `None` at the end of the stream, when it comes
/// between two messages.
pub(super) async fn read<R: AsyncBufRead + Unpin>(from: &mut R) -> std::io::Result<Option<String>> {
    let mut length: Option<usize> = None;
    let mut first = true;
    loop {
        let mut line = Vec::new();
        let read = (&mut *from)
            .take(MAX_HEADER)
            .read_until(b'\n', &mut line)
            .await?;
        if read == 0 {
            return match first {
                true => Ok(None),
                false => Err(std::io::ErrorKind::UnexpectedEof.into()),
            };
        }
        first = false;
        if line.last() != Some(&b'\n') {
            return Err(invalid("a header line is too long or cut short"));
        }
        let line = String::from_utf8_lossy(&line);
        let line = line.trim_end_matches(['\r', '\n']);
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("content-length") {
                let value = value.trim().parse();
                length = Some(value.map_err(|_| invalid("a length that is no number"))?);
            }
        }
    }
    let length = length.ok_or_else(|| invalid("a message without a length"))?;
    if length > MAX_BYTES {
        return Err(invalid("a message that is too large"));
    }
    let mut body = vec![0; length];
    from.read_exact(&mut body).await?;
    String::from_utf8(body)
        .map(Some)
        .map_err(|_| invalid("a message that is not UTF-8"))
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn all(bytes: &[u8]) -> Vec<std::io::Result<Option<String>>> {
        let mut from = tokio::io::BufReader::new(bytes);
        let mut read_all = Vec::new();
        loop {
            let next = read(&mut from).await;
            let done = !matches!(next, Ok(Some(_)));
            read_all.push(next);
            if done {
                return read_all;
            }
        }
    }

    #[tokio::test]
    async fn what_is_written_is_read_back_one_message_at_a_time() {
        let mut bytes = write(r#"{"id":1}"#);
        // Counted in bytes, not characters.
        bytes.extend(write(r#"{"text":"é→"}"#));
        let read_all = all(&bytes).await;
        assert_eq!(read_all.len(), 3);
        assert_eq!(
            read_all[0].as_ref().unwrap().as_deref(),
            Some(r#"{"id":1}"#)
        );
        assert_eq!(
            read_all[1].as_ref().unwrap().as_deref(),
            Some(r#"{"text":"é→"}"#)
        );
        assert_eq!(read_all[2].as_ref().unwrap(), &None);
    }

    #[tokio::test]
    async fn other_headers_and_any_case_are_taken() {
        let bytes =
            b"Content-Type: application/vscode-jsonrpc; charset=utf-8\r\ncontent-length: 2\r\n\r\n{}";
        assert_eq!(all(bytes).await[0].as_ref().unwrap().as_deref(), Some("{}"));
    }

    #[tokio::test]
    async fn what_is_not_the_protocol_is_an_error_and_not_a_wait() {
        for bytes in [
            &b"hello\n"[..],
            b"\r\n{}",
            b"Content-Length: many\r\n\r\n{}",
            b"Content-Length: 10\r\n\r\n{}",
            b"Content-Length: 99999999999\r\n\r\n{}",
            b"Content-Length: 2\r\n",
            b"Content-Length: 2\r\n\r\n\xff\xfe",
        ] {
            let read_all = all(bytes).await;
            assert!(read_all.last().unwrap().is_err(), "{bytes:?}");
        }
        let long = [b'x'; 4000];
        assert!(all(&long).await[0].is_err());
    }
}
