//! Pop-out panel windows and always-on-top widget windows.
//!
//! Every window loads `index.html?view=<feature>[&widget=1]`, which the UI
//! renders as that single panel. A window's label encodes what it shows
//! (`panel:terminal`, `panel:terminal:2`, `widget:agents`), so the list of open
//! windows needs no state of its own.
//!
//! Actions (`invoke("windows_cmd", { action, args })`):
//!
//! | action | args | returns |
//! |---|---|---|
//! | `open` | `{ feature, kind?, widget?, new?, title?, width?, height?, x?, y? }` | `WindowInfo` |
//! | `list` | none | `WindowInfo[]` |
//! | `focus` | `{ label }` | `null` |
//! | `close` | `{ label }` | `null` |
//! | `close_all` | `{ kind? }` | `{ closed }` |
//!
//! Widget position and size are remembered per feature in
//! `<app data dir>/windows.json`.

use std::collections::BTreeMap;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Emitted to every window when a panel or widget window opens or closes.
pub const CHANGED_EVENT: &str = "windows:changed";

const MAX_FEATURE_LEN: usize = 64;
const MAX_TITLE_LEN: usize = 80;
const MAX_SIZE: f64 = 10_000.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Panel,
    Widget,
}

impl Kind {
    fn as_str(self) -> &'static str {
        match self {
            Kind::Panel => "panel",
            Kind::Widget => "widget",
        }
    }

    fn parse(text: &str) -> Option<Self> {
        match text {
            "panel" => Some(Kind::Panel),
            "widget" => Some(Kind::Widget),
            _ => None,
        }
    }

    fn default_size(self) -> (f64, f64) {
        match self {
            Kind::Panel => (960.0, 640.0),
            Kind::Widget => (320.0, 220.0),
        }
    }

    fn min_size(self) -> (f64, f64) {
        match self {
            Kind::Panel => (360.0, 240.0),
            Kind::Widget => (180.0, 96.0),
        }
    }
}

/// One open window, as returned by `open` and `list`.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct WindowInfo {
    pub label: String,
    /// Feature id shown in the window; `None` for the main window.
    pub feature: Option<String>,
    /// `"main"`, `"panel"` or `"widget"`.
    pub kind: String,
    pub title: String,
    pub focused: bool,
}

/// A validated `open` request.
#[derive(Clone, Debug, PartialEq)]
pub struct OpenRequest {
    pub feature: String,
    pub kind: Kind,
    /// Open another window even if one for this feature and kind exists.
    pub new: bool,
    pub title: Option<String>,
    pub width: Option<f64>,
    pub height: Option<f64>,
    pub x: Option<f64>,
    pub y: Option<f64>,
}

/// Feature ids become part of a window label and a URL, so keep them boring.
pub fn validate_feature(feature: &str) -> Result<(), String> {
    let ok = !feature.is_empty()
        && feature.len() <= MAX_FEATURE_LEN
        && feature
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_');
    if ok {
        Ok(())
    } else {
        Err(format!("windows: invalid feature id {feature:?}"))
    }
}

fn clean_title(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_control())
        .take(MAX_TITLE_LEN)
        .collect();
    let cleaned = cleaned.trim();
    (!cleaned.is_empty()).then(|| cleaned.to_string())
}

fn number(args: &Value, key: &str) -> Result<Option<f64>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value
            .as_f64()
            .filter(|n| n.is_finite())
            .map(Some)
            .ok_or_else(|| format!("windows: {key} must be a number")),
    }
}

fn flag(args: &Value, key: &str) -> Result<bool, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(value)) => Ok(*value),
        Some(_) => Err(format!("windows: {key} must be true or false")),
    }
}

fn string<'a>(args: &'a Value, key: &str) -> Result<Option<&'a str>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value)),
        Some(_) => Err(format!("windows: {key} must be a string")),
    }
}

fn parse_kind(args: &Value) -> Result<Option<Kind>, String> {
    match string(args, "kind")? {
        None => Ok(None),
        Some(text) => Kind::parse(text)
            .map(Some)
            .ok_or_else(|| format!("windows: unknown kind {text:?}")),
    }
}

/// Parses and validates the arguments of the `open` action.
pub fn parse_open(args: &Value) -> Result<OpenRequest, String> {
    let feature = string(args, "feature")?.ok_or("windows: feature is required")?;
    validate_feature(feature)?;
    let kind = match parse_kind(args)? {
        Some(kind) => kind,
        None if flag(args, "widget")? => Kind::Widget,
        None => Kind::Panel,
    };
    let (min_width, min_height) = kind.min_size();
    Ok(OpenRequest {
        feature: feature.to_string(),
        kind,
        new: flag(args, "new")?,
        title: string(args, "title")?.and_then(clean_title),
        width: number(args, "width")?.map(|n| n.clamp(min_width, MAX_SIZE)),
        height: number(args, "height")?.map(|n| n.clamp(min_height, MAX_SIZE)),
        x: number(args, "x")?,
        y: number(args, "y")?,
    })
}

fn parse_label_arg(args: &Value) -> Result<&str, String> {
    string(args, "label")?.ok_or_else(|| "windows: label is required".to_string())
}

/// Label of the `index`-th (1-based) window for a feature and kind.
pub fn label_for(kind: Kind, feature: &str, index: u32) -> String {
    if index <= 1 {
        format!("{}:{feature}", kind.as_str())
    } else {
        format!("{}:{feature}:{index}", kind.as_str())
    }
}

/// The inverse of [`label_for`]. `None` for windows this feature did not open.
pub fn parse_label(label: &str) -> Option<(Kind, String, u32)> {
    let mut parts = label.split(':');
    let kind = Kind::parse(parts.next()?)?;
    let feature = parts.next()?;
    validate_feature(feature).ok()?;
    let index = match parts.next() {
        None => 1,
        Some(text) => text.parse::<u32>().ok().filter(|n| *n >= 2)?,
    };
    parts
        .next()
        .is_none()
        .then(|| (kind, feature.to_string(), index))
}

/// The open window to reuse for a feature and kind: the one opened first.
pub fn existing_label<'a>(
    kind: Kind,
    feature: &str,
    labels: impl IntoIterator<Item = &'a str>,
) -> Option<String> {
    labels
        .into_iter()
        .filter_map(|label| {
            let (k, f, index) = parse_label(label)?;
            (k == kind && f == feature).then_some((index, label))
        })
        .min()
        .map(|(_, label)| label.to_string())
}

/// The first unused label for a feature and kind.
pub fn next_label<'a>(
    kind: Kind,
    feature: &str,
    labels: impl IntoIterator<Item = &'a str>,
) -> String {
    let taken: Vec<u32> = labels
        .into_iter()
        .filter_map(|label| {
            let (k, f, index) = parse_label(label)?;
            (k == kind && f == feature).then_some(index)
        })
        .collect();
    let index = (1..).find(|n| !taken.contains(n)).unwrap_or(1);
    label_for(kind, feature, index)
}

/// App-relative URL a window loads. `App` renders it as one panel.
pub fn view_path(feature: &str, kind: Kind) -> String {
    match kind {
        Kind::Panel => format!("index.html?view={feature}"),
        Kind::Widget => format!("index.html?view={feature}&widget=1"),
    }
}

/// Title used when the UI did not send one: `agents` becomes `Agents`.
pub fn default_title(feature: &str) -> String {
    let mut chars = feature.chars();
    match chars.next() {
        Some(first) => first.to_ascii_uppercase().to_string() + chars.as_str(),
        None => String::new(),
    }
}

/// Remembered placement of a widget, in logical pixels.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct Geometry {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// A monitor's area in logical pixels.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Screen {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// True if enough of a window at this position is on some screen to grab it.
/// Guards against restoring a widget onto a monitor that is no longer attached.
pub fn on_screen(geometry: &Geometry, screens: &[Screen]) -> bool {
    const MARGIN: f64 = 40.0;
    screens.iter().any(|screen| {
        geometry.x + geometry.width >= screen.x + MARGIN
            && geometry.x <= screen.x + screen.width - MARGIN
            && geometry.y >= screen.y
            && geometry.y <= screen.y + screen.height - MARGIN
    })
}

/// Contents of `windows.json`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Saved {
    /// Widget placement by feature id.
    #[serde(default)]
    pub widgets: BTreeMap<String, Geometry>,
}

/// Reads saved placements. A missing or unreadable file is an empty store.
pub fn load_saved(path: &Path) -> Saved {
    std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

pub fn store_saved(path: &Path, saved: &Saved) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let bytes = serde_json::to_vec_pretty(saved).map_err(std::io::Error::other)?;
    std::fs::write(path, bytes)
}

/// Where a new window goes: what the caller asked for, else what was
/// remembered (if still on a screen), else the default size and position.
pub fn placement(
    request: &OpenRequest,
    saved: Option<&Geometry>,
    screens: &[Screen],
) -> (f64, f64, Option<(f64, f64)>) {
    let (default_width, default_height) = request.kind.default_size();
    let (min_width, min_height) = request.kind.min_size();
    let width = request
        .width
        .or(saved.map(|g| g.width))
        .unwrap_or(default_width)
        .clamp(min_width, MAX_SIZE);
    let height = request
        .height
        .or(saved.map(|g| g.height))
        .unwrap_or(default_height)
        .clamp(min_height, MAX_SIZE);
    let position = match (request.x, request.y, saved) {
        (Some(x), Some(y), _) => Some((x, y)),
        (_, _, Some(geometry)) if on_screen(geometry, screens) => Some((geometry.x, geometry.y)),
        _ => None,
    };
    (width, height, position)
}

/// `invoke("windows_cmd", { action, args })`. Returns a JSON value or an error
/// message.
#[tauri::command]
pub async fn windows_cmd(
    app: tauri::AppHandle,
    action: String,
    args: Value,
) -> Result<Value, String> {
    match action.as_str() {
        "open" => {
            let request = parse_open(&args)?;
            to_json(native::open(&app, request)?)
        }
        "list" => to_json(native::list(&app)),
        "focus" => {
            native::focus(&app, parse_label_arg(&args)?)?;
            Ok(Value::Null)
        }
        "close" => {
            native::close(&app, parse_label_arg(&args)?)?;
            Ok(Value::Null)
        }
        "close_all" => {
            let closed = native::close_all(&app, parse_kind(&args)?)?;
            Ok(serde_json::json!({ "closed": closed }))
        }
        _ => Err(format!("windows: unknown action {action:?}")),
    }
}

fn to_json<T: Serialize>(value: T) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|error| format!("windows: {error}"))
}

#[cfg(desktop)]
mod native {
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

    use super::*;

    /// Serialises read-modify-write of `windows.json`.
    static SAVE_LOCK: Mutex<()> = Mutex::new(());

    fn fail(error: impl std::fmt::Display) -> String {
        format!("windows: {error}")
    }

    fn saved_path(app: &AppHandle) -> Option<PathBuf> {
        Some(app.path().app_data_dir().ok()?.join("windows.json"))
    }

    fn screens(app: &AppHandle) -> Vec<Screen> {
        app.available_monitors()
            .unwrap_or_default()
            .iter()
            .map(|monitor| {
                let scale = monitor.scale_factor().max(0.1);
                Screen {
                    x: f64::from(monitor.position().x) / scale,
                    y: f64::from(monitor.position().y) / scale,
                    width: f64::from(monitor.size().width) / scale,
                    height: f64::from(monitor.size().height) / scale,
                }
            })
            .collect()
    }

    fn info(label: &str, window: &WebviewWindow) -> Option<WindowInfo> {
        let (kind, feature) = if label == "main" {
            ("main".to_string(), None)
        } else {
            let (kind, feature, _) = parse_label(label)?;
            (kind.as_str().to_string(), Some(feature))
        };
        Some(WindowInfo {
            label: label.to_string(),
            feature,
            kind,
            title: window.title().unwrap_or_default(),
            focused: window.is_focused().unwrap_or(false),
        })
    }

    pub fn list(app: &AppHandle) -> Vec<WindowInfo> {
        let mut windows: Vec<WindowInfo> = app
            .webview_windows()
            .iter()
            .filter_map(|(label, window)| info(label, window))
            .collect();
        // Main window first, then by label so the order is stable.
        windows.sort_by(|a, b| (a.kind != "main", &a.label).cmp(&(b.kind != "main", &b.label)));
        windows
    }

    pub fn focus(app: &AppHandle, label: &str) -> Result<(), String> {
        let window = app
            .get_webview_window(label)
            .ok_or_else(|| format!("windows: no window {label:?}"))?;
        if window.is_minimized().unwrap_or(false) {
            window.unminimize().map_err(fail)?;
        }
        window.show().map_err(fail)?;
        window.set_focus().map_err(fail)
    }

    pub fn close(app: &AppHandle, label: &str) -> Result<(), String> {
        // Only windows this feature opened: never the main window.
        if parse_label(label).is_none() {
            return Err(format!("windows: {label:?} cannot be closed from here"));
        }
        let window = app
            .get_webview_window(label)
            .ok_or_else(|| format!("windows: no window {label:?}"))?;
        window.close().map_err(fail)
    }

    pub fn close_all(app: &AppHandle, only: Option<Kind>) -> Result<usize, String> {
        let mut closed = 0;
        for (label, window) in app.webview_windows() {
            let Some((kind, _, _)) = parse_label(&label) else {
                continue;
            };
            if only.is_none_or(|wanted| wanted == kind) {
                window.close().map_err(fail)?;
                closed += 1;
            }
        }
        Ok(closed)
    }

    pub fn open(app: &AppHandle, request: OpenRequest) -> Result<WindowInfo, String> {
        let open = app.webview_windows();
        let labels = || open.keys().map(String::as_str);

        if !request.new {
            if let Some(label) = existing_label(request.kind, &request.feature, labels()) {
                focus(app, &label)?;
                return open
                    .get(&label)
                    .and_then(|window| info(&label, window))
                    .ok_or_else(|| format!("windows: no window {label:?}"));
            }
        }

        let label = next_label(request.kind, &request.feature, labels());
        let saved = match request.kind {
            Kind::Widget => saved_path(app)
                .map(|path| load_saved(&path))
                .and_then(|saved| saved.widgets.get(&request.feature).copied()),
            Kind::Panel => None,
        };
        let (width, height, position) = placement(&request, saved.as_ref(), &screens(app));
        let (min_width, min_height) = request.kind.min_size();
        let name = request
            .title
            .clone()
            .unwrap_or_else(|| default_title(&request.feature));

        let url = WebviewUrl::App(view_path(&request.feature, request.kind).into());
        let mut builder = WebviewWindowBuilder::new(app, &label, url)
            .title(format!("{name} — Workspace"))
            .inner_size(width, height)
            .min_inner_size(min_width, min_height)
            .resizable(true)
            .focused(true);
        if let Some((x, y)) = position {
            builder = builder.position(x, y);
        }
        if request.kind == Kind::Widget {
            builder = builder
                .decorations(false)
                .shadow(true)
                .always_on_top(true)
                .visible_on_all_workspaces(true)
                .maximizable(false)
                .minimizable(false)
                // No effect on macOS, where extra windows never get a Dock icon.
                .skip_taskbar(true);
        }
        let window = builder.build().map_err(fail)?;

        watch(app, &label, request.kind, &request.feature);
        let _ = app.emit(CHANGED_EVENT, ());
        info(&label, &window).ok_or_else(|| format!("windows: no window {label:?}"))
    }

    /// Tells the UI when the window goes away and, for the first widget of a
    /// feature, remembers where the user left it.
    fn watch(app: &AppHandle, label: &str, kind: Kind, feature: &str) {
        let Some(window) = app.get_webview_window(label) else {
            return;
        };
        let remember = kind == Kind::Widget && label == label_for(kind, feature, 1);
        let app = app.clone();
        let label = label.to_string();
        let feature = feature.to_string();
        let generation = Arc::new(AtomicU64::new(0));

        window.on_window_event(move |event| match event {
            tauri::WindowEvent::Destroyed => {
                let _ = app.emit(CHANGED_EVENT, ());
            }
            tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) if remember => {
                // Moves arrive in bursts; save once the window has settled.
                let mine = generation.fetch_add(1, Ordering::SeqCst) + 1;
                let generation = generation.clone();
                let app = app.clone();
                let label = label.clone();
                let feature = feature.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(400)).await;
                    if generation.load(Ordering::SeqCst) == mine {
                        save_geometry(&app, &label, &feature);
                    }
                });
            }
            _ => {}
        });
    }

    fn save_geometry(app: &AppHandle, label: &str, feature: &str) {
        let Some(window) = app.get_webview_window(label) else {
            return;
        };
        let (Some(path), Ok(position), Ok(size), Ok(scale)) = (
            saved_path(app),
            window.outer_position(),
            window.inner_size(),
            window.scale_factor(),
        ) else {
            return;
        };
        if size.width == 0 || size.height == 0 || scale <= 0.0 {
            return;
        }
        let geometry = Geometry {
            x: f64::from(position.x) / scale,
            y: f64::from(position.y) / scale,
            width: f64::from(size.width) / scale,
            height: f64::from(size.height) / scale,
        };
        let _guard = SAVE_LOCK
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        let mut saved = load_saved(&path);
        saved.widgets.insert(feature.to_string(), geometry);
        if let Err(error) = store_saved(&path, &saved) {
            tracing::warn!(%error, "could not remember widget position");
        }
    }
}

/// Extra windows are a desktop concept; on mobile every action reports that.
#[cfg(not(desktop))]
mod native {
    use super::*;

    const UNSUPPORTED: &str = "windows: not available on this platform";

    pub fn open(_app: &tauri::AppHandle, _request: OpenRequest) -> Result<WindowInfo, String> {
        Err(UNSUPPORTED.to_string())
    }
    pub fn list(_app: &tauri::AppHandle) -> Vec<WindowInfo> {
        Vec::new()
    }
    pub fn focus(_app: &tauri::AppHandle, _label: &str) -> Result<(), String> {
        Err(UNSUPPORTED.to_string())
    }
    pub fn close(_app: &tauri::AppHandle, _label: &str) -> Result<(), String> {
        Err(UNSUPPORTED.to_string())
    }
    pub fn close_all(_app: &tauri::AppHandle, _only: Option<Kind>) -> Result<usize, String> {
        Err(UNSUPPORTED.to_string())
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    const SCREEN: Screen = Screen {
        x: 0.0,
        y: 0.0,
        width: 1440.0,
        height: 900.0,
    };

    #[test]
    fn labels_round_trip() {
        assert_eq!(label_for(Kind::Panel, "terminal", 1), "panel:terminal");
        assert_eq!(label_for(Kind::Panel, "terminal", 3), "panel:terminal:3");
        assert_eq!(label_for(Kind::Widget, "agents", 1), "widget:agents");
        for (kind, feature, index) in [
            (Kind::Panel, "terminal", 1),
            (Kind::Panel, "my-feature_2", 7),
            (Kind::Widget, "agents", 2),
        ] {
            let label = label_for(kind, feature, index);
            assert_eq!(
                parse_label(&label),
                Some((kind, feature.to_string(), index))
            );
        }
    }

    #[test]
    fn labels_are_valid_tauri_labels() {
        let label = label_for(Kind::Widget, "my-feature_2", 12);
        assert!(label
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '-' | '/' | ':' | '_')));
    }

    #[test]
    fn foreign_labels_are_not_ours() {
        for label in [
            "main",
            "panel",
            "panel:",
            "browser:tab",
            "panel:terminal:1",
            "panel:terminal:0",
            "panel:terminal:x",
            "panel:terminal:2:3",
            "panel:Terminal",
            "widget:a b",
        ] {
            assert_eq!(parse_label(label), None, "{label}");
        }
    }

    #[test]
    fn next_label_fills_the_first_gap() {
        let none: [&str; 0] = [];
        assert_eq!(next_label(Kind::Panel, "terminal", none), "panel:terminal");
        let open = [
            "main",
            "panel:terminal",
            "panel:terminal:3",
            "widget:terminal",
        ];
        assert_eq!(
            next_label(Kind::Panel, "terminal", open),
            "panel:terminal:2"
        );
        assert_eq!(
            next_label(Kind::Widget, "terminal", open),
            "widget:terminal:2"
        );
        assert_eq!(next_label(Kind::Panel, "editor", open), "panel:editor");
    }

    #[test]
    fn existing_label_matches_feature_and_kind_only() {
        let open = [
            "main",
            "panel:terminal:3",
            "panel:terminal:2",
            "widget:agents",
        ];
        assert_eq!(
            existing_label(Kind::Panel, "terminal", open),
            Some("panel:terminal:2".to_string())
        );
        assert_eq!(existing_label(Kind::Widget, "terminal", open), None);
        assert_eq!(existing_label(Kind::Panel, "agents", open), None);
        assert_eq!(
            existing_label(Kind::Widget, "agents", open),
            Some("widget:agents".to_string())
        );
    }

    #[test]
    fn view_paths_match_what_the_ui_renders() {
        assert_eq!(
            view_path("terminal", Kind::Panel),
            "index.html?view=terminal"
        );
        assert_eq!(
            view_path("agents", Kind::Widget),
            "index.html?view=agents&widget=1"
        );
        // The path must survive being joined onto the app's base URL.
        let base = url::Url::parse("tauri://localhost/").unwrap();
        let joined = base.join(&view_path("agents", Kind::Widget)).unwrap();
        assert_eq!(joined.path(), "/index.html");
        assert_eq!(joined.query(), Some("view=agents&widget=1"));
    }

    #[test]
    fn open_defaults_to_a_panel() {
        let request = parse_open(&json!({ "feature": "terminal" })).unwrap();
        assert_eq!(
            request,
            OpenRequest {
                feature: "terminal".into(),
                kind: Kind::Panel,
                new: false,
                title: None,
                width: None,
                height: None,
                x: None,
                y: None,
            }
        );
    }

    #[test]
    fn open_accepts_widget_flag_or_kind() {
        let by_flag = parse_open(&json!({ "feature": "agents", "widget": true })).unwrap();
        assert_eq!(by_flag.kind, Kind::Widget);
        let by_kind = parse_open(&json!({ "feature": "agents", "kind": "widget" })).unwrap();
        assert_eq!(by_kind.kind, Kind::Widget);
        // An explicit kind wins over the flag.
        let both =
            parse_open(&json!({ "feature": "agents", "kind": "panel", "widget": true })).unwrap();
        assert_eq!(both.kind, Kind::Panel);
    }

    #[test]
    fn open_cleans_title_and_clamps_size() {
        let request = parse_open(&json!({
            "feature": "agents",
            "widget": true,
            "new": true,
            "title": "  Agents\n\u{7}  ",
            "width": 5,
            "height": 99999,
            "x": -200.5,
            "y": 40,
        }))
        .unwrap();
        assert!(request.new);
        assert_eq!(request.title.as_deref(), Some("Agents"));
        assert_eq!(request.width, Some(180.0));
        assert_eq!(request.height, Some(MAX_SIZE));
        assert_eq!((request.x, request.y), (Some(-200.5), Some(40.0)));

        let long = parse_open(&json!({ "feature": "agents", "title": "x".repeat(500) })).unwrap();
        assert_eq!(long.title.unwrap().len(), MAX_TITLE_LEN);
        let blank = parse_open(&json!({ "feature": "agents", "title": "   " })).unwrap();
        assert_eq!(blank.title, None);
    }

    #[test]
    fn open_rejects_bad_input() {
        for args in [
            json!({}),
            json!(null),
            json!({ "feature": "" }),
            json!({ "feature": 7 }),
            json!({ "feature": "Terminal" }),
            json!({ "feature": "a&widget=1" }),
            json!({ "feature": "../etc" }),
            json!({ "feature": "a:b" }),
            json!({ "feature": "x".repeat(65) }),
            json!({ "feature": "terminal", "kind": "popup" }),
            json!({ "feature": "terminal", "widget": "yes" }),
            json!({ "feature": "terminal", "new": 1 }),
            json!({ "feature": "terminal", "width": "wide" }),
            json!({ "feature": "terminal", "title": 3 }),
        ] {
            assert!(parse_open(&args).is_err(), "{args}");
        }
    }

    #[test]
    fn label_argument_is_required() {
        assert_eq!(parse_label_arg(&json!({ "label": "main" })), Ok("main"));
        assert!(parse_label_arg(&json!({})).is_err());
        assert!(parse_label_arg(&json!({ "label": 1 })).is_err());
    }

    #[test]
    fn default_titles_are_capitalised() {
        assert_eq!(default_title("agents"), "Agents");
        assert_eq!(default_title(""), "");
    }

    #[test]
    fn on_screen_needs_a_grabbable_part_visible() {
        let at = |x, y| Geometry {
            x,
            y,
            width: 320.0,
            height: 220.0,
        };
        assert!(on_screen(&at(100.0, 100.0), &[SCREEN]));
        // Hanging off the left edge but still reachable.
        assert!(on_screen(&at(-200.0, 100.0), &[SCREEN]));
        assert!(!on_screen(&at(-400.0, 100.0), &[SCREEN]));
        assert!(!on_screen(&at(100.0, -50.0), &[SCREEN]));
        assert!(!on_screen(&at(2000.0, 100.0), &[SCREEN]));
        assert!(!on_screen(&at(100.0, 890.0), &[SCREEN]));
        assert!(!on_screen(&at(100.0, 100.0), &[]));
        // A second monitor to the right makes that position valid again.
        let second = Screen {
            x: 1440.0,
            ..SCREEN
        };
        assert!(on_screen(&at(2000.0, 100.0), &[SCREEN, second]));
    }

    #[test]
    fn placement_prefers_request_then_saved_then_default() {
        let widget = parse_open(&json!({ "feature": "agents", "widget": true })).unwrap();
        let saved = Geometry {
            x: 50.0,
            y: 60.0,
            width: 400.0,
            height: 300.0,
        };

        assert_eq!(placement(&widget, None, &[SCREEN]), (320.0, 220.0, None));
        assert_eq!(
            placement(&widget, Some(&saved), &[SCREEN]),
            (400.0, 300.0, Some((50.0, 60.0)))
        );
        // Saved onto a monitor that is gone: keep the size, drop the position.
        let lost = Geometry { x: 5000.0, ..saved };
        assert_eq!(
            placement(&widget, Some(&lost), &[SCREEN]),
            (400.0, 300.0, None)
        );
        let explicit = parse_open(&json!({
            "feature": "agents", "widget": true, "width": 250, "x": 1, "y": 2,
        }))
        .unwrap();
        assert_eq!(
            placement(&explicit, Some(&saved), &[SCREEN]),
            (250.0, 300.0, Some((1.0, 2.0)))
        );
        // A corrupt saved size cannot produce an unusably small window.
        let tiny = Geometry {
            width: 1.0,
            height: 1.0,
            ..saved
        };
        let (width, height, _) = placement(&widget, Some(&tiny), &[SCREEN]);
        assert_eq!((width, height), Kind::Widget.min_size());

        let panel = parse_open(&json!({ "feature": "terminal" })).unwrap();
        assert_eq!(placement(&panel, None, &[SCREEN]), (960.0, 640.0, None));
    }

    #[test]
    fn saved_geometry_round_trips_and_tolerates_bad_files() {
        let dir = std::env::temp_dir().join(format!("workspace-windows-{}", uuid::Uuid::new_v4()));
        let path = dir.join("nested").join("windows.json");

        assert_eq!(load_saved(&path), Saved::default());

        let mut saved = Saved::default();
        saved.widgets.insert(
            "agents".into(),
            Geometry {
                x: 10.0,
                y: 20.5,
                width: 320.0,
                height: 220.0,
            },
        );
        store_saved(&path, &saved).unwrap();
        assert_eq!(load_saved(&path), saved);

        std::fs::write(&path, b"{ not json").unwrap();
        assert_eq!(load_saved(&path), Saved::default());
        std::fs::write(&path, b"{}").unwrap();
        assert_eq!(load_saved(&path), Saved::default());

        std::fs::remove_dir_all(&dir).unwrap();
    }
}
