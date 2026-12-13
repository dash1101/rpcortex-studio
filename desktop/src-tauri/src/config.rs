//! RPC Studio's settings, kept in the file it shares with the terminal program and
//! with Orbit: `rpc-tui/config.json` in the system's settings folder ($XDG_CONFIG_HOME
//! or ~/.config on Linux, ~/Library/Application Support on macOS, %APPDATA% on
//! Windows), the place rpctool/tui/themes.py and Orbit name too. One JSON object;
//! every program that writes it keeps the keys it does not know. RPC Studio's are:
//!
//! - `theme`: one of Orbit's themes; absent means "follow the system" (tui when it
//!   is dark, paper when it is light).
//! - `account`: the account to log in to a board with, and to suggest when pairing
//!   one over the network. Empty or absent: ask each time. `guest`: log in as guest
//!   without asking. A name only: no password is ever kept here.
//! - `reconnect`: reconnect at start to the board used last (default on).
//! - `motion`: animations (default on; the system's reduce-motion setting still wins).
//!
//! The page reads them at start and again whenever the file changes, so a change
//! made in Orbit reaches a running RPC Studio. `--theme <name>` on the command line
//! (Orbit passes it when "Open it in Orbit's theme" is on) is used until the file's
//! theme changes, and is never written back.

use std::path::{Path, PathBuf};

use serde_json::{json, Map, Value};

/// Orbit's built-in themes, the ones every form of Studio draws.
pub const THEMES: [&str; 9] = ["tui", "phosphor", "amber", "ember", "frost", "lilac", "mono", "ocean", "paper"];
/// The settings this app reads and writes; anything else in the file is left alone.
pub const KEYS: [&str; 4] = ["theme", "account", "reconnect", "motion"];

/// The settings folder for `os` ("linux", "macos", "windows"), given the environment
/// and the home folder: the same rule as rpctool/tui/themes.py config_dir.
pub fn config_file_for(os: &str, env: impl Fn(&str) -> Option<String>, home: &Path) -> PathBuf {
    let set = |k: &str| env(k).filter(|v| !v.is_empty()).map(PathBuf::from);
    let base = match os {
        "windows" => set("APPDATA").unwrap_or_else(|| home.join("AppData").join("Roaming")),
        "macos" => home.join("Library").join("Application Support"),
        _ => set("XDG_CONFIG_HOME").unwrap_or_else(|| home.join(".config")),
    };
    base.join("rpc-tui").join("config.json")
}

fn home() -> PathBuf {
    let var = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    std::env::var_os(var).filter(|v| !v.is_empty()).map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."))
}

/// Where the shared file is on this computer.
pub fn config_file() -> PathBuf {
    config_file_for(std::env::consts::OS, |k| std::env::var(k).ok(), &home())
}

/// The file as an object; anything unreadable counts as empty.
pub fn load(path: &Path) -> Map<String, Value> {
    std::fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .and_then(|v| match v {
            Value::Object(m) => Some(m),
            _ => None,
        })
        .unwrap_or_default()
}

/// An account name as a board allows one (sshserver.cpp name_sane), or empty.
pub fn valid_account(s: &str) -> bool {
    s.is_empty() || crate::ssh::valid_user(s)
}

/// `doc` with `patch` applied. Only RPC Studio's own keys may be changed, each to a
/// value it allows; `null` removes one (the theme back to "follow the system").
pub fn merge(mut doc: Map<String, Value>, patch: &Map<String, Value>) -> Result<Map<String, Value>, String> {
    for (k, v) in patch {
        let ok = match (k.as_str(), v) {
            (_, Value::Null) => KEYS.contains(&k.as_str()),
            ("theme", Value::String(t)) => THEMES.contains(&t.as_str()),
            ("account", Value::String(a)) => valid_account(a),
            ("reconnect" | "motion", Value::Bool(_)) => true,
            _ => false,
        };
        if !ok {
            return Err(format!("{k}: that is not a value it can have"));
        }
        if v.is_null() {
            doc.remove(k);
        } else {
            doc.insert(k.clone(), v.clone());
        }
    }
    Ok(doc)
}

/// Write the whole file, then put it in place, as the terminal program and Orbit do.
pub fn save(path: &Path, doc: &Map<String, Value>) -> Result<(), String> {
    if let Some(d) = path.parent() {
        std::fs::create_dir_all(d).map_err(|e| format!("could not make {}: {e}", d.display()))?;
    }
    let tmp = path.with_extension("json.studio-new");
    let text = serde_json::to_string_pretty(&Value::Object(doc.clone())).map_err(|e| e.to_string())? + "\n";
    std::fs::write(&tmp, text)
        .and_then(|_| std::fs::rename(&tmp, path))
        .map_err(|e| format!("could not write {}: {e}", path.display()))
}

/// What tells one version of the file from the next: its time and size.
pub fn stamp(path: &Path) -> String {
    match std::fs::metadata(path) {
        Ok(m) => {
            let t = m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_nanos()).unwrap_or(0);
            format!("{t}:{}", m.len())
        }
        Err(_) => "none".into(),
    }
}

/// RPC Studio's own settings out of the file, with their defaults, the way the page uses them.
pub fn view(doc: &Map<String, Value>) -> Value {
    let theme = doc.get("theme").and_then(|v| v.as_str()).filter(|t| THEMES.contains(t));
    let account = doc.get("account").and_then(|v| v.as_str()).filter(|a| valid_account(a)).unwrap_or("");
    json!({
        "theme": theme,
        "account": account,
        "reconnect": doc.get("reconnect").and_then(|v| v.as_bool()).unwrap_or(true),
        "motion": doc.get("motion").and_then(|v| v.as_bool()).unwrap_or(true),
    })
}

/// `--theme <name>` or `--theme=<name>` among the program's arguments, if it is a theme.
pub fn launch_theme(args: &[String]) -> Option<String> {
    let mut it = args.iter();
    while let Some(a) = it.next() {
        let t = if a == "--theme" { it.next().cloned() } else { a.strip_prefix("--theme=").map(String::from) };
        if let Some(t) = t {
            return THEMES.contains(&t.as_str()).then_some(t);
        }
    }
    None
}

/// The app's settings state: where the file is (another one for the end-to-end
/// checks, so they never touch the real one), and the theme it was started with.
pub struct Settings {
    path: PathBuf,
    /// Changes when a second launch brings a theme (`take_launch`), so it is behind a lock.
    launch_theme: std::sync::Mutex<Option<String>>,
    lock: std::sync::Mutex<()>,
}

impl Default for Settings {
    fn default() -> Settings {
        let args: Vec<String> = std::env::args().skip(1).collect();
        Settings { path: config_file(), launch_theme: launch_theme(&args).into(), lock: Default::default() }
    }
}

impl Settings {
    pub fn at(path: PathBuf) -> Settings {
        Settings { path, launch_theme: None.into(), lock: Default::default() }
    }

    fn launch(&self) -> Option<String> {
        self.launch_theme.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// A second launch (single instance) passed these arguments to the running app:
    /// a `--theme` among them is the theme to draw from now on, as it would have been
    /// on the first launch. Without one, nothing changes.
    pub fn launched_again(&self, args: &[String]) {
        if let Some(t) = launch_theme(args) {
            *self.launch_theme.lock().unwrap_or_else(|e| e.into_inner()) = Some(t);
        }
    }

    /// The file's stamp, and the launch theme with it: the page asks again every few
    /// seconds, and a second launch with a new `--theme` has to look like a change.
    fn stamp(&self) -> String {
        format!("{}:{}", stamp(&self.path), self.launch().unwrap_or_default())
    }

    fn answer(&self, data_dir: String) -> Value {
        let doc = load(&self.path);
        json!({
            "settings": view(&doc),
            "stamp": self.stamp(),
            "path": self.path.display().to_string(),
            "dataDir": data_dir,
            "launchTheme": self.launch(),
        })
    }
}

fn data_dir(app: &tauri::AppHandle, wifi: &crate::ssh::Wifi) -> String {
    wifi.dir_for(app).map(|d| d.display().to_string()).unwrap_or_default()
}

/// The settings, where they are kept, and the file's stamp (the page asks again
/// every few seconds and applies them when the stamp changes).
#[tauri::command]
pub async fn studio_settings(
    app: tauri::AppHandle,
    wifi: tauri::State<'_, crate::ssh::Wifi>,
    settings: tauri::State<'_, Settings>,
) -> Result<Value, String> {
    let _g = settings.lock.lock().unwrap_or_else(|e| e.into_inner());
    Ok(settings.answer(data_dir(&app, &wifi)))
}

/// Change some of them; the rest of the file stays as it is.
#[tauri::command]
pub async fn studio_settings_set(
    app: tauri::AppHandle,
    wifi: tauri::State<'_, crate::ssh::Wifi>,
    settings: tauri::State<'_, Settings>,
    patch: Map<String, Value>,
) -> Result<Value, String> {
    let _g = settings.lock.lock().unwrap_or_else(|e| e.into_inner());
    let doc = merge(load(&settings.path), &patch)?;
    save(&settings.path, &doc)?;
    Ok(settings.answer(data_dir(&app, &wifi)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("rpc-studio-config-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn the_same_file_as_the_terminal_program_and_orbit() {
        let home = Path::new("/home/u");
        let none = |_: &str| None;
        assert_eq!(config_file_for("linux", none, home), PathBuf::from("/home/u/.config/rpc-tui/config.json"));
        let xdg = |k: &str| (k == "XDG_CONFIG_HOME").then(|| "/x".to_string());
        assert_eq!(config_file_for("linux", xdg, home), PathBuf::from("/x/rpc-tui/config.json"));
        let empty = |_: &str| Some(String::new());
        assert_eq!(config_file_for("linux", empty, home), PathBuf::from("/home/u/.config/rpc-tui/config.json"));
        assert_eq!(config_file_for("macos", none, home), PathBuf::from("/home/u/Library/Application Support/rpc-tui/config.json"));
        let appdata = |k: &str| (k == "APPDATA").then(|| "C:/Users/u/AppData/Roaming".to_string());
        assert_eq!(config_file_for("windows", appdata, home), PathBuf::from("C:/Users/u/AppData/Roaming/rpc-tui/config.json"));
    }

    #[test]
    fn merging_keeps_what_others_wrote_and_refuses_what_it_cannot_be() {
        let mut doc = Map::new();
        doc.insert("theme".into(), json!("amber"));
        doc.insert("something_else".into(), json!({"kept": true}));
        let patch = |v: Value| v.as_object().unwrap().clone();
        let d = merge(doc.clone(), &patch(json!({"account": "dash", "reconnect": false, "motion": false}))).unwrap();
        assert_eq!(d["something_else"], json!({"kept": true}));
        assert_eq!(d["theme"], json!("amber"));
        assert_eq!(view(&d), json!({"theme": "amber", "account": "dash", "reconnect": false, "motion": false}));
        // null puts the theme back to following the system
        let d = merge(d, &patch(json!({"theme": null}))).unwrap();
        assert!(!d.contains_key("theme"));
        assert_eq!(view(&d)["theme"], Value::Null);
        for bad in [json!({"theme": "auto"}), json!({"theme": 3}), json!({"account": "a b"}), json!({"account": "a/b"}),
                    json!({"account": "x".repeat(25)}), json!({"reconnect": "yes"}), json!({"password": "x"}), json!({"other": null})] {
            assert!(merge(doc.clone(), &patch(bad.clone())).is_err(), "{bad}");
        }
        assert!(merge(doc.clone(), &patch(json!({"account": ""}))).is_ok());
    }

    #[test]
    fn defaults_and_a_bad_file() {
        assert_eq!(view(&Map::new()), json!({"theme": null, "account": "", "reconnect": true, "motion": true}));
        let d = scratch("bad");
        let f = d.join("rpc-tui").join("config.json");
        assert!(load(&f).is_empty());
        assert_eq!(stamp(&f), "none");
        std::fs::create_dir_all(f.parent().unwrap()).unwrap();
        std::fs::write(&f, b"[1, 2]").unwrap();
        assert!(load(&f).is_empty());
        std::fs::write(&f, br#"{"theme": "nope", "account": "../x", "motion": 1}"#).unwrap();
        assert_eq!(view(&load(&f)), json!({"theme": null, "account": "", "reconnect": true, "motion": true}));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn saving_round_trips_and_changes_the_stamp() {
        let d = scratch("save");
        let f = d.join("rpc-tui").join("config.json");
        let mut doc = Map::new();
        doc.insert("theme".into(), json!("frost"));
        save(&f, &doc).unwrap();
        let s1 = stamp(&f);
        assert_eq!(load(&f), doc);
        doc.insert("account".into(), json!("root"));
        std::thread::sleep(std::time::Duration::from_millis(20));
        save(&f, &doc).unwrap();
        assert_ne!(stamp(&f), s1);
        assert!(!f.with_extension("json.studio-new").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn the_theme_it_was_started_with() {
        let a = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(launch_theme(&a(&["--theme", "amber"])), Some("amber".into()));
        assert_eq!(launch_theme(&a(&["--theme=paper"])), Some("paper".into()));
        assert_eq!(launch_theme(&a(&["--theme", "nope"])), None);
        assert_eq!(launch_theme(&a(&["--theme"])), None);
        assert_eq!(launch_theme(&a(&[])), None);
    }

    #[test]
    fn a_second_launch_changes_the_theme_and_the_stamp() {
        let a = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let st = Settings::at(std::env::temp_dir().join("rpc-studio-no-such-settings.json"));
        let before = st.stamp();
        assert_eq!(st.launch(), None);
        // Another launch with no theme (or a bad one) changes nothing.
        st.launched_again(&a(&["rpc-studio"]));
        st.launched_again(&a(&["rpc-studio", "--theme", "nope"]));
        assert_eq!((st.launch(), st.stamp()), (None, before.clone()));
        // With one: the page sees a different stamp, and the theme.
        st.launched_again(&a(&["rpc-studio", "--theme", "amber"]));
        assert_eq!(st.launch(), Some("amber".into()));
        assert_ne!(st.stamp(), before);
        assert_eq!(st.answer(String::new())["launchTheme"], json!("amber"));
        // And a later launch without one keeps it.
        st.launched_again(&a(&["rpc-studio"]));
        assert_eq!(st.launch(), Some("amber".into()));
    }
}
