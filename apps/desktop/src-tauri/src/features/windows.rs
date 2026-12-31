//! Extra windows: more full workspace windows, pop-out panel windows and
//! always-on-top widget windows. Also the macOS application menu, because its
//! keyboard shortcuts decide which window keys the UI gets to see.
//!
//! A panel or widget window loads `index.html?view=<feature>[&widget=1]`, which
//! the UI renders as that single panel. A full workspace window loads the whole
//! shell, like the window the app starts with. A window's label encodes what it
//! shows (`main`, `main:2`, `panel:terminal`, `panel:terminal:2`,
//! `widget:agents`), so the list of open windows needs no state of its own.
//!
//! Actions (`invoke("windows_cmd", { action, args })`):
//!
//! | action | args | returns |
//! |---|---|---|
//! | `open` | `{ feature, kind?, widget?, new?, title?, width?, height?, x?, y? }` | `WindowInfo` |
//! | `open_main` | none | `WindowInfo` |
//! | `list` | none | `WindowInfo[]` |
//! | `focus` | `{ label }` | `null` |
//! | `close` | `{ label }` | `null` |
//! | `close_all` | `{ kind? }` | `{ closed }` |
//!
//! Widget position and size are remembered per feature in
//! `<app data dir>/windows.json`.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::utils::config::WindowConfig;
use tauri::utils::TitleBarStyle;

/// Emitted to every window when a window opened here opens or closes.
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
    /// Feature id shown in the window; `None` for a full workspace window.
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

/// Label of the window the app starts with, from `tauri.conf.json`.
pub const MAIN_LABEL: &str = "main";

/// What a window shows, going by its label: the `kind` and `feature` of its
/// [`WindowInfo`]. `None` for windows this feature did not open.
pub fn identify(label: &str) -> Option<(&'static str, Option<String>)> {
    if parse_main_label(label).is_some() {
        return Some((MAIN_LABEL, None));
    }
    let (kind, feature, _) = parse_label(label)?;
    Some((kind.as_str(), Some(feature)))
}

/// Full workspace windows first, then by label so the order is stable.
pub fn sort_windows(windows: &mut [WindowInfo]) {
    windows.sort_by(|a, b| (a.kind != MAIN_LABEL, &a.label).cmp(&(b.kind != MAIN_LABEL, &b.label)));
}

/// Whether `close_all` closes a window: panels and widgets, or `only` one of
/// the two, but never a full workspace window.
pub fn closed_by_close_all(label: &str, only: Option<Kind>) -> bool {
    parse_label(label).is_some_and(|(kind, _, _)| only.is_none_or(|wanted| wanted == kind))
}

/// How far a new full workspace window sits from the one it was opened from,
/// in logical pixels: enough to leave the title bar behind it reachable.
const CASCADE: f64 = 28.0;

/// Label of the `index`-th (1-based) full workspace window: `main`, `main:2`.
pub fn main_label(index: u32) -> String {
    if index <= 1 {
        MAIN_LABEL.to_string()
    } else {
        format!("{MAIN_LABEL}:{index}")
    }
}

/// The inverse of [`main_label`]. `None` for every other window.
pub fn parse_main_label(label: &str) -> Option<u32> {
    if label == MAIN_LABEL {
        return Some(1);
    }
    let index = label.strip_prefix(MAIN_LABEL)?.strip_prefix(':')?;
    // Only the spelling `main_label` produces: no `main:1`, `main:02`, `main:+2`.
    let canonical = !index.starts_with('0') && index.chars().all(|c| c.is_ascii_digit());
    index.parse::<u32>().ok().filter(|n| canonical && *n >= 2)
}

/// The first unused full workspace window label.
pub fn next_main_label<'a>(labels: impl IntoIterator<Item = &'a str>) -> String {
    let taken: Vec<u32> = labels.into_iter().filter_map(parse_main_label).collect();
    let index = (1..).find(|n| !taken.contains(n)).unwrap_or(1);
    main_label(index)
}

/// The window configuration every full workspace window starts from: the
/// `main` entry of `tauri.conf.json`, so a second window always looks like the
/// first. The fallback repeats that entry in case it is ever renamed.
pub fn base_main_config(configured: &[WindowConfig]) -> WindowConfig {
    configured
        .iter()
        .find(|window| window.label == MAIN_LABEL)
        .cloned()
        .unwrap_or_else(|| WindowConfig {
            title: "Workspace".into(),
            width: 1280.0,
            height: 820.0,
            min_width: Some(720.0),
            min_height: Some(480.0),
            title_bar_style: TitleBarStyle::Overlay,
            hidden_title: true,
            drag_drop_enabled: false,
            ..WindowConfig::default()
        })
}

/// Configuration of another full workspace window: `base` under a new label,
/// at `position` if there is one (else wherever the system puts it).
pub fn main_window_config(
    base: WindowConfig,
    label: &str,
    position: Option<(f64, f64)>,
) -> WindowConfig {
    let mut config = base;
    config.label = label.to_string();
    // The config's own position would put every window exactly on the first.
    config.x = position.map(|(x, _)| x);
    config.y = position.map(|(_, y)| y);
    if position.is_some() {
        config.center = false;
    }
    config.focus = true;
    config
}

/// Where a new window of `size` goes when opened from a window at `origin`:
/// a little down and to the right, unless that would leave the screen.
pub fn cascade(
    origin: Option<(f64, f64)>,
    size: (f64, f64),
    screens: &[Screen],
) -> Option<(f64, f64)> {
    let (x, y) = origin?;
    let geometry = Geometry {
        x: x + CASCADE,
        y: y + CASCADE,
        width: size.0,
        height: size.1,
    };
    on_screen(&geometry, screens).then_some((geometry.x, geometry.y))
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

/// A window's placement in logical pixels, from the physical pixels the system
/// reports. `None` if it has no area to remember or the scale makes no sense.
pub fn logical_geometry(position: (i32, i32), size: (u32, u32), scale: f64) -> Option<Geometry> {
    if size.0 == 0 || size.1 == 0 || scale <= 0.0 {
        return None;
    }
    Some(Geometry {
        x: f64::from(position.0) / scale,
        y: f64::from(position.1) / scale,
        width: f64::from(size.0) / scale,
        height: f64::from(size.1) / scale,
    })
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

/// Serialises read-modify-write of `windows.json`.
static SAVE_LOCK: Mutex<()> = Mutex::new(());

/// Records where one feature's widget is, keeping what is saved for others.
pub fn remember_widget(path: &Path, feature: &str, geometry: Geometry) -> std::io::Result<()> {
    let _guard = SAVE_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let mut saved = load_saved(path);
    saved.widgets.insert(feature.to_string(), geometry);
    store_saved(path, &saved)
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
        "open_main" => to_json(native::open_main(&app)?),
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
    use std::sync::Arc;
    use std::time::Duration;

    use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

    use super::*;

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

    /// Gives the keyboard to a window's page. A new window's keys otherwise go
    /// to the window itself until the user clicks in the page, so shortcuts
    /// (and typing) would do nothing in a window that was only just opened.
    pub fn focus_page(window: &WebviewWindow) {
        let page: &tauri::Webview = window.as_ref();
        if let Err(error) = page.set_focus() {
            tracing::warn!(%error, "could not give a new window's page the keyboard");
        }
    }

    fn info(label: &str, window: &WebviewWindow) -> Option<WindowInfo> {
        let (kind, feature) = identify(label)?;
        Some(WindowInfo {
            label: label.to_string(),
            feature,
            kind: kind.to_string(),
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
        sort_windows(&mut windows);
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
        // Only panels and widgets: never a full workspace window, which may
        // be the one holding unsaved work.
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
            if closed_by_close_all(&label, only) {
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
            .focused(true)
            // Tauri's own handler takes every file dropped on the window and
            // the page never hears of it. The page handles drops itself.
            .disable_drag_drop_handler();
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
        focus_page(&window);

        watch(app, &label, request.kind, &request.feature);
        let _ = app.emit(CHANGED_EVENT, ());
        info(&label, &window).ok_or_else(|| format!("windows: no window {label:?}"))
    }

    /// Opens another full workspace window: the whole shell, configured like
    /// the window the app starts with. Its webview has its own state, so it
    /// starts on the welcome screen; the embedded daemon is shared.
    pub fn open_main(app: &AppHandle) -> Result<WindowInfo, String> {
        let open = app.webview_windows();
        let label = next_main_label(open.keys().map(String::as_str));
        let base = base_main_config(&app.config().app.windows);
        // Cascade from the window the user is looking at.
        let origin = open
            .values()
            .find(|window| window.is_focused().unwrap_or(false))
            .and_then(|window| {
                let position = window.outer_position().ok()?;
                let scale = window.scale_factor().ok().filter(|scale| *scale > 0.0)?;
                Some((f64::from(position.x) / scale, f64::from(position.y) / scale))
            });
        let position = cascade(origin, (base.width, base.height), &screens(app));
        let config = main_window_config(base, &label, position);

        let window = WebviewWindowBuilder::from_config(app, &config)
            .map_err(fail)?
            .build()
            .map_err(fail)?;
        focus_page(&window);
        let handle = app.clone();
        window.on_window_event(move |event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                let _ = handle.emit(CHANGED_EVENT, ());
            }
        });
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
        let Some(geometry) =
            logical_geometry((position.x, position.y), (size.width, size.height), scale)
        else {
            return;
        };
        if let Err(error) = remember_widget(&path, feature, geometry) {
            tracing::warn!(%error, "could not remember widget position");
        }
    }
}

/// Gives the keyboard to the page of the window the app starts with, which
/// Tauri creates before any of this code runs. Call it from `setup`.
#[cfg(desktop)]
pub fn focus_first_page(app: &tauri::AppHandle) {
    use tauri::Manager;
    if let Some(window) = app.get_webview_window(MAIN_LABEL) {
        native::focus_page(&window);
    }
}

/// Installs the application menu. Only macOS has one: elsewhere a menu would
/// be a menu bar inside every window, so the builder is returned unchanged.
pub fn with_app_menu(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    #[cfg(target_os = "macos")]
    let builder = builder.menu(menu::build).on_menu_event(menu::on_event);
    builder
}

/// Shortcut of the menu's Close Window. Not Command-W: that key belongs to the
/// UI, which closes the active tab with it (see [`menu`]).
pub const CLOSE_WINDOW_SHORTCUT: &str = "CmdOrCtrl+Shift+W";
/// Shortcut of the menu's New Window, the same as the UI's `windows.new`.
pub const NEW_WINDOW_SHORTCUT: &str = "CmdOrCtrl+Shift+N";

/// The macOS menu bar. It is Tauri's default menu with two changes, both
/// because of who gets a Command key first.
///
/// Every page in this app is a child webview (Tauri's `unstable` feature), and
/// a child webview declines key equivalents. So the menu is asked before the
/// page: a key that has a menu item never reaches the UI's shortcut handler,
/// and a key that has none arrives there as an ordinary key press.
///
/// - Close Window is Shift-Command-W, not Command-W. The default menu claims
///   Command-W, which would close the whole workspace window and keep the key
///   from the UI, where it closes the active tab.
/// - File has New Window (Shift-Command-N). On macOS this item is what answers
///   the key, in every window and wherever the focus is; the UI's `windows.new`
///   command answers it on other platforms and in a browser.
///
/// The Edit items own Command-Z/X/C/V/A, as before.
#[cfg(target_os = "macos")]
mod menu {
    use tauri::menu::{
        AboutMetadata, Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu, HELP_SUBMENU_ID,
        WINDOW_SUBMENU_ID,
    };
    use tauri::{AppHandle, Manager};

    use super::*;

    const NEW_WINDOW_ID: &str = "windows:new";
    const CLOSE_WINDOW_ID: &str = "windows:close";

    pub fn build(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
        let package = app.package_info();
        let config = app.config();
        let about = AboutMetadata {
            name: Some(package.name.clone()),
            version: Some(package.version.to_string()),
            copyright: config.bundle.copyright.clone(),
            authors: config.bundle.publisher.clone().map(|p| vec![p]),
            ..Default::default()
        };

        Menu::with_items(
            app,
            &[
                &Submenu::with_items(
                    app,
                    package.name.clone(),
                    true,
                    &[
                        &PredefinedMenuItem::about(app, None, Some(about))?,
                        &PredefinedMenuItem::separator(app)?,
                        &PredefinedMenuItem::services(app, None)?,
                        &PredefinedMenuItem::separator(app)?,
                        &PredefinedMenuItem::hide(app, None)?,
                        &PredefinedMenuItem::hide_others(app, None)?,
                        &PredefinedMenuItem::separator(app)?,
                        &PredefinedMenuItem::quit(app, None)?,
                    ],
                )?,
                &Submenu::with_items(
                    app,
                    "File",
                    true,
                    &[
                        &MenuItem::with_id(
                            app,
                            NEW_WINDOW_ID,
                            "New Window",
                            true,
                            Some(NEW_WINDOW_SHORTCUT),
                        )?,
                        &PredefinedMenuItem::separator(app)?,
                        &MenuItem::with_id(
                            app,
                            CLOSE_WINDOW_ID,
                            "Close Window",
                            true,
                            Some(CLOSE_WINDOW_SHORTCUT),
                        )?,
                    ],
                )?,
                // Copy, paste and undo in every text field depend on these.
                // They also mean the UI never sees Command-Z/X/C/V/A.
                &Submenu::with_items(
                    app,
                    "Edit",
                    true,
                    &[
                        &PredefinedMenuItem::undo(app, None)?,
                        &PredefinedMenuItem::redo(app, None)?,
                        &PredefinedMenuItem::separator(app)?,
                        &PredefinedMenuItem::cut(app, None)?,
                        &PredefinedMenuItem::copy(app, None)?,
                        &PredefinedMenuItem::paste(app, None)?,
                        &PredefinedMenuItem::select_all(app, None)?,
                    ],
                )?,
                &Submenu::with_items(
                    app,
                    "View",
                    true,
                    &[&PredefinedMenuItem::fullscreen(app, None)?],
                )?,
                // These ids tell macOS which menus are Window and Help.
                &Submenu::with_id_and_items(
                    app,
                    WINDOW_SUBMENU_ID,
                    "Window",
                    true,
                    &[
                        &PredefinedMenuItem::minimize(app, None)?,
                        &PredefinedMenuItem::maximize(app, None)?,
                    ],
                )?,
                &Submenu::with_id_and_items(app, HELP_SUBMENU_ID, "Help", true, &[])?,
            ],
        )
    }

    pub fn on_event(app: &AppHandle, event: MenuEvent) {
        if event.id() == NEW_WINDOW_ID {
            // Off the main thread, which the menu event arrives on and which
            // creating a window has to wait for.
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(error) = native::open_main(&app) {
                    tracing::warn!(%error, "could not open a new window");
                }
            });
        } else if event.id() == CLOSE_WINDOW_ID {
            if let Some(window) = app.get_focused_window() {
                if let Err(error) = window.close() {
                    tracing::warn!(%error, "could not close the window");
                }
            }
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
    pub fn open_main(_app: &tauri::AppHandle) -> Result<WindowInfo, String> {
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
    fn main_labels_round_trip() {
        assert_eq!(main_label(1), "main");
        assert_eq!(main_label(0), "main");
        assert_eq!(main_label(2), "main:2");
        for index in [1, 2, 3, 40] {
            assert_eq!(parse_main_label(&main_label(index)), Some(index));
        }
        for label in [
            "",
            "main:",
            "main:1",
            "main:0",
            "main:02",
            "main:+2",
            "main:x",
            "main:2:3",
            "main2",
            "mainly",
            "Main",
            "panel:main",
            "widget:agents",
        ] {
            assert_eq!(parse_main_label(label), None, "{label}");
        }
    }

    #[test]
    fn workspace_windows_are_never_panels_or_widgets() {
        // `close` and `close_all` act only on labels `parse_label` accepts, so
        // this is what keeps them away from full workspace windows.
        for label in ["main", "main:2", "main:17"] {
            assert_eq!(parse_label(label), None, "{label}");
            assert!(parse_main_label(label).is_some(), "{label}");
        }
        // A feature cannot be named so that its window passes for one.
        assert_eq!(parse_main_label(&label_for(Kind::Panel, "main", 1)), None);
        assert_eq!(parse_main_label(&label_for(Kind::Widget, "main", 2)), None);
    }

    #[test]
    fn next_main_label_fills_the_first_gap() {
        let none: [&str; 0] = [];
        assert_eq!(next_main_label(none), "main");
        assert_eq!(next_main_label(["main", "panel:terminal"]), "main:2");
        assert_eq!(next_main_label(["main", "main:2", "main:4"]), "main:3");
        // The first window was closed: its label is free again.
        assert_eq!(next_main_label(["main:2", "widget:agents"]), "main");
    }

    #[test]
    fn main_labels_are_valid_tauri_labels() {
        assert!(main_label(12)
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '-' | '/' | ':' | '_')));
    }

    #[test]
    fn a_new_workspace_window_copies_the_configured_main_window() {
        // The real file, so the two cannot drift apart.
        let conf: Value = serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
        let configured: Vec<WindowConfig> =
            serde_json::from_value(conf["app"]["windows"].clone()).unwrap();
        let base = base_main_config(&configured);
        assert_eq!(base.label, "main");

        let config = main_window_config(base.clone(), "main:2", Some((128.0, 96.0)));
        assert_eq!(config.label, "main:2");
        assert_eq!((config.x, config.y), (Some(128.0), Some(96.0)));
        assert!(!config.center);
        assert!(config.focus);
        // Everything that makes it look like the first window is untouched:
        // the traffic lights overlay the app's own top bar.
        assert_eq!(config.title_bar_style, TitleBarStyle::Overlay);
        assert!(config.hidden_title);
        assert_eq!(config.title, base.title);
        assert_eq!((config.width, config.height), (base.width, base.height));
        assert_eq!(
            (config.min_width, config.min_height),
            (base.min_width, base.min_height)
        );
        // The whole shell: no `?view=`.
        assert_eq!(config.url, base.url);
        assert_eq!(config.url.to_string(), "index.html");

        let unplaced = main_window_config(base.clone(), "main:3", None);
        assert_eq!((unplaced.x, unplaced.y), (None, None));
        assert_eq!(unplaced.center, base.center);

        // If the config ever loses its `main` entry, the fallback matches it.
        let fallback = base_main_config(&[]);
        assert_eq!(fallback.title, base.title);
        assert_eq!((fallback.width, fallback.height), (base.width, base.height));
        assert_eq!(
            (fallback.min_width, fallback.min_height),
            (base.min_width, base.min_height)
        );
        assert_eq!(fallback.title_bar_style, base.title_bar_style);
        assert_eq!(fallback.hidden_title, base.hidden_title);
        assert_eq!(fallback.url, base.url);
    }

    #[test]
    fn cascade_steps_down_and_right_but_stays_on_screen() {
        let size = (1280.0, 820.0);
        assert_eq!(
            cascade(Some((40.0, 30.0)), size, &[SCREEN]),
            Some((68.0, 58.0))
        );
        // Nothing to cascade from: the system places the window.
        assert_eq!(cascade(None, size, &[SCREEN]), None);
        // The title bar would end up below the screen.
        assert_eq!(cascade(Some((40.0, 880.0)), size, &[SCREEN]), None);
        assert_eq!(cascade(Some((1500.0, 30.0)), size, &[SCREEN]), None);
        assert_eq!(cascade(Some((40.0, 30.0)), size, &[]), None);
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

    #[test]
    fn a_label_says_what_its_window_shows() {
        assert_eq!(identify("main"), Some(("main", None)));
        assert_eq!(identify("main:3"), Some(("main", None)));
        assert_eq!(
            identify("panel:terminal:2"),
            Some(("panel", Some("terminal".into())))
        );
        assert_eq!(
            identify("widget:agents"),
            Some(("widget", Some("agents".into())))
        );
        // A feature called `main` is still a panel, not a workspace window.
        assert_eq!(identify("panel:main"), Some(("panel", Some("main".into()))));
        for label in ["", "browser-tab", "main:1", "popup:agents"] {
            assert_eq!(identify(label), None, "{label}");
        }
    }

    #[test]
    fn workspace_windows_are_listed_first_then_by_label() {
        let mut windows: Vec<WindowInfo> = [
            "widget:agents",
            "panel:terminal",
            "main:2",
            "panel:editor",
            "main",
        ]
        .into_iter()
        .map(|label| {
            let (kind, feature) = identify(label).unwrap();
            WindowInfo {
                label: label.into(),
                feature,
                kind: kind.into(),
                title: String::new(),
                focused: false,
            }
        })
        .collect();
        sort_windows(&mut windows);
        let order: Vec<&str> = windows.iter().map(|w| w.label.as_str()).collect();
        assert_eq!(
            order,
            [
                "main",
                "main:2",
                "panel:editor",
                "panel:terminal",
                "widget:agents"
            ]
        );
    }

    #[test]
    fn close_all_spares_workspace_windows_and_the_other_kind() {
        let open = ["main", "main:2", "panel:main", "panel:editor:2", "widget:a"];
        let closed = |only| -> Vec<&str> {
            open.into_iter()
                .filter(|label| closed_by_close_all(label, only))
                .collect()
        };
        assert_eq!(closed(None), ["panel:main", "panel:editor:2", "widget:a"]);
        assert_eq!(closed(Some(Kind::Panel)), ["panel:main", "panel:editor:2"]);
        assert_eq!(closed(Some(Kind::Widget)), ["widget:a"]);
    }

    #[test]
    fn close_all_takes_an_optional_kind() {
        assert_eq!(parse_kind(&Value::Null), Ok(None));
        assert_eq!(parse_kind(&json!({ "kind": null })), Ok(None));
        assert_eq!(
            parse_kind(&json!({ "kind": "widget" })),
            Ok(Some(Kind::Widget))
        );
        // A typo must not fall back to closing everything.
        for args in [json!({ "kind": "widgets" }), json!({ "kind": 1 })] {
            assert!(parse_kind(&args).is_err(), "{args}");
        }
    }

    #[test]
    fn placement_is_remembered_in_logical_pixels() {
        assert_eq!(
            logical_geometry((-200, 81), (640, 440), 2.0),
            Some(Geometry {
                x: -100.0,
                y: 40.5,
                width: 320.0,
                height: 220.0,
            })
        );
        // A window with no area, or a nonsense scale, is not worth remembering.
        assert_eq!(logical_geometry((0, 0), (0, 440), 2.0), None);
        assert_eq!(logical_geometry((0, 0), (640, 0), 2.0), None);
        assert_eq!(logical_geometry((0, 0), (640, 440), 0.0), None);
        assert_eq!(logical_geometry((0, 0), (640, 440), -1.0), None);
    }

    #[test]
    fn a_position_needs_both_coordinates() {
        let saved = Geometry {
            x: 50.0,
            y: 60.0,
            width: 400.0,
            height: 300.0,
        };
        for args in [
            json!({ "feature": "agents", "widget": true, "x": 5 }),
            json!({ "feature": "agents", "widget": true, "y": 5, "x": null }),
        ] {
            let request = parse_open(&args).unwrap();
            let (_, _, position) = placement(&request, Some(&saved), &[SCREEN]);
            assert_eq!(position, Some((50.0, 60.0)), "{args}");
            assert_eq!(placement(&request, None, &[SCREEN]).2, None, "{args}");
        }
    }

    #[test]
    fn remembering_widgets_at_once_loses_none() {
        let dir = std::env::temp_dir().join(format!("workspace-widgets-{}", uuid::Uuid::new_v4()));
        let path = dir.join("windows.json");
        let at = |x: u32| Geometry {
            x: f64::from(x),
            y: 0.0,
            width: 320.0,
            height: 220.0,
        };

        std::thread::scope(|scope| {
            for n in 0..8 {
                let path = &path;
                scope.spawn(move || remember_widget(path, &format!("w{n}"), at(n)).unwrap());
            }
        });
        let saved = load_saved(&path);
        assert_eq!(saved.widgets.len(), 8);
        assert_eq!(saved.widgets["w5"], at(5));

        // Moving one again replaces its entry only.
        remember_widget(&path, "w5", at(99)).unwrap();
        let saved = load_saved(&path);
        assert_eq!(saved.widgets.len(), 8);
        assert_eq!(saved.widgets["w5"], at(99));
        assert_eq!(saved.widgets["w4"], at(4));

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_placement_that_cannot_be_saved_is_an_error() {
        let dir = std::env::temp_dir().join(format!("workspace-widgets-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("not-a-directory");
        std::fs::write(&file, b"").unwrap();

        assert!(store_saved(&file.join("windows.json"), &Saved::default()).is_err());

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_menu_leaves_command_w_to_the_ui() {
        // The menu is asked before the page, so a key it claims never reaches
        // the UI, which closes the active tab with Command-W.
        assert_ne!(CLOSE_WINDOW_SHORTCUT, "CmdOrCtrl+W");
        // New Window answers the same keys as the UI's `windows.new`.
        let ui = include_str!("../../../../../packages/ui/src/features/windows/Background.tsx");
        let shortcut = NEW_WINDOW_SHORTCUT.replace("CmdOrCtrl", "Mod");
        let command = ui.split_once("id: \"windows.new\"").unwrap().1;
        let command = command.split_once("run:").unwrap().0;
        assert!(
            command.contains(&format!("shortcut: \"{shortcut}\"")),
            "{command}"
        );
    }
}
