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
}

pub async fn require_token(State(token): State<Token>, request: Request, next: Next) -> Response {
    let Some(expected) = token.0.as_deref() else {
        return next.run(request).await;
    };
    // CORS preflight requests carry no credentials by design.
    if request.method() == Method::OPTIONS {
        return next.run(request).await;
    }
    let presented = bearer(&request).or_else(|| query_token(&request));
    match presented {
        Some(got) if constant_time_eq(got.as_bytes(), expected.as_bytes()) => {
            next.run(request).await
        }
        _ => ApiFailure::unauthorized().into_response(),
    }
}

fn bearer(request: &Request) -> Option<String> {
    let value = request.headers().get(AUTHORIZATION)?.to_str().ok()?;
    value.strip_prefix("Bearer ").map(str::to_owned)
}

fn query_token(request: &Request) -> Option<String> {
    request.uri().query()?.split('&').find_map(|pair| {
        let (key, value) = pair.split_once('=')?;
        (key == "token").then(|| value.to_owned())
    })
}

/// Compares without returning early, so timing does not reveal how many
/// leading bytes matched.
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

#[cfg(test)]
mod tests {
    use super::constant_time_eq;

    #[test]
    fn compares_tokens() {
        assert!(constant_time_eq(b"secret", b"secret"));
        assert!(!constant_time_eq(b"secret", b"secreT"));
        assert!(!constant_time_eq(b"secret", b"secret2"));
    }
}
