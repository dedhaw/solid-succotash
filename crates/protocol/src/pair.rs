//! Pairing: a one-time code that a phone trades for the daemon's token.
//! `docs/features/network.md`, "Pair a phone".

use std::fmt;

use serde::{Deserialize, Serialize};

/// `POST /api/pair` response: a code to show, and for how long it works.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PairCode {
    pub code: String,
    pub expires_in_seconds: u64,
}

/// `GET /api/pair` response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PairStatus {
    /// A code was made that is not used, cancelled or expired.
    pub waiting: bool,
}

/// `POST /pair/claim` body.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PairClaim {
    pub code: String,
}

/// `POST /pair/claim` response: what the phone sends from then on.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PairToken {
    pub token: String,
}

/// Secrets do not end up in a log because somebody printed the struct.
macro_rules! hide {
    ($($name:ident),*) => {$(
        impl fmt::Debug for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(concat!(stringify!($name), "(hidden)"))
            }
        }
    )*};
}
hide!(PairCode, PairClaim, PairToken);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_secret_is_not_printed() {
        let secret = || "sesame".to_string();
        let printed = format!(
            "{:?} {:?} {:?}",
            PairCode {
                code: secret(),
                expires_in_seconds: 1
            },
            PairClaim { code: secret() },
            PairToken { token: secret() }
        );
        assert!(!printed.contains("sesame"), "{printed}");
    }
}
