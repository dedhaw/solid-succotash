//! Keeps the Browser tabs signed in: across restarts, and between the copies of
//! the app on one computer (ADR-026).
//!
//! WebKit saves a cookie only if it has an expiry date, and keeps the cookies
//! of each copy of the app apart. So the cookies are also kept in a file of
//! ours, which every copy keeps in step with its webviews.
//!
//! This talks to WebKit itself: the cookie type Tauri uses drops the dot that
//! makes a cookie of `.example.com` count for every host under it.
//!
//! Cookies are secrets: nothing here logs one, and no command returns one.

use std::collections::BTreeMap;
use std::fs::{File, OpenOptions};
use std::io::{ErrorKind, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::ptr::NonNull;
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::MainThreadMarker;
use objc2_foundation::{ns_string, NSArray, NSDate, NSHTTPCookie, NSMutableDictionary, NSString};
use objc2_web_kit::{WKHTTPCookieStore, WKWebsiteDataStore};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use super::LABEL_PREFIX;

/// The builds that share their logins. Any other (a test build under a name of
/// its own) keeps its cookies to itself.
const SHARING: [&str; 2] = ["app.workspace.desktop", "app.workspace.desktop.updatetest"];
/// The shared folder, beside the apps' data folders: each of those belongs to
/// one running app (ADR-019), and this does not.
const SHARED_DIR: &str = "app.workspace.browser";
const FILE: &str = "cookies.json";
/// What this app and the file last agreed on, in the app's own data folder.
const SYNCED_FILE: &str = "browser-cookies-synced.json";

const SYNC_EVERY: Duration = Duration::from_secs(15);
/// After a page has loaded: long enough for its scripts to set their cookies.
const SETTLE: Duration = Duration::from_secs(1);
const ANSWER_WITHIN: Duration = Duration::from_secs(3);

/// Domain, path and name: what makes two cookies the same one.
type Key = (String, String, String);
type Jar = BTreeMap<Key, Saved>;

/// No `Debug`, so that a cookie cannot end up in a log by accident.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct Saved {
    domain: String,
    path: String,
    name: String,
    value: String,
    secure: bool,
    http_only: bool,
    same_site: Option<String>,
    /// Seconds since 1970. None: until the browser quits, as the site asked.
    /// Kept all the same: that is the point.
    expires: Option<i64>,
}

impl Saved {
    fn from_native(cookie: &NSHTTPCookie) -> Self {
        Self {
            domain: cookie.domain().to_string(),
            path: cookie.path().to_string(),
            name: cookie.name().to_string(),
            value: cookie.value().to_string(),
            secure: cookie.isSecure(),
            http_only: cookie.isHTTPOnly(),
            same_site: cookie.sameSitePolicy().map(|policy| policy.to_string()),
            expires: cookie
                .expiresDate()
                .map(|date| date.timeIntervalSince1970() as i64),
        }
    }

    /// None if the system refuses to make this cookie.
    fn to_native(&self) -> Option<Retained<NSHTTPCookie>> {
        // The values of `NSHTTPCookieName` and its kin, which are plain strings.
        let properties = NSMutableDictionary::<NSString, AnyObject>::new();
        let set = |key: &NSString, text: &str| {
            properties.insert(key, &*NSString::from_str(text));
        };
        set(ns_string!("Name"), &self.name);
        set(ns_string!("Value"), &self.value);
        set(ns_string!("Domain"), &self.domain);
        set(ns_string!("Path"), &self.path);
        // Present at all means yes.
        if self.secure {
            set(ns_string!("Secure"), "TRUE");
        }
        if self.http_only {
            set(ns_string!("HttpOnly"), "TRUE");
        }
        if let Some(policy) = &self.same_site {
            set(ns_string!("SameSite"), policy);
        }
        if let Some(at) = self.expires {
            let date = NSDate::dateWithTimeIntervalSince1970(at as f64);
            properties.insert(ns_string!("Expires"), &*date);
        }
        // SAFETY: every key has a value of the type it is documented to take.
        unsafe { NSHTTPCookie::cookieWithProperties(&properties) }
    }

    fn key(&self) -> Key {
        (self.domain.clone(), self.path.clone(), self.name.clone())
    }
}

fn jar_of(cookies: impl IntoIterator<Item = Saved>, now: i64) -> Jar {
    cookies
        .into_iter()
        .filter(|cookie| cookie.expires.is_none_or(|at| at > now))
        .map(|cookie| (cookie.key(), cookie))
        .collect()
}

/// What both sides should hold. `base` is what they last agreed on, so a cookie
/// that differs from it was changed there; if both changed it, `local` wins.
fn merge(base: &Jar, local: &Jar, file: &Jar) -> Jar {
    let mut merged = file.clone();
    for (key, cookie) in local {
        if base.get(key) != Some(cookie) {
            merged.insert(key.clone(), cookie.clone());
        }
    }
    for key in base.keys() {
        if !local.contains_key(key) {
            merged.remove(key);
        }
    }
    merged
}

/// The base to start from after a launch. A cookie the webview no longer has
/// was most likely never saved by WebKit, so it must not count as a sign-out.
fn base_at_launch(synced: Jar, local: &Jar) -> Jar {
    synced
        .into_iter()
        .filter(|(key, _)| local.contains_key(key))
        .collect()
}

/// A missing file is an empty jar. One that cannot be read is an error, so
/// that it is not taken for "signed out everywhere".
fn read(path: &Path, now: i64) -> std::io::Result<Jar> {
    match std::fs::read(path) {
        Ok(bytes) => {
            // Without serde's message, which can quote the file.
            let cookies: Vec<Saved> = serde_json::from_slice(&bytes)
                .map_err(|_| std::io::Error::new(ErrorKind::InvalidData, "not a cookie file"))?;
            Ok(jar_of(cookies, now))
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(Jar::new()),
        Err(error) => Err(error),
    }
}

fn private() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.write(true).create(true);
    options.mode(0o600);
    options
}

/// Replaces the file in one step, readable by this user only.
fn write(path: &Path, jar: &Jar) -> std::io::Result<()> {
    let new = path.with_extension("new");
    // Left behind by an app that was killed: its permissions are not ours to trust.
    let _ = std::fs::remove_file(&new);
    let mut file = private().truncate(true).open(&new)?;
    file.write_all(&serde_json::to_vec(&jar.values().collect::<Vec<_>>())?)?;
    file.sync_all()?;
    std::fs::rename(&new, path)
}

fn make_dir(dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
}

/// Held while the file is read and written: two apps may be running.
fn lock(dir: &Path) -> std::io::Result<File> {
    let file = private().truncate(false).open(dir.join("cookies.lock"))?;
    file.lock()?;
    Ok(file)
}

/// The webview's cookies, as far as syncing needs them.
trait Store {
    fn read(&self) -> Result<Vec<Saved>, String>;
    fn set(&self, cookie: &Saved) -> Result<(), String>;
    fn delete(&self, cookie: &Saved) -> Result<(), String>;
}

/// The cookies every webview of this app has, the UI's included.
struct WebKit<'a>(&'a AppHandle);

impl WebKit<'_> {
    /// Starts `work` on the main thread, as WebKit wants, and waits here for
    /// what it sends. So never call this on the main thread.
    fn ask<T: Send + 'static>(
        &self,
        work: impl FnOnce(&WKHTTPCookieStore, Sender<T>) + Send + 'static,
    ) -> Result<T, String> {
        let (send, receive) = mpsc::channel();
        self.0
            .run_on_main_thread(move || {
                let Some(main) = MainThreadMarker::new() else {
                    return;
                };
                // SAFETY: on the main thread, as the marker says.
                let store = unsafe { WKWebsiteDataStore::defaultDataStore(main).httpCookieStore() };
                work(&store, send);
            })
            .map_err(|error| error.to_string())?;
        receive
            .recv_timeout(ANSWER_WITHIN)
            .map_err(|_| "WebKit did not answer".to_string())
    }
}

impl Store for WebKit<'_> {
    fn read(&self) -> Result<Vec<Saved>, String> {
        self.ask(|store, send| {
            let done = RcBlock::new(move |cookies: NonNull<NSArray<NSHTTPCookie>>| {
                // SAFETY: WebKit passes an array that lives through this call.
                let cookies = unsafe { cookies.as_ref() };
                let cookies = cookies.iter().map(|c| Saved::from_native(&c)).collect();
                let _ = send.send(cookies);
            });
            // SAFETY: the block takes what this method is documented to pass.
            unsafe { store.getAllCookies(&done) };
        })
    }

    fn set(&self, cookie: &Saved) -> Result<(), String> {
        let cookie = cookie.clone();
        self.ask(move |store, send| {
            let Some(cookie) = cookie.to_native() else {
                let _ = send.send(());
                return;
            };
            let done = RcBlock::new(move || {
                let _ = send.send(());
            });
            // SAFETY: both arguments live through the call; the block is copied.
            unsafe { store.setCookie_completionHandler(&cookie, Some(&done)) };
        })
    }

    fn delete(&self, cookie: &Saved) -> Result<(), String> {
        let cookie = cookie.clone();
        self.ask(move |store, send| {
            let Some(cookie) = cookie.to_native() else {
                let _ = send.send(());
                return;
            };
            let done = RcBlock::new(move || {
                let _ = send.send(());
            });
            // SAFETY: as for `set`.
            unsafe { store.deleteCookie_completionHandler(&cookie, Some(&done)) };
        })
    }
}

struct Logins {
    /// Where [`FILE`] is.
    dir: PathBuf,
    synced: PathBuf,
    /// None until the first sync of this run.
    base: Option<Jar>,
}

impl Logins {
    fn new(data_dir: &Path, identifier: &str) -> Self {
        let dir = match data_dir.parent() {
            Some(parent) if SHARING.contains(&identifier) => parent.join(SHARED_DIR),
            _ => data_dir.join("browser"),
        };
        Self {
            dir,
            synced: data_dir.join(SYNCED_FILE),
            base: None,
        }
    }

    /// Brings the webview and the file in step.
    fn sync(&mut self, store: &impl Store, now: i64) -> Result<(), String> {
        let text = |error: std::io::Error| error.to_string();
        make_dir(&self.dir).map_err(text)?;
        let _lock = lock(&self.dir).map_err(text)?;
        let path = self.dir.join(FILE);
        let file = read(&path, now).map_err(text)?;
        let local = jar_of(store.read()?, now);

        let base = match &self.base {
            // WebKit's network process can be gone for a moment. Nobody signs
            // out of everything at once.
            Some(base) if local.is_empty() && !base.is_empty() => {
                return Err("the webview reported no cookies".into());
            }
            Some(base) => base.clone(),
            None => base_at_launch(read(&self.synced, now).unwrap_or_default(), &local),
        };
        let mut merged = merge(&base, &local, &file);

        // The file first: if the app is killed here, nothing is lost.
        if merged != file {
            write(&path, &merged).map_err(text)?;
        }
        let mut asked = Vec::new();
        for (key, cookie) in &merged {
            if local.get(key) != Some(cookie) {
                store.set(cookie)?;
                asked.push(key.clone());
            }
        }
        for (key, cookie) in &local {
            if !merged.contains_key(key) {
                store.delete(cookie)?;
            }
        }
        // A cookie that did not get in is not agreed on: it stays in the file
        // and is tried again, instead of counting as a sign-out next time.
        if !asked.is_empty() {
            let there = jar_of(store.read()?, now);
            for key in asked {
                if !there.contains_key(&key) {
                    merged.remove(&key);
                }
            }
        }
        if self.base.as_ref() != Some(&merged) {
            write(&self.synced, &merged).map_err(text)?;
            self.base = Some(merged);
        }
        Ok(())
    }
}

/// The logins, once the first page was asked for, and how to ask for a sync.
static STATE: Mutex<Option<(Logins, Sender<()>)>> = Mutex::new(None);

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_secs() as i64)
}

fn sync_now(app: &AppHandle, logins: &mut Logins) {
    if let Err(error) = logins.sync(&WebKit(app), now()) {
        tracing::warn!(%error, "could not sync the browser's logins");
    }
}

/// Puts the saved cookies into the webviews, the first time it is called. Call
/// it before a page opens, and not on the main thread, which it waits for.
pub fn restore(app: &AppHandle) {
    let mut state = STATE.lock().unwrap_or_else(|error| error.into_inner());
    if state.is_some() {
        return;
    }
    let Ok(data_dir) = app.path().app_data_dir() else {
        return;
    };
    let mut logins = Logins::new(&data_dir, &app.config().identifier);
    sync_now(app, &mut logins);

    let (ask, asked) = mpsc::channel();
    *state = Some((logins, ask));
    let app = app.clone();
    std::thread::spawn(move || loop {
        match asked.recv_timeout(SYNC_EVERY) {
            Ok(()) => {
                std::thread::sleep(SETTLE);
                while asked.try_recv().is_ok() {}
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return,
        }
        // Without a page there is nothing to change a cookie.
        if !app.webviews().keys().any(|l| l.starts_with(LABEL_PREFIX)) {
            continue;
        }
        let mut state = STATE.lock().unwrap_or_else(|error| error.into_inner());
        if let Some((logins, _)) = state.as_mut() {
            sync_now(&app, logins);
        }
    });
}

/// A page has loaded: it may have signed in or out. Never waits, because it is
/// called on the main thread, which a sync in progress waits for.
pub fn page_loaded() {
    if let Ok(state) = STATE.try_lock() {
        if let Some((_, ask)) = state.as_ref() {
            let _ = ask.send(());
        }
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;

    const NOW: i64 = 1_800_000_000;

    fn cookie(name: &str, value: &str, expires: Option<i64>) -> Saved {
        Saved {
            domain: ".example.com".into(),
            path: "/".into(),
            name: name.into(),
            value: value.into(),
            secure: true,
            http_only: true,
            same_site: Some("lax".into()),
            expires,
        }
    }

    /// One copy of the app: its webview's cookies and its data folder.
    #[derive(Default)]
    struct Fake {
        jar: RefCell<Jar>,
        refuses: bool,
    }

    impl Fake {
        fn put(&self, cookie: Saved) {
            self.jar.borrow_mut().insert(cookie.key(), cookie);
        }
        fn clear(&self, name: &str) {
            self.jar.borrow_mut().retain(|key, _| key.2 != name);
        }
        fn value(&self, name: &str) -> Option<String> {
            let jar = self.jar.borrow();
            jar.values()
                .find(|c| c.name == name)
                .map(|c| c.value.clone())
        }
        /// What is left after a restart: WebKit saves only these.
        fn restart(&self) {
            self.jar.borrow_mut().retain(|_, c| c.expires.is_some());
        }
    }

    impl Store for Fake {
        fn read(&self) -> Result<Vec<Saved>, String> {
            Ok(self.jar.borrow().values().cloned().collect())
        }
        fn set(&self, cookie: &Saved) -> Result<(), String> {
            if !self.refuses {
                self.put(cookie.clone());
            }
            Ok(())
        }
        fn delete(&self, cookie: &Saved) -> Result<(), String> {
            self.jar.borrow_mut().remove(&cookie.key());
            Ok(())
        }
    }

    fn logins(root: &Path, identifier: &str) -> Logins {
        let data_dir = root.join(identifier);
        std::fs::create_dir_all(&data_dir).unwrap();
        Logins::new(&data_dir, identifier)
    }

    #[test]
    fn a_session_cookie_comes_back_after_a_restart() {
        let root = tempfile::tempdir().unwrap();
        let webview = Fake::default();
        webview.put(cookie("session", "s1", None));
        webview.put(cookie("lasting", "l1", Some(NOW + 1000)));
        logins(root.path(), SHARING[0]).sync(&webview, NOW).unwrap();

        webview.restart();
        assert!(webview.value("session").is_none());
        logins(root.path(), SHARING[0]).sync(&webview, NOW).unwrap();
        assert_eq!(webview.value("session").as_deref(), Some("s1"));
        assert_eq!(webview.value("lasting").as_deref(), Some("l1"));
    }

    #[test]
    fn a_change_made_just_before_the_app_was_killed_is_kept() {
        let root = tempfile::tempdir().unwrap();
        let webview = Fake::default();
        webview.put(cookie("token", "old", Some(NOW + 1000)));
        logins(root.path(), SHARING[0]).sync(&webview, NOW).unwrap();
        // WebKit saved it, we did not get to.
        webview.put(cookie("token", "new", Some(NOW + 1000)));
        logins(root.path(), SHARING[0]).sync(&webview, NOW).unwrap();
        assert_eq!(webview.value("token").as_deref(), Some("new"));
    }

    #[test]
    fn two_apps_share_sign_ins_and_sign_outs() {
        let root = tempfile::tempdir().unwrap();
        let (one, two) = (Fake::default(), Fake::default());
        one.put(cookie("a", "1", None));
        two.put(cookie("b", "2", Some(NOW + 1000)));
        let mut first = logins(root.path(), SHARING[0]);
        let mut second = logins(root.path(), SHARING[1]);
        first.sync(&one, NOW).unwrap();
        second.sync(&two, NOW).unwrap();
        first.sync(&one, NOW).unwrap();
        for app in [&one, &two] {
            assert_eq!(app.value("a").as_deref(), Some("1"));
            assert_eq!(app.value("b").as_deref(), Some("2"));
        }
        // Signing out in one signs out the other, also when it was not running.
        one.clear("b");
        first.sync(&one, NOW).unwrap();
        two.restart();
        logins(root.path(), SHARING[1]).sync(&two, NOW).unwrap();
        assert!(two.value("b").is_none());
        assert_eq!(two.value("a").as_deref(), Some("1"));
    }

    #[test]
    fn a_build_under_another_name_keeps_to_itself() {
        let root = tempfile::tempdir().unwrap();
        let (real, test) = (Fake::default(), Fake::default());
        real.put(cookie("a", "1", None));
        logins(root.path(), SHARING[0]).sync(&real, NOW).unwrap();
        logins(root.path(), "app.workspace.desktop.test")
            .sync(&test, NOW)
            .unwrap();
        assert!(test.value("a").is_none());
    }

    #[test]
    fn an_empty_answer_or_a_refused_cookie_is_not_a_sign_out() {
        let root = tempfile::tempdir().unwrap();
        let webview = Fake::default();
        webview.put(cookie("a", "1", None));
        let mut running = logins(root.path(), SHARING[0]);
        running.sync(&webview, NOW).unwrap();
        webview.clear("a");
        assert!(running.sync(&webview, NOW).is_err());

        let refusing = Fake {
            refuses: true,
            ..Fake::default()
        };
        let mut other = logins(root.path(), SHARING[1]);
        other.sync(&refusing, NOW).unwrap();
        other.sync(&refusing, NOW).unwrap();
        assert!(read(&running.dir.join(FILE), NOW).unwrap().len() == 1);
    }

    #[test]
    fn a_damaged_file_is_left_alone_and_not_quoted() {
        let root = tempfile::tempdir().unwrap();
        let webview = Fake::default();
        webview.put(cookie("a", "1", None));
        let mut app = logins(root.path(), SHARING[0]);
        make_dir(&app.dir).unwrap();
        let path = app.dir.join(FILE);
        std::fs::write(&path, "\"s3cret\"").unwrap();
        let error = app.sync(&webview, NOW).unwrap_err();
        assert!(!error.contains("s3cret"), "{error}");
        assert_eq!(std::fs::read_to_string(path).unwrap(), "\"s3cret\"");
    }

    #[test]
    fn expired_cookies_are_dropped() {
        let cookies = [
            cookie("old", "1", Some(NOW)),
            cookie("good", "1", Some(NOW + 1)),
            cookie("session", "1", None),
        ];
        let jar = jar_of(cookies, NOW);
        let names: Vec<_> = jar.keys().map(|key| key.2.as_str()).collect();
        assert_eq!(names, ["good", "session"]);
    }

    #[test]
    fn a_cookie_survives_the_trip_through_the_systems_type() {
        for saved in [
            // The dot stays, or sign-ins would not count on `www.`.
            cookie("a", "1", None),
            cookie("b", "x=y", Some(NOW)),
            Saved {
                same_site: None,
                secure: false,
                http_only: false,
                domain: "localhost".into(),
                ..cookie("c", "2", Some(NOW))
            },
        ] {
            let native = saved.to_native().expect("a cookie");
            assert!(Saved::from_native(&native) == saved, "{}", saved.name);
        }
    }

    #[test]
    fn what_the_system_refuses_is_no_cookie_and_no_crash() {
        let nowhere = Saved {
            domain: String::new(),
            path: String::new(),
            ..cookie("", "", None)
        };
        assert!(nowhere.to_native().is_none());
    }

    #[test]
    fn only_this_user_can_read_the_files() {
        let root = tempfile::tempdir().unwrap();
        let webview = Fake::default();
        webview.put(cookie("a", "1", None));
        let mut app = logins(root.path(), SHARING[0]);
        app.sync(&webview, NOW).unwrap();
        let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&app.dir), 0o700);
        assert_eq!(mode(&app.dir.join(FILE)), 0o600);
        assert_eq!(mode(&app.synced), 0o600);
    }
}
