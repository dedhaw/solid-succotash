//! What the relay feature remembers between runs: `data_dir/relay/settings.json`.
//!
//! The registration secret is deliberately not here. Only the *name* of an
//! environment variable that holds it may be saved.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::Result;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Settings {
    #[serde(default)]
    pub relay_url: Option<String>,
    #[serde(default)]
    pub machine_id: Option<String>,
    #[serde(default)]
    pub secret_env: Option<String>,
}

fn path(data_dir: &Path) -> PathBuf {
    data_dir.join("relay").join("settings.json")
}

/// Reads the saved settings. A missing or unreadable file means "nothing
/// saved": the user can simply connect again.
pub fn load(data_dir: &Path) -> Settings {
    std::fs::read(path(data_dir))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

pub fn save(data_dir: &Path, settings: &Settings) -> Result<()> {
    let path = path(data_dir);
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let json = serde_json::to_vec_pretty(settings).map_err(crate::Error::other)?;
    // Write then rename, so a crash cannot leave a half-written file.
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json)?;
    restrict_to_owner(&tmp)?;
    std::fs::rename(&tmp, &path)?;
    Ok(())
}

/// The machine id is part of the public URL, so other local users should not
/// be able to read it.
#[cfg(unix)]
fn restrict_to_owner(path: &Path) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    Ok(())
}

#[cfg(not(unix))]
fn restrict_to_owner(_path: &Path) -> Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_round_trip_and_never_hold_a_secret() {
        let tmp = tempfile::tempdir().unwrap();
        assert_eq!(load(tmp.path()), Settings::default());

        let settings = Settings {
            relay_url: Some("https://relay.example.com".into()),
            machine_id: Some("0123456789abcdef".into()),
            secret_env: Some("WORKSPACE_RELAY_SECRET".into()),
        };
        save(tmp.path(), &settings).unwrap();
        assert_eq!(load(tmp.path()), settings);

        let text = std::fs::read_to_string(tmp.path().join("relay/settings.json")).unwrap();
        let json: serde_json::Value = serde_json::from_str(&text).unwrap();
        let mut keys: Vec<&str> = json
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(keys, ["machine_id", "relay_url", "secret_env"]);
    }

    #[cfg(unix)]
    #[test]
    fn the_settings_file_is_readable_only_by_its_owner() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        save(tmp.path(), &Settings::default()).unwrap();
        let mode = std::fs::metadata(tmp.path().join("relay/settings.json"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    #[test]
    fn a_corrupt_file_reads_as_nothing_saved() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join("relay")).unwrap();
        std::fs::write(tmp.path().join("relay/settings.json"), "{ not json").unwrap();
        assert_eq!(load(tmp.path()), Settings::default());
    }
}
