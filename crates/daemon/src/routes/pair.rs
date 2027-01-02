//! Pairing a phone without typing the token (ADR-014).
//!
//! - `POST   /api/pair`: makes a code, in place of any earlier one.
//! - `GET    /api/pair`: whether that code still waits to be used.
//! - `DELETE /api/pair`: takes it back.
//! - `POST   /pair/claim`: trades the code for the daemon's token. The only
//!   route besides `/health` that needs no token: the code stands in for it.
//!
//! The code works once and for [`LIFETIME`]. It is only ever in a body, never
//! in a path or query, because request lines are logged.

use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use axum::{
    extract::{DefaultBodyLimit, State},
    http::StatusCode,
    routing::post,
    Json, Router,
};
use workspace_protocol::pair::{PairClaim, PairCode, PairStatus, PairToken};

use crate::{
    auth::{constant_time_eq, Token},
    error::{ApiFailure, ApiResult},
};

/// Long enough to pick up the phone and scan.
const LIFETIME: Duration = Duration::from_secs(120);

/// A claim is one short code.
const MAX_CLAIM_BYTES: usize = 1024;

/// The code on show, if any, and the token it stands for. In memory only.
#[derive(Clone)]
pub struct Pairing {
    token: Arc<Mutex<Token>>,
    shown: Arc<Mutex<Option<Shown>>>,
}

struct Shown {
    code: String,
    until: Instant,
}

impl Pairing {
    pub fn new(token: Token) -> Self {
        Self {
            token: Arc::new(Mutex::new(token)),
            shown: Arc::default(),
        }
    }

    /// From now on codes stand for `token`. One that is on show ends: it was
    /// made for the token before.
    pub(crate) fn hand_over(&self, token: Token) {
        *self.token.lock().unwrap_or_else(|e| e.into_inner()) = token;
        self.cancel(Instant::now());
    }

    fn token(&self) -> Option<String> {
        let token = self.token.lock().unwrap_or_else(|e| e.into_inner());
        token.get().map(str::to_owned)
    }

    /// The code that works at `now`.
    fn slot(&self, now: Instant) -> std::sync::MutexGuard<'_, Option<Shown>> {
        let mut shown = self.shown.lock().unwrap_or_else(|e| e.into_inner());
        if shown.as_ref().is_some_and(|shown| shown.until <= now) {
            *shown = None;
        }
        shown
    }

    fn make(&self, now: Instant) -> String {
        // 122 random bits from the system, like the daemon's own token.
        let code = uuid::Uuid::new_v4().simple().to_string();
        *self.slot(now) = Some(Shown {
            code: code.clone(),
            until: now + LIFETIME,
        });
        code
    }

    fn waiting(&self, now: Instant) -> bool {
        self.slot(now).is_some()
    }

    fn cancel(&self, now: Instant) {
        *self.slot(now) = None;
    }

    /// The daemon's token, once, for the right code. A wrong one does not use
    /// up the right one, or anybody could stop a pairing.
    fn claim(&self, code: &str, now: Instant) -> Option<String> {
        let mut shown = self.slot(now);
        let right = shown
            .as_ref()
            .is_some_and(|shown| constant_time_eq(shown.code.as_bytes(), code.as_bytes()));
        if !right {
            return None;
        }
        *shown = None;
        self.token()
    }
}

/// Mounted under `/api`, behind the token.
pub fn router<S: Clone + Send + Sync + 'static>(pairing: Pairing) -> Router<S> {
    Router::new()
        .route("/pair", post(make).get(status).delete(cancel))
        .with_state(pairing)
}

/// Mounted outside `/api`: whoever calls this has no token yet.
pub fn public(pairing: Pairing) -> Router {
    Router::new()
        .route("/pair/claim", post(claim))
        .layer(DefaultBodyLimit::max(MAX_CLAIM_BYTES))
        .with_state(pairing)
}

async fn make(State(pairing): State<Pairing>) -> ApiResult<Json<PairCode>> {
    if pairing.token().is_none() {
        return Err(ApiFailure::invalid("this daemon has no token to hand over"));
    }
    Ok(Json(PairCode {
        code: pairing.make(Instant::now()),
        expires_in_seconds: LIFETIME.as_secs(),
    }))
}

async fn status(State(pairing): State<Pairing>) -> Json<PairStatus> {
    Json(PairStatus {
        waiting: pairing.waiting(Instant::now()),
    })
}

async fn cancel(State(pairing): State<Pairing>) -> StatusCode {
    pairing.cancel(Instant::now());
    StatusCode::NO_CONTENT
}

async fn claim(
    State(pairing): State<Pairing>,
    Json(claim): Json<PairClaim>,
) -> ApiResult<Json<PairToken>> {
    match pairing.claim(&claim.code, Instant::now()) {
        Some(token) => {
            tracing::info!("a device was paired with a one-time code");
            Ok(Json(PairToken { token }))
        }
        None => Err(ApiFailure::new(
            StatusCode::FORBIDDEN,
            "pair_code",
            "this code has expired, or was used already",
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pairing() -> Pairing {
        Pairing::new(Token::new(Some("secret".into())))
    }

    #[test]
    fn a_code_works_once() {
        let (pairing, now) = (pairing(), Instant::now());
        let code = pairing.make(now);
        assert!(pairing.waiting(now));
        assert_eq!(pairing.claim("wrong", now), None);
        assert_eq!(pairing.claim("", now), None);
        assert!(pairing.waiting(now), "a wrong guess does not use it up");
        assert_eq!(pairing.claim(&code, now).as_deref(), Some("secret"));
        assert!(!pairing.waiting(now));
        assert_eq!(pairing.claim(&code, now), None);
    }

    #[test]
    fn a_code_stops_working() {
        let (pairing, now) = (pairing(), Instant::now());
        let code = pairing.make(now);
        let last = now + LIFETIME - Duration::from_millis(1);
        assert!(pairing.waiting(last));
        assert_eq!(pairing.claim(&code, now + LIFETIME), None);

        let earlier = pairing.make(now);
        let code = pairing.make(now);
        assert_eq!(pairing.claim(&earlier, now), None, "replaced");
        pairing.cancel(now);
        assert_eq!(pairing.claim(&code, now), None, "cancelled");
    }
}
