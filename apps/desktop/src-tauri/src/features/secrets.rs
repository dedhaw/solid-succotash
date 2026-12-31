//! Where daemon tokens are kept. This app has no store of its own for them:
//! `load` answers `null`, and the UI then keeps a token with the machine it
//! belongs to (`packages/ui/src/lib/secrets.ts`). The iPhone app has the Keychain
//! (`apps/mobile/src-tauri/src/features/secrets.rs`, ADR-013).

use serde_json::Value;

/// `invoke("secrets_cmd", { action, args })`.
#[tauri::command]
pub fn secrets_cmd(action: String) -> Result<Value, String> {
    match action.as_str() {
        "load" => Ok(Value::Null),
        _ => Err("secrets: this device has no store for them".to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn this_app_says_it_has_no_store() {
        assert_eq!(secrets_cmd("load".into()), Ok(Value::Null));
        assert!(secrets_cmd("save".into()).is_err());
    }
}
