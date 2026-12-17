//! Updates: `t3-browser-use update`, and the check the native host makes once a day.
//!
//! Asks GitHub for the latest release, downloads the program for this computer, compares it with
//! the SHA-256 GitHub lists for that file and runs its `setup`. Chrome then starts the new program
//! and the extension reloads itself (see `host`). `curl` and `tar` come with every system this
//! runs on, so there is no TLS code in here.
//!
//! In the home folder: `no-auto-update` (exists: the user switched it off) and `last-update-check`
//! (what came out; its age says when the next check is due).

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::config;

const LATEST: &str = "https://api.github.com/repos/edgar-kessler/t3-browser-use/releases/latest";
const DAY: Duration = Duration::from_secs(24 * 3600);

fn off_file() -> PathBuf {
    config::home().join("no-auto-update")
}

fn check_file() -> PathBuf {
    config::home().join("last-update-check")
}

pub fn automatic() -> bool {
    !off_file().exists()
}

pub fn set_automatic(on: bool) -> std::io::Result<()> {
    if !on {
        return std::fs::write(off_file(), "");
    }
    match std::fs::remove_file(off_file()) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

/// What the last check said, for `doctor`.
pub fn last_result() -> Option<String> {
    std::fs::read_to_string(check_file()).ok().map(|t| t.trim().to_string()).filter(|t| !t.is_empty())
}

pub fn note(text: &str) {
    let _ = std::fs::write(check_file(), format!("{text}\n"));
}

/// Is the daily check due? Not right after `setup`, which leaves a fresh file behind.
pub fn due() -> bool {
    let age = std::fs::metadata(check_file()).and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok());
    automatic() && age.is_none_or(|a| a > DAY)
}

/// "v0.2.1" → (0, 2, 1)
fn version(text: &str) -> Option<(u32, u32, u32)> {
    let mut parts = text.trim().trim_start_matches('v').split('.').map(|p| p.parse::<u32>().ok());
    let v = (parts.next()??, parts.next()??, parts.next()??);
    parts.next().is_none().then_some(v)
}

fn asset_name() -> Option<String> {
    let system = match std::env::consts::OS {
        "macos" => "apple-darwin.tar.gz",
        "linux" => "unknown-linux-gnu.tar.gz",
        "windows" => "pc-windows-msvc.zip",
        _ => return None,
    };
    Some(format!("t3-browser-use-{}-{system}", std::env::consts::ARCH))
}

struct Release {
    version: String,
    url: String,
    sha256: String,
}

/// The release to install: `None` when there is nothing newer than `current`.
fn pick(release: &Value, asset: &str, current: &str) -> Result<Option<Release>, String> {
    let tag = release["tag_name"].as_str().ok_or("GitHub's answer names no version")?;
    let latest = version(tag).ok_or_else(|| format!("{tag} is not a version"))?;
    if Some(latest) <= version(current) {
        return Ok(None);
    }
    let file = release["assets"]
        .as_array()
        .and_then(|a| a.iter().find(|f| f["name"] == asset))
        .ok_or_else(|| format!("{tag} has no {asset} (yet)"))?;
    let url = file["browser_download_url"].as_str().filter(|u| u.starts_with("https://github.com/")).ok_or("no download address")?;
    let sha256 = file["digest"].as_str().and_then(|d| d.strip_prefix("sha256:")).ok_or("no checksum for the download")?;
    Ok(Some(Release { version: tag.trim_start_matches('v').into(), url: url.into(), sha256: sha256.to_ascii_lowercase() }))
}

fn run(cmd: &mut Command) -> Result<Vec<u8>, String> {
    let name = cmd.get_program().to_string_lossy().into_owned();
    let out = cmd.stdin(Stdio::null()).output().map_err(|e| format!("{name}: {e}"))?;
    if out.status.success() { Ok(out.stdout) } else { Err(format!("{name}: {}", String::from_utf8_lossy(&out.stderr).trim())) }
}

fn curl(url: &str, seconds: &str) -> Command {
    let mut c = Command::new("curl");
    // Only https, also after a redirect.
    c.args(["-fsSL", "--proto", "=https", "--proto-redir", "=https", "--max-time", seconds, url]);
    c
}

fn install(r: &Release, dir: &Path) -> Result<(), String> {
    let pack = dir.join("download");
    run(curl(&r.url, "300").arg("-o").arg(&pack))?;
    let bytes = std::fs::read(&pack).map_err(|e| e.to_string())?;
    let sum: String = Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect();
    if sum != r.sha256 {
        return Err(format!("the download is damaged (checksum {sum}, expected {})", r.sha256));
    }
    // Windows: its own tar reads zip files, one that came with Git does not.
    let tar = match std::env::var_os("SystemRoot") {
        Some(root) if cfg!(windows) => PathBuf::from(root).join("System32").join("tar.exe"),
        _ => "tar".into(),
    };
    run(Command::new(tar).arg("-xf").arg(&pack).arg("-C").arg(dir))?;
    run(Command::new(dir.join(config::installed_binary().file_name().unwrap_or_default())).arg("setup"))?;
    Ok(())
}

/// Install the latest release if it is newer. Returns what happened, for people.
pub fn update() -> Result<String, String> {
    let current = env!("CARGO_PKG_VERSION");
    // Before the check, so that a failure is not tried again every 20 seconds.
    note("checking");
    let result = (|| {
        let asset = asset_name().ok_or("there is no ready-made program for this system")?;
        let answer = run(curl(LATEST, "30").args(["-H", "Accept: application/vnd.github+json"]))?;
        let release: Value = serde_json::from_slice(&answer).map_err(|e| format!("GitHub's answer: {e}"))?;
        let Some(r) = pick(&release, &asset, current)? else { return Ok(format!("{current} is the latest version")) };
        let dir = config::home().join(format!("update-{}", config::random_hex(4)));
        std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        let done = install(&r, &dir);
        let _ = std::fs::remove_dir_all(&dir);
        done.map(|()| format!("updated from {current} to {}", r.version))
    })();
    note(match &result {
        Ok(text) => text,
        Err(e) => e,
    });
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn versions() {
        assert_eq!(version("v0.2.10"), Some((0, 2, 10)));
        assert!(version("0.2.10") > version("0.2.9"));
        assert_eq!(version("v1.0.0-beta"), None);
        assert_eq!(version("1.2"), None);
    }

    #[test]
    fn picks_only_newer_releases_with_a_checksum() {
        let release = |tag: &str, digest: Value, url: &str| json!({"tag_name": tag, "assets": [{"name": "x", "digest": digest, "browser_download_url": url}]});
        let (sum, url) = (json!("sha256:AB"), "https://github.com/x");
        assert!(pick(&release("v0.2.0", sum.clone(), url), "x", "0.2.0").unwrap().is_none());
        assert!(pick(&release("v0.1.9", sum.clone(), url), "x", "0.2.0").unwrap().is_none());
        let r = pick(&release("v0.3.0", sum.clone(), url), "x", "0.2.0").unwrap().unwrap();
        assert_eq!((r.version.as_str(), r.sha256.as_str()), ("0.3.0", "ab"));
        assert!(pick(&release("v0.3.0", Value::Null, url), "x", "0.2.0").is_err());
        assert!(pick(&release("v0.3.0", sum.clone(), "https://example.com/x"), "x", "0.2.0").is_err());
        assert!(pick(&release("v0.3.0", sum, url), "y", "0.2.0").is_err());
    }
}
