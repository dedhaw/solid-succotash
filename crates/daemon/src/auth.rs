use std::sync::Arc;

use axum::{
    extract::{Request, State},
    http::{header::AUTHORIZATION, Method},
    middleware::Next,
    response::{IntoResponse, Response},
};

use crate::error::ApiFailure;

/// The token clients must present. `None` means authentication is off.
#[derive(Clone)]
pub struct Token(Option<Arc<str>>);

impl Token {
    pub fn new(token: Option<String>) -> Self {
        Self(token.filter(|t| !t.is_empty()).map(Arc::from))
    }

    /// For `routes::pair` only, which hands it to a phone.
    pub(crate) fn get(&self) -> Option<&str> {
        self.0.as_deref()
    }
}

pub async fn require_token(State(token): State<Token>, request: Request, next: Next) -> Response {
    let Some(expected) = token.0.as_deref() else {
        return next.run(request).await;
    };
    // CORS preflight requests carry no credentials by design.
    if request.method() == Method::OPTIONS {
        return next.run(request).await;
    }
    let authorised = presented(&request)
        .iter()
        .any(|got| constant_time_eq(got.as_bytes(), expected.as_bytes()));
    if authorised {
        next.run(request).await
    } else {
        ApiFailure::unauthorized().into_response()
    }
}

/// What the request offers as a token. The header wins; the query form exists
/// for WebSockets, where a browser cannot set headers.
fn presented(request: &Request) -> Vec<String> {
    match bearer(request) {
        Some(token) => vec![token],
        None => query_tokens(request.uri().query().unwrap_or_default()),
    }
}

fn bearer(request: &Request) -> Option<String> {
    let value = request.headers().get(AUTHORIZATION)?.to_str().ok()?;
    value.strip_prefix("Bearer ").map(str::to_owned)
}

/// The `token` query parameter, decoded the way browsers encode it
/// (`URLSearchParams`: `%XX` escapes, `+` for a space), followed by the raw
/// text when that differs, so a token pasted unescaped into a URL still works.
fn query_tokens(query: &str) -> Vec<String> {
    let Some(raw) = query.split('&').find_map(|pair| {
        let (key, value) = pair.split_once('=')?;
        (key == "token").then_some(value)
    }) else {
        return Vec::new();
    };
    let mut tokens = vec![form_decode(raw)];
    if tokens[0] != raw {
        tokens.push(raw.to_owned());
    }
    tokens
}

/// Decodes one `application/x-www-form-urlencoded` value. A `%` that is not
/// followed by two hex digits is kept as it is.
fn form_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let escaped = match bytes[i..] {
            [b'%', high, low, ..] => hex(high).zip(hex(low)).map(|(h, l)| h << 4 | l),
            _ => None,
        };
        match (bytes[i], escaped) {
            (_, Some(byte)) => {
                decoded.push(byte);
                i += 3;
            }
            (b'+', None) => {
                decoded.push(b' ');
                i += 1;
            }
            (byte, None) => {
                decoded.push(byte);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&decoded).into_owned()
}

fn hex(digit: u8) -> Option<u8> {
    // `to_digit` takes a char; every hex digit is ASCII, so the cast is exact.
    char::from(digit).to_digit(16).map(|value| value as u8)
}

/// Compares without returning early, so timing does not reveal how many
/// leading bytes matched.
pub(crate) fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

#[cfg(test)]
mod tests {
    use super::{constant_time_eq, form_decode, query_tokens};

    #[test]
    fn compares_tokens() {
        assert!(constant_time_eq(b"secret", b"secret"));
        assert!(!constant_time_eq(b"secret", b"secreT"));
        assert!(!constant_time_eq(b"secret", b"secret2"));
    }

    #[test]
    fn decodes_form_encoded_values() {
        assert_eq!(form_decode("secret"), "secret");
        assert_eq!(form_decode("Zm9v%2Bbar%2Fbaz%3D"), "Zm9v+bar/baz=");
        assert_eq!(form_decode("a%2bb"), "a+b");
        assert_eq!(form_decode("two+words"), "two words");
        assert_eq!(form_decode("caf%C3%A9"), "café");
        // Not escapes: left alone rather than rejected.
        assert_eq!(form_decode("100%"), "100%");
        assert_eq!(form_decode("%zz%4"), "%zz%4");
        assert_eq!(form_decode("%+1"), "% 1");
    }

    #[test]
    fn finds_the_token_parameter() {
        assert_eq!(query_tokens("cols=80&token=secret"), ["secret"]);
        assert_eq!(
            query_tokens("token=a%2Bb%2Fc%3D"),
            ["a+b/c=", "a%2Bb%2Fc%3D"]
        );
        // Unescaped by hand: the raw text is still offered.
        assert_eq!(query_tokens("token=a+b/c="), ["a b/c=", "a+b/c="]);
        assert!(query_tokens("").is_empty());
        assert!(query_tokens("tokens=x&token").is_empty());
    }
}
