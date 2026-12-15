//! Building an RPCortex image for the Image tab, on this computer: the same jobs as the
//! build API of `rpc web --build-source` (rpctool/buildapi.py), with the same checks.
//!
//! The page never names a folder or a command. The checkout is chosen only in this app's
//! own folder picker (image_build_pick_source) and kept in the settings file as
//! `build_source`, which the page cannot write (config::merge refuses the key). A job is a
//! board and two lists of feature names, each checked against that checkout's own
//! tools/features.py for that board; the build is `tools/release.py image <board> --with
//! a,b --without c` from an argument list, never a shell, one at a time. It needs the ARM
//! toolchain and the pico-sdk on this computer, as a build from a terminal does.

use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use serde_json::{json, Value};
use tauri::ipc::Response;
use tauri_plugin_dialog::DialogExt;

use crate::config;

/// The feature table of a checkout, read by its own Python; rpctool/buildapi.py runs the
/// same line, and a test there keeps the two the same.
const FEATURES_PY: &str = r#"import json,sys;sys.path.insert(0,"tools");import features as F;print(json.dumps({"boards":list(F.ALL_BOARDS),"features":[{"name":f.name,"boards":list(f.boards),"aliases":list(f.aliases)} for f in F.FEATURES]}))"#;

const KEY: &str = "build_source";
const MAX_NAMES: usize = 32;
const MAX_LINES: usize = 50_000;
const KEEP_JOBS: usize = 8;
/// What the image command may hand the page: a firmware image is a few MB at most.
const IMAGE_MAX: u64 = 64 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq)]
pub struct Table {
    pub boards: Vec<String>,
    /// (name, boards, aliases), in the table's order.
    pub features: Vec<(String, Vec<String>, Vec<String>)>,
}

impl Table {
    pub fn parse(text: &str) -> Result<Table, String> {
        let v: Value = serde_json::from_str(text.trim()).map_err(|e| format!("tools/features.py said something else: {e}"))?;
        let strs = |v: &Value| -> Vec<String> {
            v.as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default()
        };
        let boards = strs(&v["boards"]);
        let features = v["features"]
            .as_array()
            .ok_or("tools/features.py listed no features")?
            .iter()
            .filter_map(|f| Some((f["name"].as_str()?.to_string(), strs(&f["boards"]), strs(&f["aliases"]))))
            .collect();
        Ok(Table { boards, features })
    }

    fn for_board(&self, board: &str) -> Vec<String> {
        self.features.iter().filter(|f| f.1.iter().any(|b| b == board)).map(|f| f.0.clone()).collect()
    }
}

fn name_ok(n: &str) -> bool {
    !n.is_empty() && n.len() <= 32 && n.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_' || c == b'-')
}

/// (with, without) in the features' own names, or why not: buildapi.validate.
pub fn validate(t: &Table, board: &str, with: &[String], without: &[String]) -> Result<(Vec<String>, Vec<String>), String> {
    if !t.boards.iter().any(|b| b == board) {
        return Err(format!("board: one of {}.", t.boards.join(", ")));
    }
    let mut names: HashMap<&str, &str> = HashMap::new();
    for (f, boards, aliases) in &t.features {
        if boards.iter().any(|b| b == board) {
            names.insert(f, f);
            for a in aliases {
                names.insert(a, f);
            }
        }
    }
    let mut out: [Vec<String>; 2] = [vec![], vec![]];
    for (i, (key, list)) in [("with", with), ("without", without)].into_iter().enumerate() {
        if list.len() > MAX_NAMES {
            return Err(format!("{key}: a list of at most {MAX_NAMES} feature names."));
        }
        for n in list {
            let Some(f) = names.get(n.as_str()).filter(|_| name_ok(n)) else {
                let shown: String = n.chars().take(32).collect();
                return Err(format!("{key}: {shown:?} is not a feature a {board} can be built with. Its features: {}.", t.for_board(board).join(", ")));
            };
            if !out[i].iter().any(|x| x == f) {
                out[i].push(f.to_string());
            }
        }
    }
    let both: Vec<&String> = out[0].iter().filter(|n| out[1].contains(n)).collect();
    if !both.is_empty() {
        return Err(format!("{} is asked for both with and without.", both.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(", ")));
    }
    let [w, wo] = out;
    Ok((w, wo))
}

/// The image a build made, from its output: the first out/....uf2, else out/....bin.
pub fn built_image(lines: &[String]) -> Option<String> {
    let found: Vec<String> = lines
        .iter()
        .filter_map(|l| {
            let w = l.trim().split_whitespace().next()?;
            ((w.starts_with("out/") || w.starts_with("out\\")) && (w.ends_with(".uf2") || w.ends_with(".bin"))).then(|| w.to_string())
        })
        .collect();
    found.iter().find(|f| f.ends_with(".uf2")).or(found.first()).cloned()
}

/// Whether `dir` is a checkout: tools/release.py and tools/features.py.
pub fn is_checkout(dir: &Path) -> bool {
    ["release.py", "features.py"].iter().all(|f| dir.join("tools").join(f).is_file())
}

/// The argument list of one build.
pub fn command(python: &str, src: &Path, board: &str, w: &[String], wo: &[String]) -> Vec<String> {
    let mut c = vec![python.to_string(), src.join("tools").join("release.py").display().to_string(), "image".into(), board.into()];
    if !w.is_empty() {
        c.extend(["--with".into(), w.join(",")]);
    }
    if !wo.is_empty() {
        c.extend(["--without".into(), wo.join(",")]);
    }
    c
}

fn python() -> String {
    for p in ["python3", "python"] {
        if Command::new(p).arg("--version").stdout(Stdio::null()).stderr(Stdio::null()).status().is_ok_and(|s| s.success()) {
            return p.into();
        }
    }
    "python3".into()
}

struct Job {
    id: String,
    board: String,
    with: Vec<String>,
    without: Vec<String>,
    state: &'static str,
    lines: Vec<String>,
    dropped: usize,
    image: Option<PathBuf>,
    started: Instant,
    ended: Option<Instant>,
}

impl Job {
    fn view(&self, from: usize) -> Value {
        let start = from.saturating_sub(self.dropped).min(self.lines.len());
        let image = self.image.as_ref().map(|p| {
            json!({"name": p.file_name().map(|n| n.to_string_lossy().to_string()), "size": std::fs::metadata(p).ok().map(|m| m.len())})
        });
        json!({
            "id": self.id, "board": self.board, "with": self.with, "without": self.without,
            "state": self.state, "lines": &self.lines[start..], "next": self.dropped + self.lines.len(),
            "image": image,
            "seconds": (self.ended.unwrap_or_else(Instant::now) - self.started).as_secs_f64(),
        })
    }

    fn push(&mut self, line: String) {
        self.lines.push(line);
        if self.lines.len() > MAX_LINES {
            let cut = self.lines.len() - MAX_LINES;
            self.lines.drain(..cut);
            self.dropped += cut;
        }
    }
}

#[derive(Default)]
struct Inner {
    jobs: HashMap<String, Arc<Mutex<Job>>>,
    order: Vec<String>,
    current: Option<Arc<Mutex<Job>>>,
    /// The table, read once per checkout.
    table: Option<(PathBuf, Table)>,
}

/// The app's build state.
#[derive(Default)]
pub struct Builds(Mutex<Inner>);

fn source(settings: &config::Settings) -> Option<PathBuf> {
    let p = PathBuf::from(settings.read_key(KEY)?.as_str()?);
    is_checkout(&p).then_some(p)
}

fn table_of(b: &Builds, src: &Path) -> Result<Table, String> {
    if let Some((p, t)) = &b.0.lock().unwrap_or_else(|e| e.into_inner()).table {
        if p == src {
            return Ok(t.clone());
        }
    }
    let out = Command::new(python())
        .args(["-I", "-B", "-c", FEATURES_PY])
        .current_dir(src)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("could not run Python for tools/features.py: {e}"))?;
    if !out.status.success() {
        let e = String::from_utf8_lossy(&out.stderr);
        return Err(format!("could not read tools/features.py: {}", e.trim()));
    }
    let t = Table::parse(&String::from_utf8_lossy(&out.stdout))?;
    b.0.lock().unwrap_or_else(|e| e.into_inner()).table = Some((src.to_path_buf(), t.clone()));
    Ok(t)
}

fn running(b: &Builds) -> Option<String> {
    let g = b.0.lock().unwrap_or_else(|e| e.into_inner());
    let j = g.current.as_ref()?.lock().unwrap_or_else(|e| e.into_inner());
    (j.state == "running").then(|| j.id.clone())
}

/// The checkout chosen, and what can be built from it: what the page shows before a build.
#[tauri::command]
pub async fn image_build_info(builds: tauri::State<'_, Builds>, settings: tauri::State<'_, config::Settings>) -> Result<Value, String> {
    let Some(src) = source(&settings) else {
        return Ok(json!({"api": 1, "source": null, "boards": {}, "running": null}));
    };
    let t = table_of(&builds, &src)?;
    let boards: serde_json::Map<String, Value> = t.boards.iter().map(|b| (b.clone(), json!(t.for_board(b)))).collect();
    Ok(json!({"api": 1, "source": src.display().to_string(), "boards": boards, "running": running(&builds)}))
}

/// Choose the checkout in the system's folder picker. Ok(None) when the picker is closed.
#[tauri::command]
pub async fn image_build_pick_source(app: tauri::AppHandle, builds: tauri::State<'_, Builds>, settings: tauri::State<'_, config::Settings>) -> Result<Option<String>, String> {
    let Some(dir) = app.dialog().file().set_title("The RPCortex checkout to build images from").blocking_pick_folder() else {
        return Ok(None);
    };
    let dir = dir.into_path().map_err(|e| e.to_string())?;
    if !is_checkout(&dir) {
        return Err(format!("{} is not a checkout of the RPCortex repository: it has no tools/release.py and tools/features.py.", dir.display()));
    }
    table_of(&builds, &dir)?;
    settings.write_key(KEY, json!(dir.display().to_string()))?;
    Ok(Some(dir.display().to_string()))
}

/// Start a build: Ok(id), or why not (another build running, a name that is not a feature).
#[tauri::command]
pub async fn image_build_start(
    builds: tauri::State<'_, Builds>,
    settings: tauri::State<'_, config::Settings>,
    board: String,
    with: Vec<String>,
    without: Vec<String>,
) -> Result<Value, String> {
    let src = source(&settings).ok_or("No checkout to build from: choose one first.")?;
    let t = table_of(&builds, &src)?;
    let (w, wo) = validate(&t, &board, &with, &without)?;
    let job = {
        let mut g = builds.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(c) = &g.current {
            let c = c.lock().unwrap_or_else(|e| e.into_inner());
            if c.state == "running" {
                return Err(format!("Another build is running (job {}); one at a time.", c.id));
            }
        }
        let id = format!("{:012x}", rand::random::<u64>() & 0xffff_ffff_ffff);
        let job = Arc::new(Mutex::new(Job {
            id: id.clone(), board: board.clone(), with: w.clone(), without: wo.clone(), state: "running",
            lines: vec![], dropped: 0, image: None, started: Instant::now(), ended: None,
        }));
        g.jobs.insert(id.clone(), job.clone());
        g.order.push(id);
        while g.order.len() > KEEP_JOBS {
            let old = g.order.remove(0);
            g.jobs.remove(&old);
        }
        g.current = Some(job.clone());
        job
    };
    let id = job.lock().unwrap_or_else(|e| e.into_inner()).id.clone();
    let cmd = command(&python(), &src, &board, &w, &wo);
    std::thread::spawn(move || run(job, cmd, src));
    Ok(json!({"id": id}))
}

fn run(job: Arc<Mutex<Job>>, cmd: Vec<String>, src: PathBuf) {
    let say = |l: String| job.lock().unwrap_or_else(|e| e.into_inner()).push(l);
    say(format!("$ tools/release.py {}", cmd[2..].join(" ")));
    let child = Command::new(&cmd[0]).args(&cmd[1..]).current_dir(&src).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn();
    let (state, line) = match child {
        Err(e) => ("failed", format!("The build could not run: {e}")),
        Ok(mut c) => {
            let all = Arc::new(Mutex::new(Vec::<String>::new()));
            let mut readers = vec![];
            let out = c.stdout.take().map(|s| Box::new(s) as Box<dyn std::io::Read + Send>);
            let err = c.stderr.take().map(|s| Box::new(s) as Box<dyn std::io::Read + Send>);
            for s in [out, err].into_iter().flatten() {
                let (job, all) = (job.clone(), all.clone());
                readers.push(std::thread::spawn(move || {
                    for l in BufReader::new(s).lines().map_while(Result::ok) {
                        all.lock().unwrap_or_else(|e| e.into_inner()).push(l.clone());
                        job.lock().unwrap_or_else(|e| e.into_inner()).push(l);
                    }
                }));
            }
            for r in readers {
                let _ = r.join();
            }
            let rc = c.wait().map(|s| s.code().unwrap_or(-1)).unwrap_or(-1);
            let lines = all.lock().unwrap_or_else(|e| e.into_inner()).clone();
            let out_dir = src.join("out").canonicalize().ok();
            let path = built_image(&lines).and_then(|r| src.join(r).canonicalize().ok());
            match (rc, path, out_dir) {
                (0, Some(p), Some(o)) if p.starts_with(&o) && p.is_file() => {
                    let size = std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
                    let name = p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
                    job.lock().unwrap_or_else(|e| e.into_inner()).image = Some(p);
                    ("done", format!("Built {name} ({size} bytes)."))
                }
                _ => ("failed", format!("The build did not make an image (exit status {rc}).")),
            }
        }
    };
    let mut j = job.lock().unwrap_or_else(|e| e.into_inner());
    j.push(line);
    j.state = state;
    j.ended = Some(Instant::now());
}

fn job(builds: &Builds, id: &str) -> Result<Arc<Mutex<Job>>, String> {
    builds.0.lock().unwrap_or_else(|e| e.into_inner()).jobs.get(id).cloned().ok_or_else(|| format!("No build {id}."))
}

/// A job: its state, its log from line `from`, and the image once there is one.
#[tauri::command]
pub async fn image_build_poll(builds: tauri::State<'_, Builds>, id: String, from: usize) -> Result<Value, String> {
    let j = job(&builds, &id)?;
    let v = j.lock().unwrap_or_else(|e| e.into_inner()).view(from);
    Ok(v)
}

/// The finished image's bytes.
#[tauri::command]
pub async fn image_build_image(builds: tauri::State<'_, Builds>, id: String) -> Result<Response, String> {
    let j = job(&builds, &id)?;
    let path = {
        let j = j.lock().unwrap_or_else(|e| e.into_inner());
        if j.state != "done" {
            return Err(format!("Build {id} has no image ({}).", j.state));
        }
        j.image.clone().ok_or("no image")?
    };
    if std::fs::metadata(&path).map(|m| m.len()).unwrap_or(u64::MAX) > IMAGE_MAX {
        return Err("too large for an image".into());
    }
    std::fs::read(&path).map(Response::new).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn table() -> Table {
        Table::parse(r#"{"boards": ["pico2_w", "pico2"], "features": [
            {"name": "wifi", "boards": ["pico2_w"], "aliases": ["wi-fi"]},
            {"name": "sd", "boards": ["pico2_w", "pico2"], "aliases": ["microsd"]},
            {"name": "drivers", "boards": ["pico2_w", "pico2"], "aliases": []}]}"#).unwrap()
    }

    fn v(s: &[&str]) -> Vec<String> {
        s.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn names_from_the_table_only() {
        let t = table();
        assert_eq!(validate(&t, "pico2", &[], &v(&["microsd"])), Ok((vec![], v(&["sd"]))));
        assert_eq!(validate(&t, "pico2_w", &v(&["drivers"]), &v(&["wi-fi", "wifi"])), Ok((v(&["drivers"]), v(&["wifi"]))));
        for (board, w, wo) in [
            ("pico3", vec![], vec![]),
            ("../pico2", vec![], vec![]),
            ("pico2", v(&["wifi"]), vec![]),
            ("pico2", vec![], v(&["sd; rm -rf ~"])),
            ("pico2", vec![], v(&["$(reboot)"])),
            ("pico2", vec![], v(&["--help"])),
            ("pico2", vec![], v(&["sd,drivers"])),
            ("pico2", vec![], v(&["SD"])),
            ("pico2", v(&["sd"]), v(&["microsd"])),
            ("pico2", vec![], vec!["sd".to_string(); 40]),
        ] {
            assert!(validate(&t, board, &w, &wo).is_err(), "{board} {w:?} {wo:?}");
        }
    }

    #[test]
    fn the_image_out_of_the_output() {
        let l = v(&["Building: ./build.sh pico2 --without sd", "  out/rpcortex-v2-pico2-nosd.bin  1 KB", "  out/rpcortex-v2-pico2-nosd.uf2  2 KB  sha256 01"]);
        assert_eq!(built_image(&l).as_deref(), Some("out/rpcortex-v2-pico2-nosd.uf2"));
        assert_eq!(built_image(&v(&["nothing"])), None);
    }

    #[test]
    fn a_build_is_an_argument_list() {
        let c = command("python3", Path::new("/src"), "pico2", &[], &v(&["sd"]));
        assert_eq!(c[2..], v(&["image", "pico2", "--without", "sd"])[..]);
        assert!(c[1].ends_with("release.py"));
    }

    #[test]
    fn a_job_hands_out_only_what_is_new() {
        let mut j = Job { id: "a".into(), board: "pico2".into(), with: vec![], without: vec![], state: "running", lines: vec![], dropped: 0, image: None, started: Instant::now(), ended: None };
        j.push("one".into());
        j.push("two".into());
        assert_eq!(j.view(1)["lines"], json!(["two"]));
        assert_eq!(j.view(2)["next"], json!(2));
        assert_eq!(j.view(99)["lines"], json!([]));
    }
}
