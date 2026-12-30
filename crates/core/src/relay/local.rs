//! One HTTP/1.1 exchange with the local daemon over a plain socket, used for
//! forwarded requests that carry a body.
//!
//! The daemon may answer before it has read the whole body (a missing token,
//! a body over a route's limit) and then hang up. A general HTTP client
//! reports that as a failed send and loses the answer. Here the response is
//! read while the body is being written, and a failed write is not an error
//! by itself, so the caller gets the daemon's own answer every time.

use std::time::Duration;

use reqwest::header::{HeaderName, HeaderValue};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
};
use workspace_protocol::relay::Header;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// A response head (status line and headers) may not be longer than this.
const MAX_HEAD_BYTES: usize = 64 * 1024;

#[derive(Debug, PartialEq)]
pub(super) struct Answer {
    pub status: u16,
    pub headers: Vec<Header>,
    pub body: Vec<u8>,
}

#[derive(Debug, PartialEq)]
pub(super) enum Failure {
    /// Nothing is listening at the local address.
    Connect,
    /// The forwarded request cannot be written as HTTP.
    InvalidRequest,
    /// The connection ended with no answer, or part of one.
    Closed,
    /// What came back is not an HTTP response.
    Malformed,
    /// The response body is over the relay's limit.
    TooLarge,
}

/// Where a request goes, taken apart from `{local_url}{path}`.
pub(super) struct Target {
    /// `host:port` to connect to, also sent as the `Host` header.
    authority: String,
    /// Path and query as they go on the request line.
    path: String,
}

impl Target {
    /// `None` unless the URL is plain `http://`.
    pub(super) fn parse(url: &str) -> Option<Self> {
        let url = url::Url::parse(url).ok()?;
        if url.scheme() != "http" {
            return None;
        }
        let authority = format!("{}:{}", url.host_str()?, url.port_or_known_default()?);
        // Parsing percent-encodes anything that could not go on a request
        // line (spaces, control characters).
        let path = url[url::Position::BeforePath..url::Position::AfterQuery].to_string();
        Some(Self { authority, path })
    }
}

/// Sends the request and returns the daemon's answer.
pub(super) async fn exchange(
    target: &Target,
    method: &str,
    headers: &[Header],
    body: &[u8],
    max_body_bytes: u64,
) -> Result<Answer, Failure> {
    let mut head = format!(
        "{method} {} HTTP/1.1\r\nhost: {}\r\nconnection: close\r\ncontent-length: {}\r\n",
        target.path,
        target.authority,
        body.len()
    )
    .into_bytes();
    for (name, value) in headers {
        // The same checks an HTTP client makes, so a header cannot smuggle a
        // line break into the request.
        let (Ok(name), Ok(value)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(value),
        ) else {
            return Err(Failure::InvalidRequest);
        };
        head.extend_from_slice(name.as_str().as_bytes());
        head.extend_from_slice(b": ");
        head.extend_from_slice(value.as_bytes());
        head.extend_from_slice(b"\r\n");
    }
    head.extend_from_slice(b"\r\n");

    let stream = tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(&target.authority))
        .await
        .map_err(|_| Failure::Connect)?
        .map_err(|_| Failure::Connect)?;
    let (mut reader, mut writer) = stream.into_split();

    let write = async {
        writer.write_all(&head).await?;
        writer.write_all(body).await?;
        writer.flush().await
    };
    tokio::pin!(write);
    let mut writing = true;
    let mut received = Vec::new();
    let mut chunk = vec![0u8; 64 * 1024];
    let head_only = method.eq_ignore_ascii_case("HEAD");

    loop {
        tokio::select! {
            biased;
            read = reader.read(&mut chunk) => match read {
                // The end, or a reset: whatever arrived first is the answer.
                Ok(0) | Err(_) => {
                    return parse(&received, true, head_only, max_body_bytes)?
                        .ok_or(Failure::Closed);
                }
                Ok(n) => {
                    received.extend_from_slice(&chunk[..n]);
                    if let Some(answer) = parse(&received, false, head_only, max_body_bytes)? {
                        return Ok(answer);
                    }
                }
            },
            // A failed write means the daemon stopped reading. Its answer, if
            // it sent one, is still on the read side.
            _ = &mut write, if writing => writing = false,
        }
    }
}

/// Reads a response out of what has arrived so far. `Ok(None)` means more is
/// needed; `ended` says no more will come.
fn parse(
    received: &[u8],
    ended: bool,
    head_only: bool,
    max_body_bytes: u64,
) -> Result<Option<Answer>, Failure> {
    let mut rest = received;
    // Interim responses (`100 Continue`) come before the real one.
    let (status, headers) = loop {
        let Some(end) = find(rest, b"\r\n\r\n") else {
            return if rest.len() > MAX_HEAD_BYTES {
                Err(Failure::Malformed)
            } else {
                Ok(None)
            };
        };
        let head = std::str::from_utf8(&rest[..end]).map_err(|_| Failure::Malformed)?;
        rest = &rest[end + 4..];
        let mut lines = head.split("\r\n");
        let status = lines
            .next()
            .filter(|line| line.starts_with("HTTP/1."))
            .and_then(|line| line.split(' ').nth(1))
            .and_then(|code| code.parse::<u16>().ok())
            .filter(|code| (100..600).contains(code))
            .ok_or(Failure::Malformed)?;
        if status >= 200 {
            let headers = lines
                .map(|line| {
                    let (name, value) = line.split_once(':')?;
                    Some((name.trim().to_ascii_lowercase(), value.trim().to_string()))
                })
                .collect::<Option<Vec<Header>>>()
                .ok_or(Failure::Malformed)?;
            break (status, headers);
        }
    };

    let header = |wanted: &str| {
        headers
            .iter()
            .find(|(name, _)| name == wanted)
            .map(|(_, value)| value.as_str())
    };
    let limit = usize::try_from(max_body_bytes).unwrap_or(usize::MAX);
    let body = if head_only || status == 204 || status == 304 {
        Some(Vec::new())
    } else if header("transfer-encoding").is_some_and(|value| {
        value
            .rsplit(',')
            .next()
            .is_some_and(|last| last.trim().eq_ignore_ascii_case("chunked"))
    }) {
        dechunk(rest, limit)?
    } else if let Some(length) = header("content-length") {
        let length: usize = length.parse().map_err(|_| Failure::Malformed)?;
        if length > limit {
            return Err(Failure::TooLarge);
        }
        rest.get(..length).map(<[u8]>::to_vec)
    } else if rest.len() > limit {
        return Err(Failure::TooLarge);
    } else {
        // No length given: the body is everything up to the end.
        ended.then(|| rest.to_vec())
    };
    Ok(body.map(|body| Answer {
        status,
        headers,
        body,
    }))
}

/// Decodes a chunked body. `Ok(None)` until the last chunk has arrived.
fn dechunk(mut rest: &[u8], limit: usize) -> Result<Option<Vec<u8>>, Failure> {
    let mut chunks = Vec::new();
    let mut total = 0usize;
    loop {
        let Some(line_end) = find(rest, b"\r\n") else {
            // A chunk size line is a few bytes long.
            return if rest.len() > 1024 {
                Err(Failure::Malformed)
            } else {
                Ok(None)
            };
        };
        let line = std::str::from_utf8(&rest[..line_end]).map_err(|_| Failure::Malformed)?;
        // Anything after `;` is a chunk extension, which nothing here uses.
        let size = line.split(';').next().unwrap_or_default().trim();
        let size = usize::from_str_radix(size, 16).map_err(|_| Failure::Malformed)?;
        rest = &rest[line_end + 2..];
        if size == 0 {
            // Trailers, if any, are not passed on.
            return Ok(Some(chunks.concat()));
        }
        total = total.saturating_add(size);
        if total > limit {
            return Err(Failure::TooLarge);
        }
        let Some(after) = size.checked_add(2).filter(|after| rest.len() >= *after) else {
            return Ok(None);
        };
        if &rest[size..after] != b"\r\n" {
            return Err(Failure::Malformed);
        }
        chunks.push(&rest[..size]);
        rest = &rest[after..];
    }
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

#[cfg(test)]
mod tests {
    use tokio::net::TcpListener;

    use super::*;

    const LIMIT: u64 = 1024;

    fn complete(raw: &str) -> Result<Option<Answer>, Failure> {
        parse(raw.as_bytes(), true, false, LIMIT)
    }

    #[test]
    fn a_response_with_a_length_is_complete_once_the_body_is_in() {
        let raw = b"HTTP/1.1 413 Payload Too Large\r\nContent-Type: text/plain\r\ncontent-length: 5\r\n\r\nhello";
        for cut in 0..raw.len() {
            assert_eq!(parse(&raw[..cut], false, false, LIMIT), Ok(None), "{cut}");
        }
        let answer = parse(raw, false, false, LIMIT).unwrap().unwrap();
        assert_eq!(answer.status, 413);
        assert_eq!(
            answer.headers,
            vec![
                ("content-type".to_string(), "text/plain".to_string()),
                ("content-length".to_string(), "5".to_string()),
            ]
        );
        assert_eq!(answer.body, b"hello");
        // Cut short by the connection ending, it is no answer at all.
        assert_eq!(parse(&raw[..raw.len() - 1], true, false, LIMIT), Ok(None));
    }

    #[test]
    fn chunked_bodies_are_decoded() {
        let raw = "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n\
                   5\r\nhello\r\n6;note=1\r\n world\r\n0\r\n\r\n";
        for cut in 0..raw.len() - 2 {
            assert_eq!(
                parse(&raw.as_bytes()[..cut], false, false, LIMIT),
                Ok(None),
                "{cut}"
            );
        }
        assert_eq!(complete(raw).unwrap().unwrap().body, b"hello world");
        let broken = "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n5\r\nhelloXX";
        assert_eq!(complete(broken), Err(Failure::Malformed));
        let not_hex = "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\nzz\r\n";
        assert_eq!(complete(not_hex), Err(Failure::Malformed));
    }

    #[test]
    fn a_body_with_no_length_runs_to_the_end_of_the_connection() {
        let raw = "HTTP/1.1 200 OK\r\n\r\nall of it";
        assert_eq!(parse(raw.as_bytes(), false, false, LIMIT), Ok(None));
        assert_eq!(complete(raw).unwrap().unwrap().body, b"all of it");
    }

    #[test]
    fn interim_responses_and_bodiless_statuses_are_handled() {
        let raw = "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 204 No Content\r\nx-a: b\r\n\r\n";
        let answer = parse(raw.as_bytes(), false, false, LIMIT).unwrap().unwrap();
        assert_eq!((answer.status, answer.body.len()), (204, 0));
        // A HEAD response states a length and carries no body.
        let head = "HTTP/1.1 200 OK\r\ncontent-length: 500\r\n\r\n";
        let answer = parse(head.as_bytes(), false, true, LIMIT).unwrap().unwrap();
        assert_eq!((answer.status, answer.body.len()), (200, 0));
    }

    #[test]
    fn bodies_over_the_limit_are_refused_however_they_are_framed() {
        let big = "x".repeat(LIMIT as usize + 1);
        let declared = "HTTP/1.1 200 OK\r\ncontent-length: 1025\r\n\r\n";
        assert_eq!(complete(declared), Err(Failure::TooLarge));
        let chunked = format!("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n401\r\n{big}");
        assert_eq!(complete(&chunked), Err(Failure::TooLarge));
        let unframed = format!("HTTP/1.1 200 OK\r\n\r\n{big}");
        assert_eq!(complete(&unframed), Err(Failure::TooLarge));
        // A chunk size that overflows is refused, not trusted.
        let huge = "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\nffffffffffffffff\r\n";
        assert_eq!(complete(huge), Err(Failure::TooLarge));
    }

    #[test]
    fn what_is_not_http_is_malformed() {
        assert_eq!(complete("SSH-2.0-OpenSSH\r\n\r\n"), Err(Failure::Malformed));
        assert_eq!(
            complete("HTTP/1.1 abc Nope\r\n\r\n"),
            Err(Failure::Malformed)
        );
        assert_eq!(
            complete("HTTP/1.1 200 OK\r\nno colon here\r\n\r\n"),
            Err(Failure::Malformed)
        );
        let endless = "x".repeat(MAX_HEAD_BYTES + 1);
        assert_eq!(
            parse(endless.as_bytes(), false, false, LIMIT),
            Err(Failure::Malformed)
        );
        // Nothing at all, or half a head, is a closed connection.
        assert_eq!(complete(""), Ok(None));
        assert_eq!(complete("HTTP/1.1 200 OK\r\n"), Ok(None));
    }

    #[test]
    fn only_plain_http_urls_are_targets() {
        let target = Target::parse("http://127.0.0.1:7433/api/x y?q=a b").unwrap();
        assert_eq!(target.authority, "127.0.0.1:7433");
        assert_eq!(target.path, "/api/x%20y?q=a%20b");
        assert_eq!(
            Target::parse("http://[::1]:7433/").unwrap().authority,
            "[::1]:7433"
        );
        assert_eq!(
            Target::parse("http://localhost/x").unwrap().authority,
            "localhost:80"
        );
        assert!(Target::parse("https://127.0.0.1:7433/").is_none());
        assert!(Target::parse("not a url").is_none());
    }

    /// A server that answers once it has the request head and hangs up with
    /// the body unread, which resets the connection under the client.
    async fn hasty_server(answer: &'static [u8]) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut seen = Vec::new();
                let mut buffer = [0u8; 4096];
                while find(&seen, b"\r\n\r\n").is_none() {
                    match stream.read(&mut buffer).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => seen.extend_from_slice(&buffer[..n]),
                    }
                }
                let _ = stream.write_all(answer).await;
            }
        });
        format!("http://{addr}/upload")
    }

    #[tokio::test]
    async fn an_answer_sent_before_the_body_was_read_is_not_lost() {
        let url =
            hasty_server(b"HTTP/1.1 413 Payload Too Large\r\ncontent-length: 9\r\n\r\ntoo large")
                .await;
        let target = Target::parse(&url).unwrap();
        let body = vec![b'a'; 6 * 1024 * 1024];
        for _ in 0..20 {
            let answer = exchange(&target, "POST", &[], &body, LIMIT).await.unwrap();
            assert_eq!(
                (answer.status, answer.body.as_slice()),
                (413, &b"too large"[..])
            );
        }
    }

    #[tokio::test]
    async fn a_connection_closed_with_no_answer_is_reported_as_that() {
        let url = hasty_server(b"").await;
        let target = Target::parse(&url).unwrap();
        let body = vec![b'a'; 6 * 1024 * 1024];
        assert_eq!(
            exchange(&target, "POST", &[], &body, LIMIT).await,
            Err(Failure::Closed)
        );
    }

    #[tokio::test]
    async fn nothing_listening_is_a_connect_failure() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        drop(listener);
        let target = Target::parse(&url).unwrap();
        assert_eq!(
            exchange(&target, "POST", &[], b"x", LIMIT).await,
            Err(Failure::Connect)
        );
    }

    #[tokio::test]
    async fn a_header_cannot_carry_a_line_break_into_the_request() {
        let target = Target::parse("http://127.0.0.1:9/").unwrap();
        let headers = vec![("x-a".to_string(), "b\r\nx-injected: 1".to_string())];
        assert_eq!(
            exchange(&target, "POST", &headers, b"x", LIMIT).await,
            Err(Failure::InvalidRequest)
        );
    }
}
