//! Wire types for the `relay` feature.
//!
//! Two separate conversations are described here:
//!
//! 1. **Daemon API** (`/api/relay/...`): [`RelayStatus`], [`ConnectRequest`].
//!    This is what the desktop app uses to connect a daemon to a relay.
//! 2. **Relay link**: the JSON frames exchanged over the WebSocket between a
//!    relay server and a daemon, [`RelayToDaemon`] and [`DaemonToRelay`]. Each
//!    frame is one WebSocket text message. Bodies are base64 (see [`b64`]).
//!
//! See `docs/features/relay.md` for the whole picture.

use serde::{Deserialize, Serialize};

/// Path on the relay server where a daemon registers (WebSocket upgrade).
/// The machine id goes in the `machine_id` query parameter and the
/// registration secret in `Authorization: Bearer <secret>`.
pub const REGISTER_PATH: &str = "/register";

/// Prefix of the relay's forwarding endpoint: `ANY /m/{machine_id}/{*path}`.
pub const FORWARD_PREFIX: &str = "/m";

/// Response header the relay sets on errors it produced itself, so a client
/// can tell "the relay could not reach the daemon" from "the daemon said no".
pub const RELAY_ERROR_HEADER: &str = "x-workspace-relay-error";

/// Shortest and longest machine id the relay accepts.
pub const MACHINE_ID_MIN_LEN: usize = 16;
pub const MACHINE_ID_MAX_LEN: usize = 64;

/// True if `id` is acceptable as a machine id: 16 to 64 characters from
/// `A-Z a-z 0-9 - _`. Machine ids appear in URLs, so they must be URL-safe,
/// and long enough that they cannot be guessed.
pub fn is_valid_machine_id(id: &str) -> bool {
    (MACHINE_ID_MIN_LEN..=MACHINE_ID_MAX_LEN).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

// ---------------------------------------------------------------------------
// Daemon API
// ---------------------------------------------------------------------------

/// Where the daemon's link to the relay stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RelayState {
    /// Not trying to reach a relay.
    Disconnected,
    /// Trying (or retrying) to reach the relay.
    Connecting,
    /// Registered; requests sent to `public_url` reach this daemon.
    Connected,
}

/// Body of `GET /api/relay/status`, the response of connect and disconnect,
/// and the payload of the `relay`/`status` event. Never contains a secret.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelayStatus {
    pub state: RelayState,
    /// Base URL of the relay, e.g. `https://relay.example.com`.
    pub relay_url: Option<String>,
    /// This daemon's id on the relay. Treat it like a password hint: it is
    /// part of the public URL.
    pub machine_id: Option<String>,
    /// `{relay_url}/m/{machine_id}`: what a cloud agent uses as the daemon's
    /// base URL. Present whenever both parts are known, connected or not.
    pub public_url: Option<String>,
    /// Where forwarded requests are replayed, e.g. `http://127.0.0.1:7433`.
    pub local_url: Option<String>,
    /// Name of the environment variable the registration secret is read from,
    /// if one is configured.
    pub secret_env: Option<String>,
    /// True if a registration secret is available (from the environment
    /// variable, or held in memory since the last connect).
    pub has_secret: bool,
    /// True if the relay URL is plain `http`/`ws` to a host that is not this
    /// machine: the secret and all traffic cross the network unencrypted.
    pub insecure: bool,
    /// Why the last attempt failed, in plain words.
    pub last_error: Option<String>,
    /// When the current connection was established (ms since the Unix epoch).
    pub connected_at_ms: Option<u64>,
}

/// Body of `POST /api/relay/connect`. Every field is optional: anything left
/// out falls back to what was used last time.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConnectRequest {
    /// `https://`, `http://`, `wss://` or `ws://` URL of the relay.
    #[serde(default)]
    pub relay_url: Option<String>,
    /// The relay's registration secret. Held in memory only, never written
    /// to disk; it has to be supplied again after the daemon restarts.
    #[serde(default)]
    pub secret: Option<String>,
    /// Name of an environment variable (of the daemon process) holding the
    /// registration secret. Only the name is saved.
    #[serde(default)]
    pub secret_env: Option<String>,
    /// Use this machine id instead of the saved or generated one.
    #[serde(default)]
    pub machine_id: Option<String>,
    /// Where the daemon can reach itself. Defaults to `http://<Host header>`
    /// of the connect request.
    #[serde(default)]
    pub local_url: Option<String>,
}

// ---------------------------------------------------------------------------
// Relay link frames
// ---------------------------------------------------------------------------

/// A header as `[name, value]`. Headers whose value is not valid UTF-8 are
/// not forwarded.
pub type Header = (String, String);

/// Frames the relay sends to a daemon.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum RelayToDaemon {
    /// First frame after a successful registration.
    Hello {
        machine_id: String,
        /// Largest request or response body the relay will carry, in bytes.
        max_body_bytes: u64,
    },
    /// An HTTP request to replay against the local daemon.
    Request(ForwardedRequest),
    /// The client stopped waiting (timeout); the daemon may drop the request.
    Cancel { id: String },
}

/// Frames a daemon sends to the relay.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum DaemonToRelay {
    /// The local daemon's answer to the request with the same `id`.
    Response(ForwardedResponse),
    /// The request could not be replayed at all (the relay answers 502).
    Error { id: String, message: String },
}

impl DaemonToRelay {
    /// The request id this frame answers.
    pub fn id(&self) -> &str {
        match self {
            Self::Response(response) => &response.id,
            Self::Error { id, .. } => id,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ForwardedRequest {
    /// Chosen by the relay; unique per connection.
    pub id: String,
    /// `GET`, `POST`, ...
    pub method: String,
    /// Path and query as the daemon should see them, e.g. `/api/terminal?x=1`.
    /// Always starts with `/`.
    pub path: String,
    #[serde(default)]
    pub headers: Vec<Header>,
    #[serde(default, with = "b64", skip_serializing_if = "Vec::is_empty")]
    pub body: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ForwardedResponse {
    pub id: String,
    pub status: u16,
    #[serde(default)]
    pub headers: Vec<Header>,
    #[serde(default, with = "b64", skip_serializing_if = "Vec::is_empty")]
    pub body: Vec<u8>,
}

/// Headers that describe one hop of a connection and so are never forwarded
/// in either direction, plus `host` and `content-length`, which the receiving
/// side recomputes.
pub fn is_forwardable_header(name: &str) -> bool {
    const SKIP: [&str; 10] = [
        "connection",
        "content-length",
        "host",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
    ];
    !SKIP.iter().any(|skip| name.eq_ignore_ascii_case(skip))
}

/// Standard base64 (RFC 4648, with padding), and a serde adapter for
/// `Vec<u8>` fields: `#[serde(with = "b64")]`.
///
/// Implemented here so the relay server, which stays dependency-light, and
/// the daemon share one codec.
pub mod b64 {
    use serde::{Deserialize, Deserializer, Serializer};

    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

    pub fn encode(bytes: &[u8]) -> String {
        let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
        for chunk in bytes.chunks(3) {
            let b = [
                chunk[0],
                chunk.get(1).copied().unwrap_or(0),
                chunk.get(2).copied().unwrap_or(0),
            ];
            let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
            out.push(ALPHABET[(n >> 18) as usize & 63] as char);
            out.push(ALPHABET[(n >> 12) as usize & 63] as char);
            out.push(if chunk.len() > 1 {
                ALPHABET[(n >> 6) as usize & 63] as char
            } else {
                '='
            });
            out.push(if chunk.len() > 2 {
                ALPHABET[n as usize & 63] as char
            } else {
                '='
            });
        }
        out
    }

    fn value(c: u8) -> Option<u32> {
        match c {
            b'A'..=b'Z' => Some(u32::from(c - b'A')),
            b'a'..=b'z' => Some(u32::from(c - b'a') + 26),
            b'0'..=b'9' => Some(u32::from(c - b'0') + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }

    /// Decodes padded standard base64. Returns `None` for anything else.
    pub fn decode(text: &str) -> Option<Vec<u8>> {
        let bytes = text.as_bytes();
        if !bytes.len().is_multiple_of(4) {
            return None;
        }
        let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
        let last = bytes.len().saturating_sub(4);
        for (start, chunk) in bytes.chunks(4).enumerate().map(|(i, c)| (i * 4, c)) {
            let padding = chunk.iter().rev().take_while(|&&c| c == b'=').count();
            // Padding is only legal at the very end, and at most two characters.
            if padding > 2 || (padding > 0 && start != last) {
                return None;
            }
            let mut n = 0u32;
            for &c in &chunk[..4 - padding] {
                n = (n << 6) | value(c)?;
            }
            n <<= 6 * padding as u32;
            out.push((n >> 16) as u8);
            if padding < 2 {
                out.push((n >> 8) as u8);
            }
            if padding < 1 {
                out.push(n as u8);
            }
        }
        Some(out)
    }

    pub fn serialize<S: Serializer>(bytes: &[u8], serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&encode(bytes))
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<u8>, D::Error> {
        let text = String::deserialize(deserializer)?;
        decode(&text).ok_or_else(|| serde::de::Error::custom("body is not valid base64"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_matches_the_rfc_test_vectors() {
        let vectors = [
            ("", ""),
            ("f", "Zg=="),
            ("fo", "Zm8="),
            ("foo", "Zm9v"),
            ("foob", "Zm9vYg=="),
            ("fooba", "Zm9vYmE="),
            ("foobar", "Zm9vYmFy"),
        ];
        for (plain, encoded) in vectors {
            assert_eq!(b64::encode(plain.as_bytes()), encoded);
            assert_eq!(b64::decode(encoded).unwrap(), plain.as_bytes());
        }
    }

    #[test]
    fn base64_round_trips_every_byte_value_at_every_length() {
        let all: Vec<u8> = (0..=255u8).collect();
        for len in 0..all.len() {
            let bytes = &all[..len];
            assert_eq!(b64::decode(&b64::encode(bytes)).unwrap(), bytes);
        }
    }

    #[test]
    fn base64_rejects_malformed_input() {
        for bad in ["Zg", "Zg=", "Z===", "=Zg=", "Zm9v!A==", "Zg==Zm9v", "Zm 9v"] {
            assert_eq!(b64::decode(bad), None, "{bad:?} should be rejected");
        }
    }

    #[test]
    fn frames_round_trip_and_use_a_type_tag() {
        let request = RelayToDaemon::Request(ForwardedRequest {
            id: "r1".into(),
            method: "POST".into(),
            path: "/api/x?y=1".into(),
            headers: vec![("content-type".into(), "application/octet-stream".into())],
            body: vec![0, 255, 16],
        });
        let json = serde_json::to_value(&request).unwrap();
        assert_eq!(json["type"], "request");
        assert_eq!(json["body"], "AP8Q");
        assert_eq!(json["headers"][0][0], "content-type");
        assert_eq!(
            serde_json::from_value::<RelayToDaemon>(json).unwrap(),
            request
        );

        let response = DaemonToRelay::Response(ForwardedResponse {
            id: "r1".into(),
            status: 204,
            headers: vec![],
            body: vec![],
        });
        let json = serde_json::to_value(&response).unwrap();
        assert_eq!(json["type"], "response");
        // An empty body is left out and read back as empty.
        assert!(json.get("body").is_none());
        assert_eq!(
            serde_json::from_value::<DaemonToRelay>(json).unwrap(),
            response
        );
        assert_eq!(response.id(), "r1");
    }

    #[test]
    fn a_frame_with_a_bad_body_is_rejected() {
        let json = r#"{"type":"response","id":"r1","status":200,"body":"not base64"}"#;
        assert!(serde_json::from_str::<DaemonToRelay>(json).is_err());
    }

    #[test]
    fn machine_ids_must_be_long_and_url_safe() {
        assert!(is_valid_machine_id("0123456789abcdef"));
        assert!(is_valid_machine_id("Abc-123_def-456_ghi"));
        assert!(!is_valid_machine_id("short"));
        assert!(!is_valid_machine_id("0123456789abcde/"));
        assert!(!is_valid_machine_id("0123456789abcdef?x"));
        assert!(!is_valid_machine_id(&"a".repeat(65)));
    }

    #[test]
    fn hop_by_hop_headers_are_not_forwardable() {
        assert!(is_forwardable_header("Authorization"));
        assert!(is_forwardable_header("content-type"));
        assert!(!is_forwardable_header("Host"));
        assert!(!is_forwardable_header("Transfer-Encoding"));
        assert!(!is_forwardable_header("content-length"));
    }

    #[test]
    fn status_serialises_state_in_snake_case() {
        let status = RelayStatus {
            state: RelayState::Connected,
            relay_url: Some("https://relay.example".into()),
            machine_id: Some("m".into()),
            public_url: Some("https://relay.example/m/m".into()),
            local_url: None,
            secret_env: None,
            has_secret: true,
            insecure: false,
            last_error: None,
            connected_at_ms: Some(1),
        };
        let json = serde_json::to_value(&status).unwrap();
        assert_eq!(json["state"], "connected");
        assert!(json.get("secret").is_none());
    }
}
