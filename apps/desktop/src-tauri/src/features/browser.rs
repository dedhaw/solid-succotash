//! The Browser panel's native half: one child webview per browser tab, placed
//! inside the calling window on top of the panel's DOM rectangle.
//!
//! From the UI: `invoke("browser_cmd", { action, args })`. Actions and their
//! arguments are listed on [`Action`] and in `docs/features/browser.md`.
//!
//! Pages shown here are untrusted. Three things keep them away from the app:
//!
//! 1. Only `http`/`https` URLs are accepted, and never the app's own origin
//!    ([`normalize_url`]).
//! 2. Every navigation the page itself starts (links, redirects, scripts) goes
//!    through [`navigation_allowed`], so a page cannot steer its webview onto
//!    the app's origin, where Tauri would treat it as local content.
//! 3. Tauri only lets a *remote* origin call a command when a capability with a
//!    matching `remote.urls` entry exists. `capabilities/default.json` has
//!    none, so these webviews can reach no command, core or custom.

use serde::Deserialize;
use serde_json::Value;
use url::{Host, Url};

#[cfg(target_os = "macos")]
mod logins;

/// Every browser webview label starts with this, so a tab id can never address
/// the app's own webviews.
const LABEL_PREFIX: &str = "browser-";
const DEFAULT_WINDOW: &str = "main";
/// Hosts WebView2/Android use to serve Tauri's custom protocols over http(s).
const TAURI_HOSTS: [&str; 3] = ["tauri.localhost", "ipc.localhost", "asset.localhost"];
const MAX_URL_LEN: usize = 8192;
const MAX_EXTENT: f64 = 100_000.0;

/// Where a tab's webview sits, in logical (CSS) pixels relative to the window's
/// content area. This is what `getBoundingClientRect()` returns.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Bounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Bounds {
    fn validated(self) -> Result<Self, String> {
        let all = [self.x, self.y, self.width, self.height];
        if all.iter().any(|value| !value.is_finite()) {
            return Err("browser: bounds must be finite numbers".into());
        }
        if self.width < 0.0 || self.height < 0.0 {
            return Err("browser: bounds width and height must not be negative".into());
        }
        if all.iter().any(|value| value.abs() > MAX_EXTENT) {
            return Err("browser: bounds are out of range".into());
        }
        Ok(self)
    }
}

/// A parsed `browser_cmd` call. `url` fields are still raw user input here;
/// they are checked by [`normalize_url`] when the action runs.
#[derive(Debug, Clone, PartialEq)]
pub enum Action {
    /// `open { id, url, bounds, window?, visible? }`: create the tab's webview.
    /// If it already exists it is navigated and moved instead.
    Open {
        id: String,
        url: String,
        bounds: Bounds,
        window: String,
        visible: bool,
    },
    /// `navigate { id, url }`
    Navigate { id: String, url: String },
    /// `back { id }`
    Back { id: String },
    /// `forward { id }`
    Forward { id: String },
    /// `reload { id }`
    Reload { id: String },
    /// `set_bounds { id, bounds }`
    SetBounds { id: String, bounds: Bounds },
    /// `show { id, bounds? }`
    Show { id: String, bounds: Option<Bounds> },
    /// `hide { id }`
    Hide { id: String },
    /// `close { id }`: succeeds even if the tab is already gone.
    Close { id: String },
    /// `close_all { window? }`: close every browser webview in a window. The
    /// UI calls this on start so a page reload leaves no orphans behind.
    CloseAll { window: String },
    /// `state { id }`: returns `{ id, url }` with the page's current URL.
    State { id: String },
    /// `normalize { url }`: returns `{ url }` without touching any webview.
    Normalize { url: String },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct OpenArgs {
    id: String,
    url: String,
    bounds: Bounds,
    window: Option<String>,
    visible: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct IdArgs {
    id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NavigateArgs {
    id: String,
    url: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BoundsArgs {
    id: String,
    bounds: Bounds,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ShowArgs {
    id: String,
    bounds: Option<Bounds>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WindowArgs {
    window: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UrlArgs {
    url: String,
}

fn args<T: serde::de::DeserializeOwned>(action: &str, value: &Value) -> Result<T, String> {
    // `invoke("browser_cmd", { action })` with no args arrives as null.
    let value = if value.is_null() {
        Value::Object(Default::default())
    } else {
        value.clone()
    };
    serde_json::from_value(value)
        .map_err(|error| format!("browser: bad args for {action}: {error}"))
}

fn is_label_safe(text: &str) -> bool {
    !text.is_empty()
        && text.len() <= 64
        && text
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn tab_id(id: String) -> Result<String, String> {
    if is_label_safe(&id) {
        Ok(id)
    } else {
        Err("browser: tab id must be 1-64 letters, digits, '-' or '_'".into())
    }
}

/// Tauri's own rule for labels: letters, digits and `-`, `/`, `:`, `_`.
fn window_label(window: Option<String>) -> Result<String, String> {
    let window = window.unwrap_or_else(|| DEFAULT_WINDOW.to_string());
    let valid = !window.is_empty()
        && window.len() <= 128
        && window
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '/' | ':' | '_'));
    if valid {
        Ok(window)
    } else {
        Err("browser: window label may only contain letters, digits, '-', '/', ':' or '_'".into())
    }
}

/// Turns the `(action, args)` pair from the UI into an [`Action`], rejecting
/// unknown actions, missing or extra fields, and unsafe ids or bounds.
pub fn parse_action(action: &str, value: &Value) -> Result<Action, String> {
    Ok(match action {
        "open" => {
            let a: OpenArgs = args(action, value)?;
            Action::Open {
                id: tab_id(a.id)?,
                url: a.url,
                bounds: a.bounds.validated()?,
                window: window_label(a.window)?,
                visible: a.visible.unwrap_or(true),
            }
        }
        "navigate" => {
            let a: NavigateArgs = args(action, value)?;
            Action::Navigate {
                id: tab_id(a.id)?,
                url: a.url,
            }
        }
        "set_bounds" => {
            let a: BoundsArgs = args(action, value)?;
            Action::SetBounds {
                id: tab_id(a.id)?,
                bounds: a.bounds.validated()?,
            }
        }
        "show" => {
            let a: ShowArgs = args(action, value)?;
            Action::Show {
                id: tab_id(a.id)?,
                bounds: a.bounds.map(Bounds::validated).transpose()?,
            }
        }
        "back" | "forward" | "reload" | "hide" | "close" | "state" => {
            let id = tab_id(args::<IdArgs>(action, value)?.id)?;
            match action {
                "back" => Action::Back { id },
                "forward" => Action::Forward { id },
                "reload" => Action::Reload { id },
                "hide" => Action::Hide { id },
                "close" => Action::Close { id },
                _ => Action::State { id },
            }
        }
        "close_all" => Action::CloseAll {
            window: window_label(args::<WindowArgs>(action, value)?.window)?,
        },
        "normalize" => Action::Normalize {
            url: args::<UrlArgs>(action, value)?.url,
        },
        other => return Err(format!("browser: unknown action {other:?}")),
    })
}

fn is_loopback(host: &Host<&str>) -> bool {
    match host {
        Host::Domain(name) => {
            let name = name.trim_end_matches('.').to_ascii_lowercase();
            name == "localhost" || name.ends_with(".localhost")
        }
        Host::Ipv4(ip) => ip.is_loopback() || ip.is_unspecified(),
        Host::Ipv6(ip) => {
            ip.is_loopback()
                || ip.is_unspecified()
                || ip
                    .to_ipv4_mapped()
                    .is_some_and(|v4| v4.is_loopback() || v4.is_unspecified())
        }
    }
}

/// True if `url` is served by the app itself: Tauri's protocol hosts, or the
/// dev server (`dev_url`, set only in a dev build) under any loopback name.
/// Tauri treats such pages as local content with access to the app's commands,
/// so the browser must never show them.
pub fn is_app_origin(url: &Url, dev_url: Option<&Url>) -> bool {
    let Some(host) = url.host() else {
        return false;
    };
    if let Host::Domain(name) = &host {
        let name = name.trim_end_matches('.').to_ascii_lowercase();
        if TAURI_HOSTS.contains(&name.as_str()) {
            return true;
        }
    }
    let Some(dev) = dev_url else {
        return false;
    };
    let Some(dev_host) = dev.host() else {
        return false;
    };
    if url.port_or_known_default() != dev.port_or_known_default() {
        return false;
    }
    host == dev_host || (is_loopback(&host) && is_loopback(&dev_host))
}

/// True for input like `localhost:3000`, `my-mac:8080/docs` or `10.0.0.2:5173`:
/// text before the first colon that is a host, and a port after it.
fn looks_like_host_port(input: &str) -> bool {
    let Some((host, rest)) = input.split_once(':') else {
        return false;
    };
    let port: &str = rest.split(['/', '?', '#']).next().unwrap_or("");
    !host.is_empty()
        && host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
        && !port.is_empty()
        && port.len() <= 5
        && port.chars().all(|c| c.is_ascii_digit())
}

/// Returns the scheme if `input` starts with one (`javascript:`, `file:`...).
fn explicit_scheme(input: &str) -> Option<&str> {
    let end = input.find([':', '/', '?', '#'])?;
    let scheme = &input[..end];
    let mut chars = scheme.chars();
    let valid = input[end..].starts_with(':')
        && chars.next().is_some_and(|c| c.is_ascii_alphabetic())
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '+' || c == '-' || c == '.');
    valid.then_some(scheme)
}

/// Plain `http` for hosts that are almost never served over TLS: loopback, IP
/// addresses, single-label machine names and `.local`/`.internal` names.
fn default_scheme(host_part: &str) -> &'static str {
    let authority = host_part.split(['/', '?', '#']).next().unwrap_or("");
    if authority.starts_with('[') {
        return "http";
    }
    let host = authority
        .rsplit_once(':')
        .map_or(authority, |(host, _)| host)
        .trim_end_matches('.')
        .to_ascii_lowercase();
    let local = host == "localhost"
        || !host.contains('.')
        || host.parse::<std::net::Ipv4Addr>().is_ok()
        || [".localhost", ".local", ".internal", ".lan", ".test"]
            .iter()
            .any(|suffix| host.ends_with(suffix));
    if local {
        "http"
    } else {
        "https"
    }
}

/// Turns what the user typed into a URL the browser may load.
///
/// - `localhost:3000` → `http://localhost:3000/`, `example.com` → `https://example.com/`
/// - Only `http` and `https` are allowed: `file:`, `javascript:`, `data:`,
///   `tauri:` and every other scheme are refused.
/// - The app's own origin is refused (see [`is_app_origin`]).
pub fn normalize_url(input: &str, dev_url: Option<&Url>) -> Result<Url, String> {
    let input = input.trim();
    if input.is_empty() {
        return Err("Enter an address, for example localhost:3000.".into());
    }
    if input.len() > MAX_URL_LEN {
        return Err("That address is too long.".into());
    }
    if input.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("That does not look like an address. Addresses cannot contain spaces.".into());
    }

    let candidate = if input.contains("://") {
        input.to_string()
    } else if looks_like_host_port(input) {
        format!("{}://{input}", default_scheme(input))
    } else if let Some(scheme) = explicit_scheme(input) {
        if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
            return Err(format!(
                "Only http and https addresses can be opened here, not {}:.",
                scheme.to_ascii_lowercase()
            ));
        }
        input.to_string()
    } else {
        format!("{}://{input}", default_scheme(input))
    };

    let url = Url::parse(&candidate).map_err(|_| "That does not look like an address.")?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err(format!(
            "Only http and https addresses can be opened here, not {}:.",
            url.scheme()
        ));
    }
    if url.host_str().is_none_or(str::is_empty) {
        return Err("That address has no host name.".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("Addresses with a user name or password in them are not supported.".into());
    }
    if is_app_origin(&url, dev_url) {
        return Err("That address is the Workspace app itself and cannot be opened here.".into());
    }
    Ok(url)
}

/// Decides whether a webview may follow a navigation it started itself. Called
/// for every frame, so the schemes sub-frames legitimately use are allowed;
/// none of them can reach the app (Tauri rejects their opaque origins).
pub fn navigation_allowed(url: &Url, dev_url: Option<&Url>) -> bool {
    match url.scheme() {
        "http" | "https" => !is_app_origin(url, dev_url),
        "about" => matches!(url.path(), "blank" | "srcdoc"),
        "blob" | "data" => true,
        _ => false,
    }
}

/// Whether a window a page tries to open may become a browser tab: only a web
/// address the page could also have navigated to.
fn opens_as_tab(url: &Url, dev_url: Option<&Url>) -> bool {
    matches!(url.scheme(), "http" | "https") && navigation_allowed(url, dev_url)
}

/// True for a dotted version number such as `18.5` or `26.0.1`.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn is_version(text: &str) -> bool {
    text.len() <= 16
        && text
            .split('.')
            .all(|part| !part.is_empty() && part.chars().all(|c| c.is_ascii_digit()))
}

fn label_for(id: &str) -> String {
    format!("{LABEL_PREFIX}{id}")
}

/// How far left of its place a hidden webview is kept: wider than any window.
const PARKED: f64 = 100_000.0;

/// Where a tab's webview belongs, and whether it shows there.
///
/// A hidden webview is also moved out of the window. WebKit answers AppKit's
/// "who takes a drag at this point" from the webview's frame alone, hidden or
/// not, so one left in place takes every file dropped on the part of the app
/// it used to cover, and the app never hears of the drop.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Place {
    bounds: Bounds,
    visible: bool,
}

impl Place {
    /// The frame to give the webview. Parked, it keeps its size, so the page
    /// is not laid out again each time its tab is hidden.
    fn frame(self) -> Bounds {
        if self.visible {
            return self.bounds;
        }
        Bounds {
            x: self.bounds.x - PARKED,
            ..self.bounds
        }
    }
}

/// `invoke("browser_cmd", { action, args })`. Returns a JSON value or an error
/// message.
#[tauri::command]
pub async fn browser_cmd(
    app: tauri::AppHandle,
    action: String,
    args: Value,
) -> Result<Value, String> {
    let action = parse_action(&action, &args)?;
    native::run(&app, action)
}

#[cfg(desktop)]
mod native {
    use std::collections::HashMap;
    use std::sync::{LazyLock, Mutex, MutexGuard, PoisonError};

    use serde_json::{json, Value};
    use tauri::webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder};
    use tauri::{
        AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Rect, Webview, WebviewUrl,
    };
    use url::Url;

    #[cfg(target_os = "macos")]
    use super::logins;
    use super::{
        label_for, navigation_allowed, normalize_url, opens_as_tab, Action, Bounds, Place,
        LABEL_PREFIX,
    };

    /// The place of every open webview, by label. Held while a webview is
    /// moved, shown or hidden: commands run side by side, and a move that
    /// comes in after a hide must not put the webview back.
    fn places() -> MutexGuard<'static, HashMap<String, Place>> {
        static PLACES: LazyLock<Mutex<HashMap<String, Place>>> = LazyLock::new(Mutex::default);
        PLACES.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Moves the webview to where `place` has it, and shows or hides it.
    fn put(webview: &Webview, place: Place) -> Result<(), String> {
        if !place.visible {
            webview.hide().map_err(text)?;
        }
        webview.set_bounds(rect(place.frame())).map_err(text)?;
        if place.visible {
            webview.show().map_err(text)?;
        }
        Ok(())
    }

    /// The dev server's URL in a dev build, where Tauri treats it as the app.
    fn dev_url(app: &AppHandle) -> Option<Url> {
        if tauri::is_dev() {
            app.config().build.dev_url.clone()
        } else {
            None
        }
    }

    fn text(error: tauri::Error) -> String {
        format!("browser: {error}")
    }

    fn rect(bounds: Bounds) -> Rect {
        Rect {
            position: LogicalPosition::new(bounds.x, bounds.y).into(),
            size: LogicalSize::new(bounds.width, bounds.height).into(),
        }
    }

    /// What Safari says it is, version aside. WKWebView says the same without
    /// the `Version/… Safari/…` end, and sites that go by the name then take it
    /// for an unknown old browser: Google serves a plain page that is always
    /// light, so a search would not follow the app's (the system's) dark mode.
    #[cfg(target_os = "macos")]
    const SAFARI_AGENT: &str =
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";
    /// The Safari version to claim when this Mac's cannot be read.
    #[cfg(target_os = "macos")]
    const SAFARI_VERSION: &str = "18.5";

    /// The user agent of this Mac's Safari, which pages get the same engine as.
    #[cfg(target_os = "macos")]
    fn user_agent() -> &'static str {
        static AGENT: std::sync::OnceLock<String> = std::sync::OnceLock::new();
        AGENT.get_or_init(|| {
            let installed = std::process::Command::new("/usr/bin/defaults")
                .args([
                    "read",
                    "/Applications/Safari.app/Contents/Info",
                    "CFBundleShortVersionString",
                ])
                .output()
                .ok()
                .filter(|output| output.status.success())
                .and_then(|output| String::from_utf8(output.stdout).ok())
                .map(|version| version.trim().to_string())
                .filter(|version| super::is_version(version));
            let version = installed.as_deref().unwrap_or(SAFARI_VERSION);
            format!("{SAFARI_AGENT} Version/{version} Safari/605.1.15")
        })
    }

    fn find(app: &AppHandle, id: &str) -> Result<Webview, String> {
        app.get_webview(&label_for(id))
            .ok_or_else(|| format!("browser: no tab {id:?}"))
    }

    fn open(
        app: &AppHandle,
        id: &str,
        url: Url,
        bounds: Bounds,
        window: &str,
        visible: bool,
    ) -> Result<(), String> {
        let place = Place { bounds, visible };
        if let Some(existing) = app.get_webview(&label_for(id)) {
            existing.navigate(url).map_err(text)?;
            let mut places = places();
            places.insert(label_for(id), place);
            return put(&existing, place);
        }

        let host = app
            .get_window(window)
            .ok_or_else(|| format!("browser: no window {window:?}"))?;
        let dev = dev_url(app);

        // The UI hears about the page through Tauri events sent to its window.
        let emit = {
            let app = app.clone();
            let window = window.to_string();
            let id = id.to_string();
            move |event: &str, mut payload: Value| {
                payload["id"] = json!(id);
                let _ = app.emit_to(window.as_str(), event, payload);
            }
        };
        let (on_load, on_title, on_new) = (emit.clone(), emit.clone(), emit);
        let new_window_dev = dev.clone();

        let builder = WebviewBuilder::new(label_for(id), WebviewUrl::External(url));
        // The other platforms' webviews name a known browser already.
        #[cfg(target_os = "macos")]
        let builder = builder.user_agent(user_agent());
        let builder = builder
            // Or a file dropped on a web page (an upload field) never reaches it.
            .disable_drag_drop_handler()
            .on_navigation(move |target| navigation_allowed(target, dev.as_ref()))
            .on_page_load(move |_, payload| {
                let loading = matches!(payload.event(), PageLoadEvent::Started);
                #[cfg(target_os = "macos")]
                if !loading {
                    logins::page_loaded();
                }
                on_load(
                    "browser:page",
                    json!({ "url": payload.url().as_str(), "loading": loading }),
                );
            })
            .on_document_title_changed(move |_, title| {
                on_title("browser:title", json!({ "title": title }));
            })
            // Pages never get a native window of their own; the UI is asked to
            // open the address as a tab, where it is validated like any other.
            .on_new_window(move |target, _| {
                if opens_as_tab(&target, new_window_dev.as_ref()) {
                    on_new("browser:new-tab", json!({ "url": target.as_str() }));
                }
                NewWindowResponse::Deny
            });

        let frame = place.frame();
        let mut places = places();
        let webview = host
            .add_child(
                builder,
                LogicalPosition::new(frame.x, frame.y),
                LogicalSize::new(frame.width, frame.height),
            )
            .map_err(text)?;
        places.insert(label_for(id), place);
        if !visible {
            webview.hide().map_err(text)?;
        }
        Ok(())
    }

    /// Changes where a tab's webview belongs or whether it shows, and applies it.
    fn change(app: &AppHandle, id: &str, edit: impl FnOnce(&mut Place)) -> Result<(), String> {
        let webview = find(app, id)?;
        let mut places = places();
        let place = places
            .get_mut(&label_for(id))
            .ok_or_else(|| format!("browser: no tab {id:?}"))?;
        let before = *place;
        edit(place);
        let place = *place;
        if place.visible == before.visible && place.frame() == before.frame() {
            return Ok(());
        }
        put(&webview, place)
    }

    pub fn run(app: &AppHandle, action: Action) -> Result<Value, String> {
        match action {
            Action::Normalize { url } => {
                let url = normalize_url(&url, dev_url(app).as_ref())?;
                Ok(json!({ "url": url.as_str() }))
            }
            Action::Open {
                id,
                url,
                bounds,
                window,
                visible,
            } => {
                let url = normalize_url(&url, dev_url(app).as_ref())?;
                let shown = url.to_string();
                // Or the page would load signed out.
                #[cfg(target_os = "macos")]
                logins::restore(app);
                open(app, &id, url, bounds, &window, visible)?;
                Ok(json!({ "id": id, "url": shown }))
            }
            Action::Navigate { id, url } => {
                let url = normalize_url(&url, dev_url(app).as_ref())?;
                let shown = url.to_string();
                find(app, &id)?.navigate(url).map_err(text)?;
                Ok(json!({ "id": id, "url": shown }))
            }
            // The webview API has no history calls, so use the page's own.
            Action::Back { id } => {
                find(app, &id)?.eval("history.back()").map_err(text)?;
                Ok(Value::Null)
            }
            Action::Forward { id } => {
                find(app, &id)?.eval("history.forward()").map_err(text)?;
                Ok(Value::Null)
            }
            Action::Reload { id } => {
                find(app, &id)?.reload().map_err(text)?;
                Ok(Value::Null)
            }
            Action::SetBounds { id, bounds } => {
                change(app, &id, |place| place.bounds = bounds)?;
                Ok(Value::Null)
            }
            Action::Show { id, bounds } => {
                change(app, &id, |place| {
                    place.bounds = bounds.unwrap_or(place.bounds);
                    place.visible = true;
                })?;
                Ok(Value::Null)
            }
            Action::Hide { id } => {
                change(app, &id, |place| place.visible = false)?;
                Ok(Value::Null)
            }
            Action::Close { id } => {
                if let Some(webview) = app.get_webview(&label_for(&id)) {
                    webview.close().map_err(text)?;
                }
                places().remove(&label_for(&id));
                Ok(Value::Null)
            }
            Action::CloseAll { window } => {
                let mut closed = 0;
                for (label, webview) in app.webviews() {
                    if label.starts_with(LABEL_PREFIX) && webview.window().label() == window {
                        webview.close().map_err(text)?;
                        places().remove(&label);
                        closed += 1;
                    }
                }
                Ok(json!({ "closed": closed }))
            }
            Action::State { id } => {
                let url = find(app, &id)?.url().map_err(text)?;
                Ok(json!({ "id": id, "url": url.as_str() }))
            }
        }
    }
}

#[cfg(not(desktop))]
mod native {
    use serde_json::{json, Value};

    use super::{normalize_url, Action};

    /// Child webviews are desktop-only; the mobile UI uses its iframe fallback.
    pub fn run(_app: &tauri::AppHandle, action: Action) -> Result<Value, String> {
        match action {
            Action::Normalize { url } => Ok(json!({ "url": normalize_url(&url, None)?.as_str() })),
            _ => Err("browser: embedded pages are not available on this platform".into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn ok(input: &str) -> String {
        normalize_url(input, None).unwrap().to_string()
    }

    fn dev() -> Url {
        Url::parse("http://localhost:1420").unwrap()
    }

    #[test]
    fn only_dotted_numbers_are_versions() {
        for good in ["18.5", "26.0.1", "27"] {
            assert!(is_version(good), "{good}");
        }
        for bad in [
            "",
            "18.",
            ".5",
            "18.5 (beta)",
            "1.2\r\nX-Evil: 1",
            "12345678901234567",
        ] {
            assert!(!is_version(bad), "{bad:?}");
        }
    }

    #[test]
    fn bare_local_addresses_get_http() {
        assert_eq!(ok("localhost:3000"), "http://localhost:3000/");
        assert_eq!(
            ok("  localhost:5173/docs?a=1#top "),
            "http://localhost:5173/docs?a=1#top"
        );
        assert_eq!(ok("127.0.0.1:8080"), "http://127.0.0.1:8080/");
        assert_eq!(ok("localhost"), "http://localhost/");
        assert_eq!(ok("[::1]:3000"), "http://[::1]:3000/");
        assert_eq!(ok("my-mac:8080"), "http://my-mac:8080/");
        assert_eq!(ok("devbox.local/status"), "http://devbox.local/status");
        assert_eq!(ok("app.localhost:3000"), "http://app.localhost:3000/");
    }

    #[test]
    fn bare_public_names_get_https() {
        assert_eq!(ok("example.com"), "https://example.com/");
        assert_eq!(ok("docs.rs/tauri"), "https://docs.rs/tauri");
        assert_eq!(ok("example.com:8443/x"), "https://example.com:8443/x");
    }

    #[test]
    fn explicit_http_and_https_are_kept() {
        assert_eq!(
            ok("http://example.com/a b".replace(' ', "%20").as_str()),
            "http://example.com/a%20b"
        );
        assert_eq!(ok("https://localhost:3000"), "https://localhost:3000/");
        assert_eq!(ok("HTTP://Example.com"), "http://example.com/");
        assert_eq!(ok("http:example.com"), "http://example.com/");
    }

    #[test]
    fn other_schemes_are_refused() {
        for input in [
            "file:///etc/passwd",
            "file:/etc/passwd",
            "javascript:alert(1)",
            "JavaScript:alert(1)",
            "data:text/html,<h1>x</h1>",
            "tauri://localhost/index.html",
            "tauri:localhost",
            "ipc://localhost/daemon_info",
            "asset://localhost/x",
            "about:blank",
            "blob:https://example.com/1",
            "ftp://example.com",
            "ws://localhost:3000",
            "view-source:https://example.com",
        ] {
            let error = normalize_url(input, None).unwrap_err();
            assert!(error.contains("Only http and https"), "{input}: {error}");
        }
    }

    #[test]
    fn junk_is_refused_with_a_plain_message() {
        assert!(normalize_url("", None)
            .unwrap_err()
            .contains("Enter an address"));
        assert!(normalize_url("   ", None)
            .unwrap_err()
            .contains("Enter an address"));
        assert!(normalize_url("how do I centre a div", None)
            .unwrap_err()
            .contains("spaces"));
        assert!(normalize_url("java\nscript:alert(1)", None).is_err());
        assert!(normalize_url("http://", None).is_err());
        assert!(normalize_url(&format!("example.com/{}", "a".repeat(9000)), None).is_err());
        assert!(normalize_url("https://user:pw@example.com", None)
            .unwrap_err()
            .contains("user name"));
    }

    #[test]
    fn the_apps_own_origin_is_refused() {
        let dev = dev();
        for input in [
            "http://tauri.localhost/",
            "https://tauri.localhost/index.html",
            "https://TAURI.localhost./",
            "http://ipc.localhost/daemon_info",
            "http://asset.localhost/x",
            "localhost:1420",
            "http://localhost:1420/?view=browser",
            "http://127.0.0.1:1420",
            "http://[::1]:1420",
            "http://0.0.0.0:1420",
            "https://localhost:1420",
            "http://foo.localhost:1420",
        ] {
            let error = normalize_url(input, Some(&dev)).unwrap_err();
            assert!(error.contains("Workspace app itself"), "{input}: {error}");
        }
        // Other ports on the same machine are ordinary dev servers.
        assert!(normalize_url("localhost:3000", Some(&dev)).is_ok());
        // With no dev server (a release build) port 1420 is just a port.
        assert!(normalize_url("localhost:1420", None).is_ok());
        // A remote host on the dev port is not the app.
        assert!(normalize_url("http://example.com:1420", Some(&dev)).is_ok());
    }

    #[test]
    fn a_non_loopback_dev_url_blocks_exactly_that_host() {
        let dev = Url::parse("http://192.168.1.20:1420").unwrap();
        assert!(normalize_url("192.168.1.20:1420", Some(&dev)).is_err());
        assert!(normalize_url("192.168.1.21:1420", Some(&dev)).is_ok());
        assert!(normalize_url("localhost:1420", Some(&dev)).is_ok());
    }

    #[test]
    fn page_started_navigations_are_filtered() {
        let dev = dev();
        let allowed = |text: &str| navigation_allowed(&Url::parse(text).unwrap(), Some(&dev));
        assert!(allowed("https://example.com/next"));
        assert!(allowed("http://localhost:3000/"));
        assert!(allowed("about:blank"));
        assert!(allowed("about:srcdoc"));
        assert!(allowed("blob:https://example.com/0c1d"));
        assert!(allowed("data:text/html,hi"));

        assert!(!allowed("tauri://localhost/index.html"));
        assert!(!allowed("http://tauri.localhost/"));
        assert!(!allowed("http://localhost:1420/"));
        assert!(!allowed("http://127.0.0.1:1420/?view=terminal"));
        assert!(!allowed("file:///etc/passwd"));
        assert!(!allowed("javascript:alert(1)"));
        assert!(!allowed("ipc://localhost/daemon_info"));
        assert!(!allowed("about:config"));
        assert!(!allowed("mailto:someone@example.com"));
    }

    fn bounds() -> Value {
        json!({ "x": 260, "y": 110.5, "width": 1020, "height": 700 })
    }

    #[test]
    fn open_parses_with_defaults() {
        let action = parse_action(
            "open",
            &json!({ "id": "t-1", "url": "localhost:3000", "bounds": bounds() }),
        )
        .unwrap();
        assert_eq!(
            action,
            Action::Open {
                id: "t-1".into(),
                url: "localhost:3000".into(),
                bounds: Bounds {
                    x: 260.0,
                    y: 110.5,
                    width: 1020.0,
                    height: 700.0
                },
                window: "main".into(),
                visible: true,
            }
        );
    }

    #[test]
    fn open_takes_a_window_and_visibility() {
        let action = parse_action(
            "open",
            &json!({ "id": "a", "url": "x", "bounds": bounds(), "window": "popout-2", "visible": false }),
        )
        .unwrap();
        assert!(matches!(
            action,
            Action::Open { ref window, visible: false, .. } if window == "popout-2"
        ));
    }

    #[test]
    fn simple_actions_parse() {
        let id = json!({ "id": "tab_9" });
        assert_eq!(
            parse_action("back", &id),
            Ok(Action::Back { id: "tab_9".into() })
        );
        assert_eq!(
            parse_action("forward", &id),
            Ok(Action::Forward { id: "tab_9".into() })
        );
        assert_eq!(
            parse_action("reload", &id),
            Ok(Action::Reload { id: "tab_9".into() })
        );
        assert_eq!(
            parse_action("hide", &id),
            Ok(Action::Hide { id: "tab_9".into() })
        );
        assert_eq!(
            parse_action("close", &id),
            Ok(Action::Close { id: "tab_9".into() })
        );
        assert_eq!(
            parse_action("state", &id),
            Ok(Action::State { id: "tab_9".into() })
        );
        assert_eq!(
            parse_action("show", &id),
            Ok(Action::Show {
                id: "tab_9".into(),
                bounds: None
            })
        );
        assert_eq!(
            parse_action("navigate", &json!({ "id": "a", "url": "example.com" })),
            Ok(Action::Navigate {
                id: "a".into(),
                url: "example.com".into()
            })
        );
        assert_eq!(
            parse_action("normalize", &json!({ "url": "example.com" })),
            Ok(Action::Normalize {
                url: "example.com".into()
            })
        );
        assert!(matches!(
            parse_action("set_bounds", &json!({ "id": "a", "bounds": bounds() })),
            Ok(Action::SetBounds { .. })
        ));
        assert!(matches!(
            parse_action("show", &json!({ "id": "a", "bounds": bounds() })),
            Ok(Action::Show {
                bounds: Some(_),
                ..
            })
        ));
    }

    #[test]
    fn close_all_defaults_to_the_main_window() {
        assert_eq!(
            parse_action("close_all", &Value::Null),
            Ok(Action::CloseAll {
                window: "main".into()
            })
        );
        assert_eq!(
            parse_action("close_all", &json!({ "window": "popout-1" })),
            Ok(Action::CloseAll {
                window: "popout-1".into()
            })
        );
    }

    #[test]
    fn unknown_actions_and_bad_args_are_errors() {
        assert!(parse_action("explode", &json!({}))
            .unwrap_err()
            .contains("unknown action"));
        // Missing fields.
        assert!(parse_action("back", &Value::Null)
            .unwrap_err()
            .contains("bad args"));
        assert!(parse_action("open", &json!({ "id": "a", "url": "x" })).is_err());
        assert!(parse_action("navigate", &json!({ "id": "a" })).is_err());
        // Wrong types and unexpected fields.
        assert!(parse_action("back", &json!({ "id": 7 })).is_err());
        assert!(parse_action("back", &json!({ "id": "a", "label": "main" })).is_err());
        assert!(parse_action("back", &json!("a")).is_err());
    }

    #[test]
    fn ids_cannot_address_other_webviews() {
        for id in [
            "",
            "main",
            "../main",
            "a b",
            "a/b",
            "a:b",
            "é",
            &"x".repeat(65),
        ] {
            let result = parse_action("close", &json!({ "id": id }));
            if id == "main" {
                // A plain word is a valid id, but it only ever names `browser-main`.
                assert_eq!(label_for(id), "browser-main");
                assert!(result.is_ok());
            } else {
                assert!(result.is_err(), "{id:?} should be rejected");
            }
        }
        assert!(parse_action("close_all", &json!({ "window": "a b" })).is_err());
    }

    #[test]
    fn bounds_are_validated() {
        let with =
            |bounds: Value| parse_action("set_bounds", &json!({ "id": "a", "bounds": bounds }));
        assert!(with(json!({ "x": 0, "y": 0, "width": 0, "height": 0 })).is_ok());
        assert!(with(json!({ "x": -20, "y": -5, "width": 10, "height": 10 })).is_ok());
        assert!(with(json!({ "x": 0, "y": 0, "width": -1, "height": 10 })).is_err());
        assert!(with(json!({ "x": 0, "y": 0, "width": 10, "height": 1e9 })).is_err());
        assert!(with(json!({ "x": 0, "y": 0, "width": 10 })).is_err());
        assert!(with(json!({ "x": "0", "y": 0, "width": 10, "height": 10 })).is_err());
        assert!(with(json!({ "x": 0, "y": 0, "width": 10, "height": 10, "z": 1 })).is_err());
    }

    #[test]
    fn no_capability_covers_a_remote_page() {
        // Tauri lets a remote origin call commands only if a capability has a
        // `remote` entry. That none has is what keeps pages shown here out.
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("capabilities");
        let mut checked = 0;
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if !path.is_file() {
                continue;
            }
            let text = std::fs::read_to_string(&path).unwrap();
            assert!(!text.contains("remote"), "{}", path.display());
            checked += 1;
        }
        assert!(checked > 0);
        // Capabilities can also be written inline in the app's config.
        let conf: Value = serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
        assert_eq!(conf["app"]["security"].get("capabilities"), None);
    }

    #[test]
    fn a_page_may_open_only_web_addresses_as_tabs() {
        let dev = dev();
        let opens = |text: &str| opens_as_tab(&Url::parse(text).unwrap(), Some(&dev));
        assert!(opens("https://example.com/next"));
        assert!(opens("http://localhost:3000/"));
        // Fine inside a page's own frames, but not as a tab.
        assert!(!opens("about:blank"));
        assert!(!opens("data:text/html,hi"));
        assert!(!opens("blob:https://example.com/0c1d"));
        // Never the app itself or another program.
        assert!(!opens("http://127.0.0.1:1420/"));
        assert!(!opens("https://tauri.localhost/"));
        assert!(!opens("tauri://localhost/index.html"));
        assert!(!opens("file:///etc/passwd"));
        assert!(!opens("mailto:someone@example.com"));
    }

    #[test]
    fn other_spellings_of_loopback_do_not_reach_the_app() {
        let dev = dev();
        for input in [
            "http://[::ffff:127.0.0.1]:1420",
            "http://[::ffff:0.0.0.0]:1420",
            "http://[::]:1420",
            "http://127.1:1420",
            "http://2130706433:1420",
            "http://127.8.9.1:1420",
            "http://LOCALHOST.:1420",
        ] {
            let error = normalize_url(input, Some(&dev)).unwrap_err();
            assert!(error.contains("Workspace app itself"), "{input}: {error}");
        }
        // Another machine that happens to use the dev server's port.
        assert!(normalize_url("http://[2001:db8::1]:1420", Some(&dev)).is_ok());
        assert!(normalize_url("http://notlocalhost:1420", Some(&dev)).is_ok());
    }

    #[test]
    fn a_dev_url_without_a_host_blocks_only_tauris_own_hosts() {
        let dev = Url::parse("data:,dev").unwrap();
        assert!(normalize_url("localhost:1420", Some(&dev)).is_ok());
        assert!(normalize_url("http://tauri.localhost", Some(&dev)).is_err());
    }

    #[test]
    fn a_bad_port_is_not_an_address() {
        for input in ["localhost:99999", "example.com:123456", "localhost:80a"] {
            assert!(normalize_url(input, None).is_err(), "{input}");
        }
    }

    #[test]
    fn addresses_are_accepted_up_to_the_length_limit() {
        let host = "example.com/";
        let longest = format!("{host}{}", "a".repeat(MAX_URL_LEN - host.len()));
        assert!(normalize_url(&longest, None).is_ok());
        assert!(normalize_url(&format!("{longest}a"), None)
            .unwrap_err()
            .contains("too long"));
    }

    #[test]
    fn bounds_that_are_not_numbers_are_refused() {
        // JSON cannot carry these, but `validated` is what native code trusts.
        let ok = Bounds {
            x: 0.0,
            y: 0.0,
            width: 10.0,
            height: 10.0,
        };
        for bad in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            assert!(Bounds { x: bad, ..ok }.validated().is_err(), "{bad}");
            assert!(Bounds { height: bad, ..ok }.validated().is_err(), "{bad}");
        }
        assert_eq!(ok.validated(), Ok(ok));
    }

    #[test]
    fn a_hidden_page_is_out_of_the_window_so_it_takes_no_dropped_file() {
        let bounds = Bounds {
            x: 260.0,
            y: 110.5,
            width: 1020.0,
            height: 700.0,
        };
        let shown = Place {
            bounds,
            visible: true,
        };
        assert_eq!(shown.frame(), bounds);

        let hidden = Place {
            visible: false,
            ..shown
        };
        let parked = hidden.frame();
        assert!(parked.x + parked.width < 0.0, "{parked:?}");
        // The same size, or the page is laid out again each time it is hidden.
        assert_eq!((parked.width, parked.height), (bounds.width, bounds.height));
        // Also after a move that was on its way when the page was hidden.
        let moved = Place {
            bounds: Bounds {
                x: 9_000.0,
                ..bounds
            },
            ..hidden
        };
        assert!(moved.frame().x + bounds.width < 0.0);
    }

    #[test]
    fn tabs_can_live_in_every_window_the_app_opens() {
        use crate::features::windows::{label_for as window_label_for, main_label, Kind};

        let longest = "x".repeat(64);
        for window in [
            main_label(1),
            main_label(12),
            window_label_for(Kind::Panel, "browser", 1),
            window_label_for(Kind::Widget, &longest, u32::MAX),
        ] {
            assert_eq!(
                parse_action("close_all", &json!({ "window": window })),
                Ok(Action::CloseAll {
                    window: window.clone()
                })
            );
            // `close_all` closes by prefix: it must never match the app's own.
            assert!(!window.starts_with(LABEL_PREFIX), "{window}");
        }
        for window in ["", &"x".repeat(129)] {
            assert!(parse_action("close_all", &json!({ "window": window })).is_err());
        }
    }
}
