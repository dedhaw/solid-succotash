/// The error type every service returns. The daemon maps each variant to an
/// HTTP status in `crates/daemon/src/error.rs`.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("not found: {0}")]
    NotFound(String),
    #[error("invalid request: {0}")]
    Invalid(String),
    /// The daemon got no answer from itself at an address a client gave.
    #[error("{0}")]
    OwnAddress(String),
    #[error("not implemented yet: {0}")]
    NotImplemented(&'static str),
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error("{0}")]
    Other(String),
}

impl Error {
    pub fn other(message: impl std::fmt::Display) -> Self {
        Self::Other(message.to_string())
    }
}

pub type Result<T, E = Error> = std::result::Result<T, E>;
