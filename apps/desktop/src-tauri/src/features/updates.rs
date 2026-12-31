//! In-app updates: ask GitHub Releases whether a newer version exists, and
//! install it when the person says so. Desktop only. How it all fits, and how a
//! release is made: `docs/features/updates.md`; the rules: ADR-024.
//!
//! The updater plugin is used from Rust only. The UI gets no updater permission
//! in `capabilities/` (ADR-008); this command is all it can ask for.
//!
//! Actions (`invoke("updates_cmd", { action, args })`):
//!
//! | action | args | returns |
//! |---|---|---|
//! | `version` | `{}` | `{ version }` of the running app |
//! | `check` | `{}` | `{ current, available }`; `available` is `null` or `{ version, notes, date }` |
//! | `install` | `{}` | `null`, after which the app restarts |
//!
//! `install` installs what the last `check` found. While it downloads, every
//! window gets the event `updates://progress` with `{ downloaded, total }`
//! (bytes; `total` is `null` when the server did not say).
//!
//! An update is installed only if its archive carries a signature made with the
//! private half of the public key in `tauri.conf.json`, for the very version
//! that was announced. Nothing here can switch that off.
//!
//! Two environment variables, for testing a release (see the doc):
//! `WORKSPACE_UPDATE_ENDPOINT` asks another address, and
//! `WORKSPACE_UPDATE_ON_LAUNCH` (`check` or `install`) acts once at launch
//! without the UI.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use url::Url;

/// The event every window gets while an update downloads.
pub const PROGRESS_EVENT: &str = "updates://progress";

/// Replaces where updates are looked for. For testing a release.
pub const ENDPOINT_VARIABLE: &str = "WORKSPACE_UPDATE_ENDPOINT";

/// `check` or `install`: do that once, at launch, with no UI. For testing a
/// release.
pub const ON_LAUNCH_VARIABLE: &str = "WORKSPACE_UPDATE_ON_LAUNCH";

/// Release notes come from the network and are shown by the UI. Longer ones
/// are cut here.
const MAX_NOTES_CHARS: usize = 4000;

/// The archive is tens of megabytes; one event per chunk would be thousands.
const PROGRESS_STEP_BYTES: u64 = 256 * 1024;

/// What `check` and `install` say in a copy of the app that cannot replace
/// itself: a development build, which is no `.app` bundle.
const NOT_INSTALLED: &str = "updates: this build cannot update itself";

/// `args` carries nothing for any action today. It must still be an object (or
/// absent), so that a caller's mistake is not passed over in silence.
fn check_args(args: &Value) -> Result<(), String> {
    match args {
        Value::Null | Value::Object(_) => Ok(()),
        _ => Err("updates: args must be an object".to_string()),
    }
}

/// A version as the UI gets it: plain semver, with no leading `v`. Anything
/// else from the network is refused, never shown.
fn clean_version(text: &str) -> Result<String, String> {
    let text = text.trim();
    semver::Version::parse(text.strip_prefix('v').unwrap_or(text))
        .map(|version| version.to_string())
        .map_err(|_| "updates: the release has no valid version".to_string())
}

/// Release notes as the UI gets them: no control characters other than line
/// breaks and tabs, and no longer than [`MAX_NOTES_CHARS`]. `None` when
/// nothing is left.
fn clean_notes(notes: Option<&str>) -> Option<String> {
    let cleaned: String = notes?
        .chars()
        .filter(|c| !c.is_control() || matches!(c, '\n' | '\t'))
        .collect();
    let cleaned = cleaned.trim();
    if cleaned.is_empty() {
        return None;
    }
    if cleaned.chars().count() <= MAX_NOTES_CHARS {
        return Some(cleaned.to_string());
    }
    let mut cut: String = cleaned.chars().take(MAX_NOTES_CHARS).collect();
    cut.push('…');
    Some(cut)
}

/// What `check` returns.
fn check_payload(current: &str, available: Option<Value>) -> Value {
    json!({ "current": current, "available": available })
}

/// One found update, as the UI gets it.
fn available_payload(
    version: &str,
    notes: Option<&str>,
    date: Option<String>,
) -> Result<Value, String> {
    Ok(json!({
        "version": clean_version(version)?,
        "notes": clean_notes(notes),
        "date": date,
    }))
}

/// The payload of [`PROGRESS_EVENT`].
fn progress_payload(downloaded: u64, total: Option<u64>) -> Value {
    json!({ "downloaded": downloaded, "total": total })
}

/// Whether a download has moved far enough since the last event for another.
fn progress_is_due(downloaded: u64, last_sent: u64, total: Option<u64>) -> bool {
    downloaded.saturating_sub(last_sent) >= PROGRESS_STEP_BYTES || total == Some(downloaded)
}

/// True for an address on this computer.
fn is_loopback(url: &Url) -> bool {
    match url.host() {
        Some(url::Host::Domain(name)) => name == "localhost",
        Some(url::Host::Ipv4(address)) => address.is_loopback(),
        Some(url::Host::Ipv6(address)) => address.is_loopback(),
        None => false,
    }
}

/// HTTPS anywhere, or plain HTTP on this computer (a test server).
fn is_https_or_local(url: &Url) -> bool {
    match url.scheme() {
        "https" => url.host().is_some(),
        "http" => is_loopback(url),
        _ => false,
    }
}

/// The value of [`ENDPOINT_VARIABLE`], if it is set to something usable.
fn endpoint_override(value: Option<&str>) -> Result<Option<Url>, String> {
    let Some(value) = value.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    let refuse = || {
        format!(
            "updates: {ENDPOINT_VARIABLE} must be an https:// address, or http:// on 127.0.0.1 or localhost"
        )
    };
    let url = Url::parse(value).map_err(|_| refuse())?;
    if !is_https_or_local(&url) || !url.username().is_empty() || url.password().is_some() {
        return Err(refuse());
    }
    Ok(Some(url))
}

/// Points the updater plugin's configuration at `endpoint`. Plain HTTP is
/// allowed only for an endpoint on this computer. The public key, and with it
/// the signature check, is left as it is.
fn apply_endpoint(plugin: &mut Value, endpoint: &Url) {
    plugin["endpoints"] = json!([endpoint.as_str()]);
    plugin["dangerousInsecureTransportProtocol"] =
        json!(endpoint.scheme() == "http" && is_loopback(endpoint));
}

/// Whether the archive of an update may be fetched from `url`. The endpoint
/// only names it, in a file that is not signed, so it is checked on its own:
/// HTTPS, or this computer when the endpoint asked is on this computer too.
fn download_allowed(url: &Url, local_endpoint: bool) -> bool {
    match url.scheme() {
        "https" => url.host().is_some(),
        "http" => local_endpoint && is_loopback(url),
        _ => false,
    }
}

/// The `.app` bundle that `executable` runs from, if it runs from one.
///
/// The updater replaces the folder the program is in. For a development build
/// that folder is `target/debug`, which must never be replaced by an app.
fn bundle_of(executable: &Path) -> Option<PathBuf> {
    let macos = executable.parent()?;
    let contents = macos.parent()?;
    let bundle = contents.parent()?;
    let named = |path: &Path, name: &str| path.file_name().is_some_and(|found| found == name);
    (named(macos, "MacOS")
        && named(contents, "Contents")
        && bundle
            .extension()
            .is_some_and(|extension| extension == "app"))
    .then(|| bundle.to_path_buf())
}

/// Why the app at `bundle` cannot be replaced where it is, if it cannot.
///
/// macOS runs an app that was downloaded and never moved from a read-only
/// copy at a random path ("translocation"), and a disk image is read-only too.
fn cannot_replace(bundle: &Path) -> Option<&'static str> {
    let text = bundle.to_string_lossy();
    (text.contains("/AppTranslocation/") || text.starts_with("/Volumes/")).then_some(
        "updates: move Workspace into the Applications folder and open it from there, then try again",
    )
}

/// What [`ON_LAUNCH_VARIABLE`] asks for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum LaunchAction {
    Check,
    Install,
}

fn launch_action(value: Option<&str>) -> Option<LaunchAction> {
    match value?.trim() {
        "check" => Some(LaunchAction::Check),
        "install" => Some(LaunchAction::Install),
        _ => None,
    }
}

/// `invoke("updates_cmd", { action, args })`. Returns a JSON value or an error
/// message.
#[tauri::command]
pub async fn updates_cmd(
    app: tauri::AppHandle,
    action: String,
    args: Value,
) -> Result<Value, String> {
    check_args(&args)?;
    match action.as_str() {
        "version" => Ok(json!({ "version": app.package_info().version.to_string() })),
        "check" => os::check(&app).await,
        "install" => os::install(&app).await.map(|()| Value::Null),
        _ => Err(format!("updates: unknown action {action:?}")),
    }
}

/// Applies [`ENDPOINT_VARIABLE`] to the app's configuration, before the app is
/// built from it. A value that is refused is said so and changes nothing.
#[cfg(desktop)]
pub fn configure(context: &mut tauri::Context) {
    let value = std::env::var(ENDPOINT_VARIABLE).ok();
    let endpoint = match endpoint_override(value.as_deref()) {
        Ok(Some(endpoint)) => endpoint,
        Ok(None) => return,
        Err(error) => {
            tracing::warn!("{error}");
            return;
        }
    };
    let Some(plugin) = context.config_mut().plugins.0.get_mut("updater") else {
        return;
    };
    apply_endpoint(plugin, &endpoint);
    tracing::warn!(%endpoint, "updates are looked for at the address in {ENDPOINT_VARIABLE}");
}

#[cfg(desktop)]
pub use os::{on_launch, plugin};

/// Phones are updated by their app store.
#[cfg(not(desktop))]
mod os {
    use serde_json::Value;

    pub async fn check(_app: &tauri::AppHandle) -> Result<Value, String> {
        Err(super::NOT_INSTALLED.to_string())
    }

    pub async fn install(_app: &tauri::AppHandle) -> Result<(), String> {
        Err(super::NOT_INSTALLED.to_string())
    }
}

#[cfg(desktop)]
mod os {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Mutex;
    use std::time::Duration;

    use serde_json::Value;
    use tauri::{Emitter, Manager};
    use tauri_plugin_updater::{Update, UpdaterExt};

    use super::LaunchAction;

    /// Asking whether there is an update is one small request.
    const CHECK_TIMEOUT: Duration = Duration::from_secs(30);
    /// The archive is tens of megabytes, and some connections are slow.
    const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30 * 60);

    /// What the last `check` found, kept for `install`.
    #[derive(Default)]
    struct Found {
        update: Mutex<Option<Update>>,
        installing: AtomicBool,
    }

    /// The updater plugin, and this feature's state. The plugin's own commands
    /// stay out of the UI's reach: no capability grants them.
    pub fn plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R, tauri_plugin_updater::Config>
    {
        tauri_plugin_updater::Builder::new().build()
    }

    fn found(app: &tauri::AppHandle) -> tauri::State<'_, Found> {
        if app.try_state::<Found>().is_none() {
            app.manage(Found::default());
        }
        app.state::<Found>()
    }

    fn fail(error: impl std::fmt::Display) -> String {
        format!("updates: {error}")
    }

    /// Refuses in a copy of the app that cannot, or must not, replace itself.
    fn installed_bundle() -> Result<(), String> {
        let executable = std::env::current_exe().map_err(fail)?;
        let bundle = super::bundle_of(&executable).ok_or(super::NOT_INSTALLED)?;
        match super::cannot_replace(&bundle) {
            Some(reason) => Err(reason.to_string()),
            None => Ok(()),
        }
    }

    pub async fn check(app: &tauri::AppHandle) -> Result<Value, String> {
        installed_bundle()?;
        let current = app.package_info().version.to_string();
        let updater = app
            .updater_builder()
            .timeout(CHECK_TIMEOUT)
            .build()
            .map_err(fail)?;
        let update = updater.check().await.map_err(fail)?;

        let available = match &update {
            None => None,
            Some(update) => {
                let local_endpoint = app
                    .config()
                    .plugins
                    .0
                    .get("updater")
                    .and_then(|plugin| plugin.get("dangerousInsecureTransportProtocol"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if !super::download_allowed(&update.download_url, local_endpoint) {
                    return Err("updates: the release names a download that is not HTTPS".into());
                }
                let date = update.date.and_then(|date| {
                    date.format(&time::format_description::well_known::Rfc3339)
                        .ok()
                });
                Some(super::available_payload(
                    &update.version,
                    update.body.as_deref(),
                    date,
                )?)
            }
        };
        // The version only: release notes are text from the network.
        match &update {
            Some(update) => {
                tracing::info!(current, available = %update.version, "an update is available")
            }
            None => tracing::info!(current, "no update is available"),
        }
        *found(app).update.lock().unwrap() = update;
        Ok(super::check_payload(&current, available))
    }

    pub async fn install(app: &tauri::AppHandle) -> Result<(), String> {
        installed_bundle()?;
        let state = found(app);
        let mut update = state
            .update
            .lock()
            .unwrap()
            .clone()
            .ok_or("updates: no update was found")?;
        if state.installing.swap(true, Ordering::SeqCst) {
            return Err("updates: an update is already being installed".to_string());
        }
        update.timeout = Some(DOWNLOAD_TIMEOUT);

        tracing::info!(version = %update.version, "downloading an update");
        let mut downloaded = 0u64;
        let mut last_sent = 0u64;
        let progress = app.clone();
        let result = update
            .download_and_install(
                |chunk, total| {
                    downloaded += chunk as u64;
                    if super::progress_is_due(downloaded, last_sent, total) {
                        last_sent = downloaded;
                        let _ = progress.emit(
                            super::PROGRESS_EVENT,
                            super::progress_payload(downloaded, total),
                        );
                    }
                },
                || {},
            )
            .await;
        if let Err(error) = result {
            state.installing.store(false, Ordering::SeqCst);
            tracing::warn!(version = %update.version, %error, "the update was not installed");
            return Err(fail(error));
        }

        tracing::info!(version = %update.version, "the update is installed; restarting");
        // The relaunched app must not act on these again.
        std::env::remove_var(super::ON_LAUNCH_VARIABLE);
        // Not `restart`: called on the main thread that one skips the exit
        // event, and with it the daemon's shutdown (`lib.rs`).
        app.request_restart();
        Ok(())
    }

    /// Does what [`super::ON_LAUNCH_VARIABLE`] asks, through the same code as
    /// the UI's buttons. The outcome goes to the log.
    pub fn on_launch(app: &tauri::AppHandle) {
        let value = std::env::var(super::ON_LAUNCH_VARIABLE).ok();
        let Some(action) = super::launch_action(value.as_deref()) else {
            return;
        };
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let checked = match check(&app).await {
                Ok(checked) => checked,
                Err(error) => {
                    tracing::warn!("{error}");
                    return;
                }
            };
            if action == LaunchAction::Install && !checked["available"].is_null() {
                if let Err(error) = install(&app).await {
                    tracing::warn!("{error}");
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(text: &str) -> Url {
        Url::parse(text).unwrap()
    }

    #[test]
    fn args_are_an_object_or_absent() {
        assert!(check_args(&json!({})).is_ok());
        assert!(check_args(&Value::Null).is_ok());
        for bad in [json!("install"), json!(1), json!([]), json!(true)] {
            assert_eq!(
                check_args(&bad).unwrap_err(),
                "updates: args must be an object"
            );
        }
    }

    #[test]
    fn a_version_from_the_network_must_be_semver() {
        assert_eq!(clean_version("0.0.1").unwrap(), "0.0.1");
        assert_eq!(clean_version(" v1.2.3 ").unwrap(), "1.2.3");
        assert_eq!(clean_version("1.0.0-beta.2").unwrap(), "1.0.0-beta.2");
        for bad in ["", "1.2", "latest", "1.2.3<script>", "1.2.3\n4"] {
            assert!(
                clean_version(bad).unwrap_err().starts_with("updates: "),
                "{bad:?}"
            );
        }
    }

    #[test]
    fn notes_lose_control_characters_and_are_cut() {
        assert_eq!(clean_notes(None), None);
        assert_eq!(clean_notes(Some("  \n\t ")), None);
        assert_eq!(
            clean_notes(Some("Fixes\u{1b}[31m\r\n\tand more\0")).as_deref(),
            Some("Fixes[31m\n\tand more")
        );

        let long = "é".repeat(MAX_NOTES_CHARS + 50);
        let cut = clean_notes(Some(&long)).unwrap();
        assert_eq!(cut.chars().count(), MAX_NOTES_CHARS + 1);
        assert!(cut.ends_with('…'));
        let exact = "x".repeat(MAX_NOTES_CHARS);
        assert_eq!(clean_notes(Some(&exact)).unwrap(), exact);
    }

    #[test]
    fn check_returns_the_fields_the_ui_reads() {
        assert_eq!(
            check_payload("0.0.0", None),
            json!({ "current": "0.0.0", "available": null })
        );
        let available = available_payload(
            "v0.0.1",
            Some("Faster.\u{7}"),
            Some("2026-12-31T00:00:00Z".into()),
        )
        .unwrap();
        assert_eq!(
            check_payload("0.0.0", Some(available)),
            json!({
                "current": "0.0.0",
                "available": { "version": "0.0.1", "notes": "Faster.", "date": "2026-12-31T00:00:00Z" },
            })
        );
        assert_eq!(
            available_payload("0.0.1", None, None).unwrap(),
            json!({ "version": "0.0.1", "notes": null, "date": null })
        );
        assert!(available_payload("newest", None, None).is_err());
    }

    #[test]
    fn progress_has_the_fields_the_ui_reads() {
        assert_eq!(
            progress_payload(10, Some(40)),
            json!({ "downloaded": 10, "total": 40 })
        );
        assert_eq!(
            progress_payload(10, None),
            json!({ "downloaded": 10, "total": null })
        );
        assert_eq!(PROGRESS_EVENT, "updates://progress");
    }

    #[test]
    fn progress_is_sent_in_steps_and_at_the_end() {
        let total = Some(10 * PROGRESS_STEP_BYTES);
        assert!(!progress_is_due(1000, 0, total));
        assert!(progress_is_due(PROGRESS_STEP_BYTES, 0, total));
        assert!(!progress_is_due(
            PROGRESS_STEP_BYTES + 1,
            PROGRESS_STEP_BYTES,
            total
        ));
        // The last bytes, however few.
        assert!(progress_is_due(500, 400, Some(500)));
        assert!(!progress_is_due(500, 400, None));
    }

    #[test]
    fn the_endpoint_variable_takes_https_or_this_computer() {
        assert_eq!(endpoint_override(None).unwrap(), None);
        assert_eq!(endpoint_override(Some("  ")).unwrap(), None);
        for good in [
            "https://example.com/latest.json",
            "http://127.0.0.1:8000/latest.json",
            "http://localhost:8000/latest.json",
            "http://[::1]:8000/latest.json",
        ] {
            assert_eq!(endpoint_override(Some(good)).unwrap(), Some(url(good)));
        }
        for bad in [
            "http://example.com/latest.json",
            "http://127.0.0.1.example.com/latest.json",
            "http://localhost.example.com/latest.json",
            "http://user:secret@127.0.0.1/latest.json",
            "http://192.168.1.4/latest.json",
            "file:///tmp/latest.json",
            "ftp://127.0.0.1/latest.json",
            "latest.json",
        ] {
            let error = endpoint_override(Some(bad)).unwrap_err();
            assert!(error.starts_with("updates: "), "{bad}: {error}");
        }
    }

    #[test]
    fn another_endpoint_keeps_the_public_key() {
        let conf: Value = serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
        let shipped = conf["plugins"]["updater"].clone();

        let mut plugin = shipped.clone();
        apply_endpoint(&mut plugin, &url("http://127.0.0.1:8000/latest.json"));
        assert_eq!(
            plugin["endpoints"],
            json!(["http://127.0.0.1:8000/latest.json"])
        );
        assert_eq!(plugin["dangerousInsecureTransportProtocol"], true);
        assert_eq!(plugin["pubkey"], shipped["pubkey"]);
        assert_eq!(plugin["requireSignedVersion"], true);

        let mut plugin = shipped.clone();
        apply_endpoint(&mut plugin, &url("https://example.com/latest.json"));
        assert_eq!(plugin["dangerousInsecureTransportProtocol"], false);
        assert_eq!(plugin["pubkey"], shipped["pubkey"]);
    }

    #[test]
    fn the_shipped_configuration_asks_github_over_https_and_checks_signatures() {
        let conf: Value = serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
        let plugin = &conf["plugins"]["updater"];
        assert_eq!(
            plugin["endpoints"],
            json!([
                "https://github.com/dedhaw/solid-succotash/releases/latest/download/latest.json"
            ])
        );
        // The public half of the key releases are signed with.
        assert!(plugin["pubkey"].as_str().is_some_and(|key| key.len() > 100));
        // The archive must be signed for the version the endpoint announced.
        assert_eq!(plugin["requireSignedVersion"], true);
        for off in [
            "dangerousInsecureTransportProtocol",
            "dangerousAcceptInvalidCerts",
            "dangerousAcceptInvalidHostnames",
            "allowDowngrades",
        ] {
            assert!(plugin.get(off).is_none(), "{off} must not be set");
        }
        assert_eq!(conf["bundle"]["createUpdaterArtifacts"], true);
    }

    #[test]
    fn the_ui_has_no_updater_permission() {
        // ADR-008: the plugin is reached through `updates_cmd` only.
        let capability = include_str!("../../capabilities/default.json");
        assert!(!capability.contains("updater"), "{capability}");
    }

    #[test]
    fn the_archive_comes_over_https_or_from_a_local_test_server() {
        let https = url("https://github.com/o/r/releases/download/v0.0.1/Workspace.app.tar.gz");
        let local = url("http://127.0.0.1:8000/Workspace.app.tar.gz");
        assert!(download_allowed(&https, false));
        assert!(download_allowed(&https, true));
        assert!(download_allowed(&local, true));
        // A release on GitHub cannot point the app at this computer, or at HTTP.
        assert!(!download_allowed(&local, false));
        assert!(!download_allowed(&url("http://example.com/a.tar.gz"), true));
        assert!(!download_allowed(&url("file:///tmp/a.tar.gz"), true));
    }

    #[test]
    fn only_an_app_bundle_can_update_itself() {
        assert_eq!(
            bundle_of(Path::new(
                "/Applications/Workspace.app/Contents/MacOS/workspace-desktop"
            )),
            Some(PathBuf::from("/Applications/Workspace.app"))
        );
        // `make run-local`: the updater would replace `target/debug`.
        for other in [
            "/repo/target/debug/workspace-desktop",
            "/repo/Contents/MacOS/workspace-desktop",
            "/Applications/Workspace.app/Contents/Resources/tool",
            "/workspace-desktop",
        ] {
            assert_eq!(bundle_of(Path::new(other)), None, "{other}");
        }
    }

    #[test]
    fn an_app_that_macos_runs_from_a_read_only_copy_says_to_move_it() {
        for stuck in [
            "/private/var/folders/ab/T/AppTranslocation/1234-ABCD/d/Workspace.app",
            "/Volumes/Workspace/Workspace.app",
        ] {
            let reason = cannot_replace(Path::new(stuck)).unwrap();
            assert!(reason.contains("Applications folder"), "{reason}");
        }
        for fine in [
            "/Applications/Workspace.app",
            "/Users/someone/Applications/Workspace.app",
        ] {
            assert_eq!(cannot_replace(Path::new(fine)), None);
        }
    }

    #[test]
    fn the_launch_variable_means_check_or_install() {
        assert_eq!(launch_action(Some("check")), Some(LaunchAction::Check));
        assert_eq!(
            launch_action(Some(" install ")),
            Some(LaunchAction::Install)
        );
        for other in [None, Some(""), Some("1"), Some("true"), Some("Install")] {
            assert_eq!(launch_action(other), None);
        }
    }
}
