//! A Pico in BOOTSEL, found and written to.
//!
//! A Pico in BOOTSEL is not a serial port: the boot ROM shows a small drive (named RPI-RP2 on
//! an RP2040, RP2350 on an RP2350) holding `INFO_UF2.TXT`, and takes a `.uf2` copied onto it.
//! The page cannot see a drive, so this finds the ones the system has mounted and the page
//! offers the image for what it finds.
//!
//! The page may write to a drive only after this module has found it itself, and only a
//! `.uf2` under a name of this module's choosing, so it cannot be made to write anywhere else.
//!
//! DEVICE-UNCONFIRMED: where each system mounts the drive is taken from how desktops do it
//! (udisks under /media and /run/media on Linux, /Volumes on macOS, a drive letter on Windows);
//! the tests use folders built the same way, and no board was attached when this was written.

use std::fs;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::ipc::{InvokeBody, Request};

/// The file the boot ROM puts in the drive's root; its presence is what makes a folder a
/// BOOTSEL drive.
const INFO: &str = "INFO_UF2.TXT";
/// It is a few hundred bytes; a bigger file is not the boot ROM's.
const INFO_MAX: u64 = 4096;
/// The largest image written. A release's .uf2 is a little over twice its flash image.
const UF2_MAX: usize = 16 * 1024 * 1024;
/// How the image is named on the drive. The boot ROM takes the blocks whatever the file is
/// called, and the drive vanishes once it has them.
const UF2_NAME: &str = "rpcortex.uf2";

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Drive {
    pub path: String,
    pub chip: String,
}

/// The chip from INFO_UF2.TXT: `Board-ID: RPI-RP2` on an RP2040, `Board-ID: RP2350` on an RP2350.
pub fn chip_of(info: &str) -> Option<&'static str> {
    let id = info.lines().find_map(|l| {
        let (k, v) = l.split_once(':')?;
        k.trim().eq_ignore_ascii_case("board-id").then(|| v.trim().to_ascii_uppercase())
    })?;
    if id.contains("RP2350") {
        Some("RP2350")
    } else if id.contains("RPI-RP2") || id.contains("RP2040") {
        Some("RP2040")
    } else {
        None
    }
}

fn read_info(dir: &Path) -> Option<String> {
    let f = fs::File::open(dir.join(INFO)).ok()?;
    let mut s = String::new();
    f.take(INFO_MAX).read_to_string(&mut s).ok()?;
    Some(s)
}

fn drive_at(dir: &Path) -> Option<Drive> {
    let chip = chip_of(&read_info(dir)?)?;
    Some(Drive { path: dir.display().to_string(), chip: chip.into() })
}

fn children(dir: &Path) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = fs::read_dir(dir)
        .map(|r| r.filter_map(|e| e.ok()).map(|e| e.path()).filter(|p| p.is_dir()).collect())
        .unwrap_or_default();
    v.sort();
    v
}

/// The BOOTSEL drives under `bases`: a base's folders, and (as udisks mounts them, one folder
/// per user) those folders' folders. Not deeper, so a scan stays cheap and never walks a disk.
pub fn drives_under(bases: &[PathBuf]) -> Vec<Drive> {
    let mut out = Vec::new();
    for base in bases {
        for a in children(base) {
            if let Some(d) = drive_at(&a) {
                out.push(d);
                continue;
            }
            for b in children(&a) {
                if let Some(d) = drive_at(&b) {
                    out.push(d);
                }
            }
        }
    }
    out
}

/// Where this system mounts removable drives.
fn bases() -> Vec<PathBuf> {
    if cfg!(target_os = "windows") {
        // A drive letter is the root itself, not a folder under something.
        return Vec::new();
    }
    if cfg!(target_os = "macos") {
        return vec![PathBuf::from("/Volumes")];
    }
    ["/run/media", "/media", "/mnt"].iter().map(PathBuf::from).collect()
}

/// Every BOOTSEL drive mounted now.
pub fn find() -> Vec<Drive> {
    let mut out = drives_under(&bases());
    if cfg!(target_os = "windows") {
        for letter in b'A'..=b'Z' {
            let root = PathBuf::from(format!("{}:\\", letter as char));
            if let Some(d) = drive_at(&root) {
                out.push(d);
            }
        }
    }
    out
}

/// Copy `data` onto the drive `path` names, if it is one of `drives`. Returns whether the
/// drive was already gone when the write ended: the boot ROM restarts the board as soon as it has
/// the last block, so an error from a drive that vanished is what success looks like.
pub fn write_to(drives: &[Drive], path: &str, data: &[u8]) -> Result<bool, String> {
    if data.is_empty() || data.len() > UF2_MAX {
        return Err("that is not a .uf2 this size".into());
    }
    // A .uf2 is blocks of 512 bytes, each starting with the magic numbers.
    if data.len() % 512 != 0 || data[0..4] != [0x55, 0x46, 0x32, 0x0a] {
        return Err("that is not a .uf2 file".into());
    }
    let drive = drives.iter().find(|d| d.path == path).ok_or("that is not a BOOTSEL drive")?;
    let dir = PathBuf::from(&drive.path);
    match fs::write(dir.join(UF2_NAME), data) {
        Ok(()) => Ok(false),
        Err(e) if matches!(e.kind(), ErrorKind::NotFound) || !dir.join(INFO).exists() => Ok(true),
        Err(e) => Err(format!("could not write to the drive: {e}")),
    }
}

/// `async`: scanning mounts can block on a drive that is waking up, and a plain command runs on
/// the thread that draws the window.
#[tauri::command(async)]
pub fn bootsel_drives() -> Vec<Drive> {
    find()
}

/// The page sends the image as the body and names the drive in `x-drive`.
#[tauri::command(async)]
pub fn bootsel_write(request: Request<'_>) -> Result<bool, String> {
    let data = match request.body() {
        InvokeBody::Raw(b) => b.clone(),
        _ => return Err("expected the file's bytes".into()),
    };
    let path = request
        .headers()
        .get("x-drive")
        .and_then(|v| v.to_str().ok())
        .map(crate::serial::percent_decode)
        .unwrap_or_default();
    write_to(&find(), &path, &data)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("rpc-studio-bootsel-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn drive(dir: &Path, id: &str) {
        fs::create_dir_all(dir).unwrap();
        fs::write(
            dir.join(INFO),
            format!("UF2 Bootloader v3.0\r\nModel: Raspberry Pi {id}\r\nBoard-ID: {id}\r\n"),
        )
        .unwrap();
    }

    fn uf2(blocks: usize) -> Vec<u8> {
        let mut v = vec![0u8; 512 * blocks];
        for b in v.chunks_mut(512) {
            b[0..4].copy_from_slice(&[0x55, 0x46, 0x32, 0x0a]);
        }
        v
    }

    #[test]
    fn the_chip_is_read_from_the_boot_roms_own_file() {
        assert_eq!(chip_of("UF2 Bootloader v3.0\r\nModel: Raspberry Pi RP2\r\nBoard-ID: RPI-RP2\r\n"), Some("RP2040"));
        assert_eq!(chip_of("Model: Raspberry Pi RP2350\nBoard-ID: RP2350\n"), Some("RP2350"));
        assert_eq!(chip_of("board-id : rp2350"), Some("RP2350"));
        // a drive that is not a Pico's, and a file that says nothing
        assert_eq!(chip_of("Board-ID: ESP32S3-UF2"), None);
        assert_eq!(chip_of("Model: Raspberry Pi RP2350\n"), None, "the model line is not the id");
        assert_eq!(chip_of(""), None);
    }

    #[test]
    fn drives_are_found_the_way_desktops_mount_them() {
        let root = tmp("find");
        drive(&root.join("run-media/someone/RPI-RP2"), "RPI-RP2");
        drive(&root.join("run-media/someone/RP2350"), "RP2350");
        drive(&root.join("media/RP2350"), "RP2350");
        // not drives: a folder with no INFO file, a drive of something else, one too deep
        fs::create_dir_all(root.join("run-media/someone/USBSTICK")).unwrap();
        drive(&root.join("run-media/someone/ESP"), "ESP32S3-UF2");
        drive(&root.join("run-media/a/b/c/RP2350"), "RP2350");
        let found = drives_under(&[root.join("run-media"), root.join("media"), root.join("missing")]);
        let names: Vec<(String, String)> = found
            .iter()
            .map(|d| (Path::new(&d.path).file_name().unwrap().to_string_lossy().into(), d.chip.clone()))
            .collect();
        assert_eq!(
            names,
            vec![
                ("RP2350".to_string(), "RP2350".to_string()),
                ("RPI-RP2".to_string(), "RP2040".to_string()),
                ("RP2350".to_string(), "RP2350".to_string()),
            ]
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_huge_or_unreadable_info_file_is_not_a_drive() {
        let root = tmp("big");
        let d = root.join("RP2350");
        fs::create_dir_all(&d).unwrap();
        let mut big = String::from("Board-ID: RP2350\n");
        big.push_str(&"x".repeat(10_000));
        fs::write(d.join(INFO), &big).unwrap();
        // still read, but only its start: the id is in the first line
        assert_eq!(drives_under(&[root.clone()]).len(), 1);
        fs::write(d.join(INFO), [0xff, 0xfe, 0xfd]).unwrap();
        assert!(drives_under(&[root.clone()]).is_empty(), "not text");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn an_image_is_written_only_to_a_drive_this_module_found() {
        let root = tmp("write");
        drive(&root.join("RP2350"), "RP2350");
        let drives = drives_under(&[root.clone()]);
        let img = uf2(3);
        assert_eq!(write_to(&drives, &drives[0].path, &img), Ok(false));
        assert_eq!(fs::read(root.join("RP2350").join(UF2_NAME)).unwrap(), img);
        // a path the page made up, one that only looks like a drive, and the home of a file
        let elsewhere = root.join("elsewhere");
        fs::create_dir_all(&elsewhere).unwrap();
        for p in [elsewhere.to_str().unwrap(), "/etc", "", "../RP2350"] {
            assert!(write_to(&drives, p, &img).is_err(), "{p}");
        }
        assert!(!elsewhere.join(UF2_NAME).exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn only_a_uf2_is_written() {
        let root = tmp("shape");
        drive(&root.join("RP2350"), "RP2350");
        let drives = drives_under(&[root.clone()]);
        let p = &drives[0].path;
        assert!(write_to(&drives, p, &[]).is_err());
        assert!(write_to(&drives, p, &vec![0u8; 512]).is_err(), "no magic");
        assert!(write_to(&drives, p, &uf2(1)[..500]).is_err(), "not whole blocks");
        assert!(write_to(&drives, p, &vec![0x55u8; UF2_MAX + 512]).is_err(), "too big");
        assert!(!root.join("RP2350").join(UF2_NAME).exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_drive_that_vanishes_as_the_board_restarts_is_a_success() {
        let root = tmp("gone");
        drive(&root.join("RP2350"), "RP2350");
        let drives = drives_under(&[root.clone()]);
        // the drive is unmounted between the scan and the write: the folder is gone
        fs::remove_dir_all(root.join("RP2350")).unwrap();
        assert_eq!(write_to(&drives, &drives[0].path, &uf2(1)), Ok(true));
        let _ = fs::remove_dir_all(&root);
    }
}
