use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use workspace_core::Error;
use workspace_protocol::ApiError;

/// What route handlers return: `ApiResult<Json<T>>`. Use `?` on any
/// `workspace_core::Result`.
pub type ApiResult<T> = Result<T, ApiFailure>;

/// An error response: a status plus the JSON [`ApiError`] body.
#[derive(Debug)]
pub struct ApiFailure {
    pub status: StatusCode,
    pub body: ApiError,
}

impl ApiFailure {
    pub fn new(status: StatusCode, code: &str, message: impl Into<String>) -> Self {
        Self {
            status,
            body: ApiError {
                code: code.into(),
                message: message.into(),
            },
        }
    }

    pub fn unauthorized() -> Self {
        Self::new(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "missing or wrong token",
        )
    }

    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, "invalid", message)
    }
}

impl From<Error> for ApiFailure {
    fn from(error: Error) -> Self {
        let (status, code) = match &error {
            Error::NotFound(_) => (StatusCode::NOT_FOUND, "not_found"),
            Error::Invalid(_) => (StatusCode::BAD_REQUEST, "invalid"),
            Error::OwnAddress(_) => (StatusCode::BAD_REQUEST, "own_address"),
            Error::NotImplemented(_) => (StatusCode::NOT_IMPLEMENTED, "not_implemented"),
            Error::Io(_) | Error::Other(_) => (StatusCode::INTERNAL_SERVER_ERROR, "internal"),
        };
        Self::new(status, code, error.to_string())
    }
}

impl IntoResponse for ApiFailure {
    fn into_response(self) -> Response {
        (self.status, Json(self.body)).into_response()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Clients switch on the status and the code.
    #[test]
    fn every_core_error_has_its_status_and_code() {
        let disk = std::io::Error::other("disk full");
        for (error, status, code, message) in [
            (
                Error::NotFound("x".into()),
                404,
                "not_found",
                "not found: x",
            ),
            (
                Error::Invalid("x".into()),
                400,
                "invalid",
                "invalid request: x",
            ),
            (Error::OwnAddress("x".into()), 400, "own_address", "x"),
            (
                Error::NotImplemented("x"),
                501,
                "not_implemented",
                "not implemented yet: x",
            ),
            (Error::Io(disk), 500, "internal", "disk full"),
            (Error::other("x"), 500, "internal", "x"),
        ] {
            let failure = ApiFailure::from(error);
            assert_eq!(failure.status.as_u16(), status, "{message}");
            assert_eq!(failure.body.code, code, "{message}");
            assert_eq!(failure.body.message, message);
        }
    }
}
