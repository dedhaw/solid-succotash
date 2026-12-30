//! The Workspace relay. Slot for the `relay` feature, filled in by its pull
//! request. The scaffold only answers `GET /health`.

use axum::{routing::get, Json, Router};
use workspace_protocol::Health;

pub fn app() -> Router {
    Router::new().route("/health", get(health))
}

async fn health() -> Json<Health> {
    Json(Health {
        name: "workspace-relay".into(),
        version: env!("CARGO_PKG_VERSION").into(),
    })
}

#[cfg(test)]
mod tests {
    use axum::{body::Body, http::Request};
    use tower::ServiceExt;

    #[tokio::test]
    async fn health_responds() {
        let request = Request::get("/health").body(Body::empty()).unwrap();
        let response = super::app().oneshot(request).await.unwrap();
        assert!(response.status().is_success());
    }
}
