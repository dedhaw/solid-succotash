//! `/api/network/phone`: lets a phone reach the daemon inside the desktop app.
//!
//! - `GET`: whether it can, and at which addresses.
//! - `PUT`: switches it on or off.
//!
//! Only the app's own windows have this. `workspaced` listens where its
//! `--host` says, and a phone does not switch off what it came in by: there
//! both answer 404.

use axum::{extract::State, routing::get, Json, Router};
use workspace_core::Error;
use workspace_protocol::network::{PhoneAccess, PhoneAccessChange};

use crate::{error::ApiFailure, phone::Phone, ApiResult};

/// Mounted under `/api`, behind the token.
pub fn router<S: Clone + Send + Sync + 'static>(phone: Option<Phone>) -> Router<S> {
    Router::new()
        .route("/network/phone", get(status).put(change))
        .with_state(phone)
}

fn offered(phone: Option<Phone>) -> Result<Phone, ApiFailure> {
    phone.ok_or_else(|| Error::NotFound("this daemon does not offer phone access".into()).into())
}

async fn status(State(phone): State<Option<Phone>>) -> ApiResult<Json<PhoneAccess>> {
    Ok(Json(offered(phone)?.access().await))
}

async fn change(
    State(phone): State<Option<Phone>>,
    Json(change): Json<PhoneAccessChange>,
) -> ApiResult<Json<PhoneAccess>> {
    let phone = offered(phone)?;
    // A task of its own: a window that closes meanwhile must not leave it half
    // done.
    let changed = tokio::spawn(async move { phone.set(change.on).await });
    Ok(Json(changed.await.map_err(Error::other)??))
}
