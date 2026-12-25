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
//! - `tell_dot`: tell Dot, the cat on the desktop, when a device comes or goes (dot.rs; default on).
//! - `custom_themes` and `custom_theme`: themes made here with "Duplicate and edit".
//!   `custom_themes` maps a name to `{"base": <a built-in theme>, "colors": {<the
//!   fourteen roles>: "#rrggbb"}}`: the roles are exactly the ones the built-in themes
//!   have (rpctool/tui/themes.py, web/css/themes.css), written with the CSS names. The
//!   chosen one is `custom_theme`, and `theme` then holds its `base`, so a program that
//!   does not know custom themes (the terminal program, Orbit) reads a built-in
//!   name, as it always has, and draws that.
//!
//! - `look`: how the app is drawn (rpc, phylax, d1, d2, tui: web/js/looks.js). Absent: RPC, or
//!   TUI for somebody who has a `theme`, which only the TUI look draws. `scheme` (dark or light;
//!   absent follows the system) is for the looks that have both, `d2_color` for the D2's.
//!
//! - `build_source`: the RPCortex checkout images are built from (imagebuild.rs). Set only
//!   through the app's own folder picker, never by the page: `merge` refuses it.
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
pub const KEYS: [&str; 10] = ["theme", "account", "reconnect", "motion", "tell_dot", "custom_theme", "custom_themes", "look", "scheme", "d2_color"];
/// The looks, light and dark, and the D2 look's colours, as web/js/looks.js has them.
pub const LOOKS: [&str; 5] = ["rpc", "phylax", "d1", "d2", "tui"];
pub const SCHEMES: [&str; 2] = ["dark", "light"];
pub const D2_COLORS: [&str; 7] = ["blue", "purple", "red", "orange", "yellow", "pink", "graphite"];
/// The colour roles of a theme, in the order of rpctool/tui/themes.py.
pub const ROLES: [&str; 14] = ["bg", "raise", "line", "line-hi", "text", "muted", "legend", "accent", "accent-ink", "ok", "warn", "down", "off", "sel"];
/// Custom themes kept at most, and the longest name one has.
pub const CUSTOM_MAX: usize = 16;
pub const CUSTOM_NAME_MAX: usize = 32;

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

/// `#rrggbb`, the only form of colour a theme holds.
pub fn valid_colour(s: &str) -> bool {
    s.len() == 7 && s.starts_with('#') && s[1..].bytes().all(|c| c.is_ascii_hexdigit())
}

/// A name a custom theme may have: plain, not padded, and not a built-in's or "auto".
pub fn valid_theme_name(s: &str) -> bool {
    !s.is_empty() && s.chars().count() <= CUSTOM_NAME_MAX && s == s.trim() && !s.chars().any(|c| c.is_control())
        && !THEMES.contains(&s) && s != "auto" && s != "__proto__"
}

/// One custom theme: its built-in `base` and every role, each a `#rrggbb`, and nothing else.
pub fn valid_custom(v: &Value) -> bool {
    let Some(o) = v.as_object() else { return false };
    let base_ok = o.get("base").and_then(|b| b.as_str()).is_some_and(|b| THEMES.contains(&b));
    let colours = o.get("colors").and_then(|c| c.as_object());
    o.len() == 2 && base_ok && colours.is_some_and(|c| {
        c.len() == ROLES.len() && ROLES.iter().all(|r| c.get(*r).and_then(|x| x.as_str()).is_some_and(valid_colour))
    })
}

/// The custom themes in `v` that are fine, or all of it: `strict` says whether one that is not is an
/// error (what is written) or just left out (what another program wrote).
fn custom_themes_of(v: &Value, strict: bool) -> Result<Map<String, Value>, String> {
    let Some(o) = v.as_object() else { return if strict { Err("custom_themes: that is not a value it can have".into()) } else { Ok(Map::new()) } };
    if strict && o.len() > CUSTOM_MAX {
        return Err(format!("custom_themes: at most {CUSTOM_MAX} themes are kept"));
    }
    let mut out = Map::new();
    for (name, t) in o {
        if valid_theme_name(name) && valid_custom(t) {
            out.insert(name.clone(), t.clone());
        } else if strict {
            return Err(format!("custom_themes: {name:?} is not a theme it can keep"));
        }
    }
    Ok(out)
}

/// `doc` with `patch` applied. Only RPC Studio's own keys may be changed, each to a
/// value it allows; `null` removes one (the theme back to "follow the system").
pub fn merge(mut doc: Map<String, Value>, patch: &Map<String, Value>) -> Result<Map<String, Value>, String> {
    for (k, v) in patch {
        let ok = match (k.as_str(), v) {
            (_, Value::Null) => KEYS.contains(&k.as_str()),
            ("theme", Value::String(t)) => THEMES.contains(&t.as_str()),
            ("account", Value::String(a)) => valid_account(a),
            ("reconnect" | "motion" | "tell_dot", Value::Bool(_)) => true,
            ("look", Value::String(l)) => LOOKS.contains(&l.as_str()),
            ("scheme", Value::String(s)) => SCHEMES.contains(&s.as_str()),
            ("d2_color", Value::String(c)) => D2_COLORS.contains(&c.as_str()),
            ("custom_themes", v) => custom_themes_of(v, true).is_ok(),
            ("custom_theme", Value::String(_)) => true,   // that it names a theme is checked below, in the file as it will be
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
    // The chosen custom theme has to be there: not a ghost, and not one removed from under the choice.
    // Only when this patch touches them: a stale choice another program left must not stop an unrelated save.
    let touched = patch.contains_key("custom_theme") || patch.contains_key("custom_themes");
    if let Some(c) = doc.get("custom_theme").filter(|_| touched) {
        let there = c.as_str().is_some_and(|n| doc.get("custom_themes").is_some_and(|t| custom_themes_of(t, false).is_ok_and(|m| m.contains_key(n))));
        if !there {
            return Err("custom_theme: that is not one of the custom themes".into());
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
    // Only what is valid: another program may have written anything into these.
    let custom = doc.get("custom_themes").map(|v| custom_themes_of(v, false).unwrap_or_default()).unwrap_or_default();
    let chosen = doc.get("custom_theme").and_then(|v| v.as_str()).filter(|n| custom.contains_key(*n));
    let one_of = |k: &str, all: &[&str]| doc.get(k).and_then(|v| v.as_str()).filter(|s| all.contains(s)).map(String::from);
    json!({
        "theme": theme,
        "account": account,
        "reconnect": doc.get("reconnect").and_then(|v| v.as_bool()).unwrap_or(true),
        "motion": doc.get("motion").and_then(|v| v.as_bool()).unwrap_or(true),
        "tell_dot": doc.get("tell_dot").and_then(|v| v.as_bool()).unwrap_or(true),
        "custom_theme": chosen,
        "custom_themes": custom,
        "look": one_of("look", &LOOKS),
        "scheme": one_of("scheme", &SCHEMES),
        "d2_color": one_of("d2_color", &D2_COLORS).unwrap_or_else(|| "red".into()),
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

    /// One value from the file as it is now.
    pub fn read_key(&self, key: &str) -> Option<Value> {
        let _g = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        load(&self.path).get(key).cloned()
    }

    /// Write one value, past `merge`'s checks: for the app's own code (the build folder
    /// chosen in its folder picker), never for a value the page sent.
    pub fn write_key(&self, key: &str, value: Value) -> Result<(), String> {
        let _g = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut doc = load(&self.path);
        doc.insert(key.to_string(), value);
        save(&self.path, &doc)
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
        let d = merge(doc.clone(), &patch(json!({"account": "dash", "reconnect": false, "motion": false, "tell_dot": false}))).unwrap();
        assert_eq!(d["something_else"], json!({"kept": true}));
        assert_eq!(d["theme"], json!("amber"));
        assert_eq!(view(&d), json!({"theme": "amber", "account": "dash", "reconnect": false, "motion": false, "tell_dot": false, "custom_theme": null, "custom_themes": {}, "look": null, "scheme": null, "d2_color": "red"}));
        // null puts the theme back to following the system
        let d = merge(d, &patch(json!({"theme": null}))).unwrap();
        assert!(!d.contains_key("theme"));
        assert_eq!(view(&d)["theme"], Value::Null);
        for bad in [json!({"theme": "auto"}), json!({"theme": 3}), json!({"account": "a b"}), json!({"account": "a/b"}),
                    json!({"account": "x".repeat(25)}), json!({"reconnect": "yes"}), json!({"tell_dot": 1}), json!({"password": "x"}), json!({"other": null}),
                    json!({"build_source": "/tmp/elsewhere"}), json!({"build_source": null})] {
            assert!(merge(doc.clone(), &patch(bad.clone())).is_err(), "{bad}");
        }
        assert!(merge(doc.clone(), &patch(json!({"account": ""}))).is_ok());
    }

    #[test]
    fn a_look_is_kept_beside_the_theme() {
        let patch = |v: Value| v.as_object().unwrap().clone();
        let mut doc = Map::new();
        doc.insert("theme".into(), json!("amber"));
        assert_eq!(view(&doc)["look"], Value::Null, "never chosen: the page decides (looks.js chosenLook)");
        let d = merge(doc, &patch(json!({"look": "d2", "scheme": "light", "d2_color": "pink"}))).unwrap();
        let v = view(&d);
        assert_eq!((&v["look"], &v["scheme"], &v["d2_color"]), (&json!("d2"), &json!("light"), &json!("pink")));
        assert_eq!(d["theme"], json!("amber"), "what Orbit and the terminal program draw stays");
        let d = merge(d, &patch(json!({"scheme": null}))).unwrap();
        assert_eq!(view(&d)["scheme"], Value::Null);
        for bad in [json!({"look": "D2"}), json!({"look": 1}), json!({"scheme": "auto"}), json!({"d2_color": "green"})] {
            assert!(merge(Map::new(), &patch(bad.clone())).is_err(), "{bad}");
        }
        // another program's nonsense does not reach the page
        let v = view(&patch(json!({"look": "nope", "scheme": 2, "d2_color": "mauve"})));
        assert_eq!((&v["look"], &v["scheme"], &v["d2_color"]), (&Value::Null, &Value::Null, &json!("red")));
    }

    /// A custom theme as the page writes it: the same fourteen colour roles the built-in
    /// themes have (rpctool/tui/themes.py, web/css/themes.css), and the built-in it was copied from.
    fn mine() -> Value {
        json!({"base": "tui", "colors": {
            "bg": "#101418", "raise": "#1a2027", "line": "#2c3640", "line-hi": "#46566a", "text": "#d8dee6", "muted": "#8793a3",
            "legend": "#98a4b5", "accent": "#e0a030", "accent-ink": "#101418", "ok": "#3ab36a", "warn": "#e0b030", "down": "#e0483f",
            "off": "#5a6573", "sel": "#eef2f6"}})
    }

    #[test]
    fn a_custom_theme_is_kept_beside_the_built_in_one_so_other_programs_still_work() {
        let patch = |v: Value| v.as_object().unwrap().clone();
        let mut doc = Map::new();
        doc.insert("theme".into(), json!("amber"));
        doc.insert("something_else".into(), json!(1));
        let d = merge(doc, &patch(json!({"custom_themes": {"my dusk": mine()}, "custom_theme": "my dusk", "theme": "tui"}))).unwrap();
        // `theme` is still a built-in name: the terminal program and Orbit read it and draw that one
        assert_eq!(d["theme"], json!("tui"));
        assert_eq!(d["something_else"], json!(1));
        let v = view(&d);
        assert_eq!(v["custom_theme"], json!("my dusk"));
        assert_eq!(v["custom_themes"]["my dusk"], mine());
        // choosing a built-in one again takes the custom choice off but keeps the theme in the file
        let d = merge(d, &patch(json!({"theme": "frost", "custom_theme": null}))).unwrap();
        assert!(!d.contains_key("custom_theme"));
        assert!(d.contains_key("custom_themes"), "the theme itself is kept");
        // removing the last one
        let d = merge(d, &patch(json!({"custom_themes": {}}))).unwrap();
        assert_eq!(view(&d)["custom_themes"], json!({}));
    }

    #[test]
    fn a_custom_theme_that_is_not_one_is_refused() {
        let patch = |v: Value| v.as_object().unwrap().clone();
        let with = |name: &str, t: Value| patch(json!({"custom_themes": {name: t}}));
        assert!(merge(Map::new(), &with("ok name", mine())).is_ok());
        // names
        for bad in ["", " lead", "trail ", "tui", "paper", "auto", "__proto__", &"x".repeat(33), "tab\there", "new\nline"] {
            assert!(merge(Map::new(), &with(bad, mine())).is_err(), "{bad:?}");
        }
        // colours: every role, each #rrggbb
        let mut m = mine();
        m["colors"].as_object_mut().unwrap().remove("sel");
        assert!(merge(Map::new(), &with("a", m)).is_err(), "a role missing");
        let mut m = mine();
        m["colors"]["extra"] = json!("#000000");
        assert!(merge(Map::new(), &with("a", m)).is_err(), "a role that does not exist");
        for bad in ["red", "#fff", "#12345g", "#1234567", "101418", "", "#10141"] {
            let mut m = mine();
            m["colors"]["bg"] = json!(bad);
            assert!(merge(Map::new(), &with("a", m)).is_err(), "{bad:?}");
        }
        let mut m = mine();
        m["colors"]["bg"] = json!(3);
        assert!(merge(Map::new(), &with("a", m)).is_err());
        // the built-in it came from has to be one
        let mut m = mine();
        m["base"] = json!("nope");
        assert!(merge(Map::new(), &with("a", m)).is_err());
        let mut m = mine();
        m.as_object_mut().unwrap().remove("base");
        assert!(merge(Map::new(), &with("a", m)).is_err());
        // a stale choice left by another program does not stop an unrelated save
        let mut stale = Map::new();
        stale.insert("custom_theme".into(), json!("ghost"));
        assert!(merge(stale, &patch(json!({"account": "dash"}))).is_ok());
        // shapes
        assert!(merge(Map::new(), &patch(json!({"custom_themes": []}))).is_err());
        assert!(merge(Map::new(), &patch(json!({"custom_themes": {"a": 3}}))).is_err());
        // no more than CUSTOM_MAX
        let many: Map<String, Value> = (0..=CUSTOM_MAX).map(|i| (format!("t{i}"), mine())).collect();
        assert!(merge(Map::new(), &patch(json!({"custom_themes": many}))).is_err());
        let fits: Map<String, Value> = (0..CUSTOM_MAX).map(|i| (format!("t{i}"), mine())).collect();
        assert!(merge(Map::new(), &patch(json!({"custom_themes": fits}))).is_ok());
        // the chosen one has to exist, in the file as it will be
        assert!(merge(Map::new(), &patch(json!({"custom_theme": "ghost"}))).is_err());
        assert!(merge(Map::new(), &patch(json!({"custom_theme": 3}))).is_err());
        assert!(merge(Map::new(), &patch(json!({"custom_themes": {"a": mine()}, "custom_theme": "a"}))).is_ok());
        let d = merge(Map::new(), &patch(json!({"custom_themes": {"a": mine()}, "custom_theme": "a"}))).unwrap();
        assert!(merge(d.clone(), &patch(json!({"custom_themes": {}}))).is_err(), "the chosen one cannot be removed from under the choice");
        assert!(merge(d, &patch(json!({"custom_themes": {}, "custom_theme": null}))).is_ok());
    }

    #[test]
    fn what_another_program_wrote_into_the_custom_keys_is_not_trusted() {
        // the page sees only what is valid: a half-written theme, or a choice of one that is not there
        let mut doc = Map::new();
        doc.insert("custom_themes".into(), json!({"good": mine(), "bad": {"base": "tui", "colors": {"bg": "#12"}}, "tui": mine(), "three": 3}));
        doc.insert("custom_theme".into(), json!("bad"));
        let v = view(&doc);
        assert_eq!(v["custom_themes"], json!({"good": mine()}));
        assert_eq!(v["custom_theme"], Value::Null);
        doc.insert("custom_theme".into(), json!("good"));
        assert_eq!(view(&doc)["custom_theme"], json!("good"));
        doc.insert("custom_themes".into(), json!("nonsense"));
        assert_eq!(view(&doc)["custom_themes"], json!({}));
    }

    #[test]
    fn defaults_and_a_bad_file() {
        assert_eq!(view(&Map::new()), json!({"theme": null, "account": "", "reconnect": true, "motion": true, "tell_dot": true, "custom_theme": null, "custom_themes": {}, "look": null, "scheme": null, "d2_color": "red"}));
        let d = scratch("bad");
        let f = d.join("rpc-tui").join("config.json");
        assert!(load(&f).is_empty());
        assert_eq!(stamp(&f), "none");
        std::fs::create_dir_all(f.parent().unwrap()).unwrap();
        std::fs::write(&f, b"[1, 2]").unwrap();
        assert!(load(&f).is_empty());
        std::fs::write(&f, br#"{"theme": "nope", "account": "../x", "motion": 1}"#).unwrap();
        assert_eq!(view(&load(&f)), json!({"theme": null, "account": "", "reconnect": true, "motion": true, "tell_dot": true, "custom_theme": null, "custom_themes": {}, "look": null, "scheme": null, "d2_color": "red"}));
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
