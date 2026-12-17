//! Where things live, which port, and the pairing token.
//!
//! Everything is in `~/.t3-browser-use/` (or `$T3_BROWSER_USE_HOME`): `token` (pairing token,
//! readable only by the user), optionally `port`, plus `bin/`, `extension/` and `skill/`,
//! written by `setup`.

use std::path::PathBuf;

pub const NAME: &str = "t3-browser-use";
pub const TITLE: &str = "T3 Browser Use";

/// Fixed port on 127.0.0.1. The native host knows it; manual pairing can change it.
pub const DEFAULT_PORT: u16 = 47911;

/// Name of the native messaging host (lowercase letters, digits, underscores and dots only).
pub const HOST_NAME: &str = "dev.t3_browser_use.host";

/// Extension ids that may start the native host: the unpacked extension from this repository
/// (its id is fixed by `key` in the manifest). Add the Chrome Web Store id here once published.
pub const EXTENSION_IDS: &[&str] = &["okfajkmmgbfbjhcogcghflommladllcf"];

#[derive(Clone, Debug)]
pub struct Config {
    pub port: u16,
    pub token: String,
}

impl Config {
    /// From the environment and the token file (creates the token the first time).
    pub fn load() -> std::io::Result<Config> {
        Ok(Config { port: port(), token: token(false)? })
    }

    pub fn addr(&self) -> String {
        format!("127.0.0.1:{}", self.port)
    }
}

/// The port: `T3_BROWSER_USE_PORT`, else the `port` file in the home folder (written by
/// `setup --port`, so that Chrome's native host and the agents agree), else the default.
pub fn port() -> u16 {
    if let Some(p) = std::env::var("T3_BROWSER_USE_PORT").ok().and_then(|p| p.trim().parse().ok()) {
        return p;
    }
    std::fs::read_to_string(home().join("port")).ok().and_then(|p| p.trim().parse().ok()).unwrap_or(DEFAULT_PORT)
}

/// The user's home directory.
pub fn user_home() -> PathBuf {
    let user = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).unwrap_or_else(|| ".".into());
    PathBuf::from(user)
}

pub fn home() -> PathBuf {
    if let Some(h) = std::env::var_os("T3_BROWSER_USE_HOME") {
        return PathBuf::from(h);
    }
    user_home().join(".t3-browser-use")
}

/// Where `setup` puts the binary that Chrome and the agents start.
pub fn installed_binary() -> PathBuf {
    home().join("bin").join(if cfg!(windows) { "t3-browser-use.exe" } else { "t3-browser-use" })
}

/// Read the pairing token, or create a new one (with `renew`, or when there is none): 32 hex digits.
pub fn token(renew: bool) -> std::io::Result<String> {
    let path = home().join("token");
    if !renew && let Ok(t) = std::fs::read_to_string(&path) {
        let t = t.trim().to_string();
        if t.len() >= 16 {
            return Ok(t);
        }
    }
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).map_err(|e| std::io::Error::other(format!("no randomness from the system: {e}")))?;
    let t: String = b.iter().map(|x| format!("{x:02x}")).collect();
    std::fs::create_dir_all(home())?;
    write_private(&path, &t)?;
    Ok(t)
}

/// Random hex string (session ids).
pub fn random_hex(bytes: usize) -> String {
    let mut b = vec![0u8; bytes];
    if getrandom::fill(&mut b).is_err() {
        let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos();
        return format!("{:x}{:x}", t, std::process::id());
    }
    b.iter().map(|x| format!("{x:02x}")).collect()
}

#[cfg(unix)]
pub fn write_private(path: &std::path::Path, text: &str) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut f = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(path)?;
    f.write_all(text.as_bytes())?;
    // Also restrict a file that already existed.
    std::fs::set_permissions(path, std::os::unix::fs::PermissionsExt::from_mode(0o600))
}

#[cfg(not(unix))]
pub fn write_private(path: &std::path::Path, text: &str) -> std::io::Result<()> {
    std::fs::write(path, text)
}

/// Comparison without early exit (timing does not reveal how many characters match).
pub fn token_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() || a.is_empty() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_comparison() {
        assert!(token_eq("abcdef0123456789", "abcdef0123456789"));
        assert!(!token_eq("abcdef0123456789", "abcdef0123456788"));
        assert!(!token_eq("abc", "abcd"));
        assert!(!token_eq("", ""));
    }

    #[test]
    fn host_name_is_valid_for_chrome() {
        assert!(HOST_NAME.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '.'));
        assert!(!HOST_NAME.starts_with('.') && !HOST_NAME.ends_with('.') && !HOST_NAME.contains(".."));
        for id in EXTENSION_IDS {
            assert_eq!(id.len(), 32);
            assert!(id.chars().all(|c| ('a'..='p').contains(&c)));
        }
    }
}
