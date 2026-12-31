//! Keeps daemon tokens in the system's store for secrets instead of the web
//! page's storage. See `docs/adr/013-the-phone-keeps-tokens-in-the-keychain.md`.
//!
//! iOS only, in the Keychain. Anywhere else, as in the Mac app, `load` answers
//! `null`, and the UI keeps tokens as it did (`apps/desktop/src/lib/secrets.ts`).
//!
//! Actions (`invoke("secrets_cmd", { action, args })`):
//!
//! | action | args | returns |
//! |---|---|---|
//! | `load` | `{}` | `{ [daemon URL]: token }`, or `null` where this device has no store |
//! | `save` | `{ tokens: { [daemon URL]: token } }` | `null`. Replaces all of them |
//!
//! All tokens are one entry, so that saving is one step and nothing is left
//! behind. No value or URL is ever in an error message or a log.

use std::collections::BTreeMap;

use serde_json::Value;

/// Far more machines than anyone saves.
const MAX_TOKENS: usize = 200;
const MAX_URL_LEN: usize = 2048;
const MAX_TOKEN_LEN: usize = 4096;

type Tokens = BTreeMap<String, String>;

/// `invoke("secrets_cmd", { action, args })`. Returns a JSON value or an error
/// message.
#[tauri::command]
pub async fn secrets_cmd(action: String, args: Value) -> Result<Value, String> {
    match action.as_str() {
        "load" => Ok(match store::load()? {
            Some(tokens) => serde_json::json!(tokens),
            None => Value::Null,
        }),
        "save" => {
            store::save(&parse_tokens(&args)?)?;
            Ok(Value::Null)
        }
        _ => Err("secrets: unknown action".to_string()),
    }
}

/// `args.tokens`, checked. The errors say what is wrong, never with what.
fn parse_tokens(args: &Value) -> Result<Tokens, String> {
    let tokens = args
        .get("tokens")
        .and_then(Value::as_object)
        .ok_or("secrets: tokens must be an object")?;
    if tokens.len() > MAX_TOKENS {
        return Err("secrets: too many tokens".to_string());
    }
    tokens
        .iter()
        .map(|(url, token)| {
            let web = url.starts_with("http://") || url.starts_with("https://");
            if !web || url.len() > MAX_URL_LEN {
                return Err("secrets: not a daemon address".to_string());
            }
            match token.as_str() {
                Some(token) if !token.is_empty() && token.len() <= MAX_TOKEN_LEN => {
                    Ok((url.clone(), token.to_string()))
                }
                _ => Err("secrets: not a token".to_string()),
            }
        })
        .collect()
}

#[cfg(target_os = "ios")]
mod store {
    use security_framework::access_control::{ProtectionMode, SecAccessControl};
    use security_framework::base::Error;
    use security_framework::passwords::{
        delete_generic_password, generic_password, set_generic_password_options, PasswordOptions,
    };

    use super::Tokens;

    const SERVICE: &str = "app.workspace.mobile";
    const ACCOUNT: &str = "daemon-tokens";
    /// `errSecItemNotFound`.
    const NOT_FOUND: i32 = -25300;

    fn failed(error: Error) -> String {
        format!("secrets: the Keychain answered {}", error.code())
    }

    pub fn load() -> Result<Option<Tokens>, String> {
        match generic_password(PasswordOptions::new_generic_password(SERVICE, ACCOUNT)) {
            // Not ours to read: as good as empty, and the next save replaces it.
            Ok(bytes) => Ok(Some(serde_json::from_slice(&bytes).unwrap_or_default())),
            Err(error) if error.code() == NOT_FOUND => Ok(Some(Tokens::new())),
            Err(error) => Err(failed(error)),
        }
    }

    pub fn save(tokens: &Tokens) -> Result<(), String> {
        if tokens.is_empty() {
            return match delete_generic_password(SERVICE, ACCOUNT) {
                Err(error) if error.code() != NOT_FOUND => Err(failed(error)),
                _ => Ok(()),
            };
        }
        let bytes = serde_json::to_vec(tokens).map_err(|_| "secrets: could not write")?;
        let mut options = PasswordOptions::new_generic_password(SERVICE, ACCOUNT);
        // Readable while the phone is unlocked, and never copied to another
        // device by a backup or iCloud.
        options.set_access_control(
            SecAccessControl::create_with_protection(
                Some(ProtectionMode::AccessibleWhenUnlockedThisDeviceOnly),
                0,
            )
            .map_err(failed)?,
        );
        set_generic_password_options(&bytes, options).map_err(failed)
    }
}

#[cfg(not(target_os = "ios"))]
mod store {
    use super::Tokens;

    pub fn load() -> Result<Option<Tokens>, String> {
        Ok(None)
    }

    pub fn save(_: &Tokens) -> Result<(), String> {
        Err("secrets: this device has no store for them".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn tokens_are_read_by_address() {
        let tokens = parse_tokens(&json!({ "tokens": { "http://100.64.0.2:7433": "abc" } }));
        assert_eq!(tokens.unwrap()["http://100.64.0.2:7433"], "abc");
        assert!(parse_tokens(&json!({ "tokens": {} })).unwrap().is_empty());
    }

    #[test]
    fn what_is_refused_is_not_repeated() {
        let long = "s".repeat(MAX_TOKEN_LEN + 1);
        for args in [
            json!({}),
            json!({ "tokens": ["sesame"] }),
            json!({ "tokens": { "sesame": "abc" } }),
            json!({ "tokens": { "file:///sesame": "abc" } }),
            json!({ "tokens": { "http://sesame": "" } }),
            json!({ "tokens": { "http://sesame": 5 } }),
            json!({ "tokens": { "http://sesame": long } }),
        ] {
            let error = parse_tokens(&args).unwrap_err();
            assert!(
                !error.contains("sesame") && !error.contains("sss"),
                "{error}"
            );
        }
    }

    #[test]
    #[cfg(not(target_os = "ios"))]
    fn anything_but_an_iphone_says_it_has_no_store() {
        let call = |action: &str, args| {
            tauri::async_runtime::block_on(secrets_cmd(action.to_string(), args))
        };
        assert_eq!(call("load", json!({})), Ok(Value::Null));
        assert!(call("save", json!({ "tokens": {} })).is_err());
        assert!(call("read", json!({})).is_err());
    }
}
