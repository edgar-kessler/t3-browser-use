//! `setup`, `doctor` and `uninstall`: put the pieces where Chrome and the agents find them.
//!
//! `setup` copies this binary to `~/.t3-browser-use/bin/`, unpacks the extension (it is embedded
//! in the binary) to `~/.t3-browser-use/extension/` and registers the native messaging host for
//! every Chromium browser it finds. It does not touch the configuration of any agent: it prints
//! the lines to add.

use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use crate::config::{self, EXTENSION_IDS, HOST_NAME, NAME};
use crate::fetch_status;

/// Extension and skill files, embedded at build time (see `build.rs`).
mod embedded {
    include!(concat!(env!("OUT_DIR"), "/embedded.rs"));
}

/// Version of the embedded extension (from its manifest).
pub fn extension_version() -> String {
    embedded::EXTENSION
        .iter()
        .find(|(name, _)| *name == "manifest.json")
        .and_then(|(_, bytes)| serde_json::from_slice::<Value>(bytes).ok())
        .and_then(|m| m.get("version").and_then(Value::as_str).map(str::to_string))
        .unwrap_or_default()
}

pub struct Browser {
    pub name: &'static str,
    /// The browser's data folder (exists when the browser was started once).
    pub data_dir: PathBuf,
    /// Windows: the registry key that points to the host manifest.
    pub registry_key: &'static str,
}

impl Browser {
    pub fn installed(&self) -> bool {
        self.data_dir.is_dir()
    }

    /// Where Chrome looks for the host manifest (macOS, Linux).
    pub fn manifest_path(&self) -> PathBuf {
        self.data_dir.join("NativeMessagingHosts").join(format!("{HOST_NAME}.json"))
    }
}

/// The Chromium browsers this tool knows.
pub fn browsers() -> Vec<Browser> {
    let home = config::user_home();
    let list: &[(&str, &str, &str, &str, &str)] = &[
        // name, macOS (below ~/Library/Application Support), Linux (below ~/.config),
        // Windows (below %LOCALAPPDATA%), Windows registry key (below HKCU\Software)
        ("Google Chrome", "Google/Chrome", "google-chrome", "Google/Chrome/User Data", "Google\\Chrome"),
        ("Chrome Beta", "Google/Chrome Beta", "google-chrome-beta", "Google/Chrome Beta/User Data", "Google\\Chrome Beta"),
        ("Chrome Dev", "Google/Chrome Dev", "google-chrome-unstable", "Google/Chrome Dev/User Data", "Google\\Chrome Dev"),
        ("Chrome Canary", "Google/Chrome Canary", "google-chrome-canary", "Google/Chrome SxS/User Data", "Google\\Chrome SxS"),
        (
            "Chrome for Testing",
            "Google/Chrome for Testing",
            "google-chrome-for-testing",
            "Google/Chrome for Testing/User Data",
            "Google\\Chrome for Testing",
        ),
        ("Chromium", "Chromium", "chromium", "Chromium/User Data", "Chromium"),
        (
            "Brave",
            "BraveSoftware/Brave-Browser",
            "BraveSoftware/Brave-Browser",
            "BraveSoftware/Brave-Browser/User Data",
            "BraveSoftware\\Brave-Browser",
        ),
        ("Microsoft Edge", "Microsoft Edge", "microsoft-edge", "Microsoft/Edge/User Data", "Microsoft\\Edge"),
        ("Vivaldi", "Vivaldi", "vivaldi", "Vivaldi/User Data", "Vivaldi"),
        ("Arc", "Arc/User Data", "", "", ""),
    ];
    let base = if cfg!(target_os = "macos") {
        home.join("Library").join("Application Support")
    } else if cfg!(windows) {
        std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(|| home.join("AppData").join("Local"))
    } else {
        std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from).unwrap_or_else(|| home.join(".config"))
    };
    list.iter()
        .filter_map(|(name, mac, linux, win, key)| {
            let rel = if cfg!(target_os = "macos") {
                mac
            } else if cfg!(windows) {
                win
            } else {
                linux
            };
            (!rel.is_empty()).then(|| Browser { name, data_dir: base.join(rel), registry_key: key })
        })
        .collect()
}

/// Extension ids allowed to start the host: the built-in ones plus `extension-ids` in the home
/// folder (one per line; for a self-packed extension with another id).
pub fn allowed_ids() -> Vec<String> {
    let mut ids: Vec<String> = EXTENSION_IDS.iter().map(|s| s.to_string()).collect();
    if let Ok(extra) = std::fs::read_to_string(config::home().join("extension-ids")) {
        for id in extra.lines().map(str::trim).filter(|l| valid_id(l)) {
            if !ids.iter().any(|x| x == id) {
                ids.push(id.to_string());
            }
        }
    }
    ids
}

pub fn valid_id(id: &str) -> bool {
    id.len() == 32 && id.chars().all(|c| ('a'..='p').contains(&c))
}

pub fn host_manifest(binary: &Path) -> Value {
    json!({
        "name": HOST_NAME,
        "description": "T3 Browser Use: connects the extension to coding agents on this computer",
        "path": binary.to_string_lossy(),
        "type": "stdio",
        "allowed_origins": allowed_ids().iter().map(|id| format!("chrome-extension://{id}/")).collect::<Vec<_>>(),
    })
}

fn write_tree(dir: &Path, files: &[(&str, &[u8])]) -> std::io::Result<()> {
    // Remove files of an older version first.
    if dir.exists() {
        std::fs::remove_dir_all(dir)?;
    }
    // The manifest last: the native host takes it as the sign that a new version is in place.
    let (manifest, rest): (Vec<_>, Vec<_>) = files.iter().partition(|(name, _)| *name == "manifest.json");
    for (name, bytes) in rest.into_iter().chain(manifest) {
        let path = dir.join(name);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(path, bytes)?;
    }
    Ok(())
}

fn install_binary() -> std::io::Result<PathBuf> {
    let target = config::installed_binary();
    let me = std::env::current_exe()?;
    let same = match (me.canonicalize(), target.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    };
    if !same {
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)?;
        }
        // Copy next to the target and rename: a running copy (Chrome's host, an agent) keeps working.
        let tmp = target.with_extension("new");
        std::fs::copy(&me, &tmp)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))?;
        }
        if cfg!(windows) && target.exists() {
            // Windows cannot replace a running program; move the old one aside.
            let _ = std::fs::remove_file(target.with_extension("old"));
            let _ = std::fs::rename(&target, target.with_extension("old"));
        }
        std::fs::rename(&tmp, &target)?;
    }
    Ok(target)
}

#[cfg(windows)]
fn register_windows(browser: &Browser, manifest: &Path, remove: bool) -> std::io::Result<()> {
    let key = format!("HKCU\\Software\\{}\\NativeMessagingHosts\\{HOST_NAME}", browser.registry_key);
    let mut cmd = std::process::Command::new("reg");
    if remove {
        cmd.args(["delete", &key, "/f"]);
    } else {
        cmd.args(["add", &key, "/ve", "/t", "REG_SZ", "/d", &manifest.to_string_lossy(), "/f"]);
    }
    let out = cmd.output()?;
    if out.status.success() || remove {
        Ok(())
    } else {
        Err(std::io::Error::other(String::from_utf8_lossy(&out.stderr).trim().to_string()))
    }
}

/// Register the host for one browser. Returns where it was written.
fn register(browser: &Browser, manifest: &Value) -> std::io::Result<String> {
    let text = serde_json::to_string_pretty(manifest).unwrap_or_default();
    #[cfg(windows)]
    {
        let path = config::home().join("native-host.json");
        std::fs::write(&path, text)?;
        register_windows(browser, &path, false)?;
        Ok(format!("registry: {}", browser.registry_key))
    }
    #[cfg(not(windows))]
    {
        let path = browser.manifest_path();
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&path, text)?;
        Ok(path.to_string_lossy().into_owned())
    }
}

fn unregister(browser: &Browser) {
    #[cfg(windows)]
    {
        let _ = register_windows(browser, Path::new(""), true);
    }
    #[cfg(not(windows))]
    {
        let _ = std::fs::remove_file(browser.manifest_path());
    }
}

fn registered(browser: &Browser) -> Option<Value> {
    #[cfg(windows)]
    {
        let key = format!("HKCU\\Software\\{}\\NativeMessagingHosts\\{HOST_NAME}", browser.registry_key);
        let out = std::process::Command::new("reg").args(["query", &key, "/ve"]).output().ok()?;
        if !out.status.success() {
            return None;
        }
        serde_json::from_str(&std::fs::read_to_string(config::home().join("native-host.json")).ok()?).ok()
    }
    #[cfg(not(windows))]
    {
        serde_json::from_str(&std::fs::read_to_string(browser.manifest_path()).ok()?).ok()
    }
}

pub struct SetupOptions {
    pub port: Option<u16>,
    pub extension_ids: Vec<String>,
}

pub fn parse_options(args: &[String]) -> Result<SetupOptions, String> {
    let mut o = SetupOptions { port: None, extension_ids: Vec::new() };
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--port" => {
                let v = it.next().ok_or("--port needs a number")?;
                o.port = Some(v.parse().map_err(|_| format!("--port: {v} is not a port"))?);
            }
            "--extension-id" => {
                let v = it.next().ok_or("--extension-id needs an id")?;
                if !valid_id(v) {
                    return Err(format!("--extension-id: {v} is not an extension id (32 letters a–p)"));
                }
                o.extension_ids.push(v.clone());
            }
            other => return Err(format!("unknown option {other}")),
        }
    }
    Ok(o)
}

/// `t3-browser-use setup`
pub fn setup(o: &SetupOptions) -> Result<(), String> {
    let home = config::home();
    std::fs::create_dir_all(&home).map_err(|e| format!("Cannot create {}: {e}", home.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&home, std::fs::Permissions::from_mode(0o700));
    }
    if let Some(port) = o.port {
        std::fs::write(home.join("port"), format!("{port}\n")).map_err(|e| format!("Cannot write the port: {e}"))?;
    }
    if !o.extension_ids.is_empty() {
        let mut ids: Vec<String> = allowed_ids().into_iter().filter(|id| !EXTENSION_IDS.contains(&id.as_str())).collect();
        for id in &o.extension_ids {
            if !ids.contains(id) && !EXTENSION_IDS.contains(&id.as_str()) {
                ids.push(id.clone());
            }
        }
        std::fs::write(home.join("extension-ids"), ids.join("\n") + "\n").map_err(|e| format!("Cannot write extension-ids: {e}"))?;
    }
    config::token(false).map_err(|e| format!("Cannot create the pairing token: {e}"))?;

    let binary = install_binary().map_err(|e| format!("Cannot install the binary: {e}"))?;
    crate::update::note("fresh from setup");
    let ext_dir = home.join("extension");
    write_tree(&ext_dir, embedded::EXTENSION).map_err(|e| format!("Cannot unpack the extension: {e}"))?;
    write_tree(&home.join("skill"), embedded::SKILL).map_err(|e| format!("Cannot unpack the skill: {e}"))?;

    crate::say!("T3 Browser Use {} is set up in {}\n", env!("CARGO_PKG_VERSION"), home.display());
    let manifest = host_manifest(&binary);
    let mut any = false;
    for b in browsers().iter().filter(|b| b.installed()) {
        match register(b, &manifest) {
            Ok(_) => {
                any = true;
                crate::say!("  ✓ connected to {}", b.name);
            }
            Err(e) => crate::say!("  ✗ {}: {e}", b.name),
        }
    }
    if !any {
        crate::say!("  ✗ No Chromium browser found. Start Chrome once and run `{NAME} setup` again.");
    }
    let bin = binary.to_string_lossy();
    crate::say!(
        "
Step 1 · Add the extension to Chrome (once)
  Open chrome://extensions, switch on \"Developer mode\", click \"Load unpacked\" and choose
    {ext}
  The T3 Browser Use icon shows \"Ready\" as soon as an agent is running. No token needed.

Step 2 · Tell your agent
  T3 Code      Settings → Tools → add an MCP server named {NAME}
               command: {bin}
               args:    mcp
  Claude Code  claude mcp add --scope user {NAME} -- {bin} mcp
  Codex        codex mcp add {NAME} -- {bin} mcp
  Any other MCP client: command \"{bin}\", args [\"mcp\"]

Step 3 · Start a new chat and ask it to open a page.
  `{NAME} doctor` checks the setup.",
        ext = ext_dir.display(),
    );
    Ok(())
}

/// `t3-browser-use doctor`: `true` when everything is in place.
pub fn doctor() -> bool {
    let mut ok = true;
    let mut line = |good: bool, text: String, fix: &str| {
        crate::say!("  {} {text}", if good { "✓" } else { "✗" });
        if !good {
            ok = false;
            if !fix.is_empty() {
                crate::say!("      → {fix}");
            }
        }
    };
    crate::say!("T3 Browser Use {}\n", env!("CARGO_PKG_VERSION"));
    let binary = config::installed_binary();
    line(binary.is_file(), format!("binary at {}", binary.display()), "run `t3-browser-use setup`");
    let ext_manifest = config::home().join("extension").join("manifest.json");
    let on_disk = std::fs::read_to_string(&ext_manifest)
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|m| m.get("version").and_then(Value::as_str).map(str::to_string));
    line(on_disk.is_some(), format!("extension files in {}", config::home().join("extension").display()), "run `t3-browser-use setup`");

    let found: Vec<Browser> = browsers().into_iter().filter(Browser::installed).collect();
    if found.is_empty() {
        line(false, "no Chromium browser found".into(), "start Chrome once, then run `t3-browser-use setup`");
    }
    for b in &found {
        match registered(b) {
            Some(m) => {
                let path = m.get("path").and_then(Value::as_str).unwrap_or("");
                let good = Path::new(path).is_file();
                line(good, format!("{}: connected", b.name), "the registered binary is missing: run `t3-browser-use setup`");
            }
            None => line(false, format!("{}: not connected", b.name), "run `t3-browser-use setup`"),
        }
    }

    let last = crate::update::last_result().unwrap_or_else(|| "not checked yet".into());
    if crate::update::automatic() {
        crate::say!("  ✓ updates itself once a day (last check: {last})");
    } else {
        crate::say!("  · updates are switched off (`t3-browser-use update` installs the latest version)");
    }

    let port = config::port();
    match fetch_status(port) {
        Some(s) => {
            crate::say!("  ✓ an agent is running (port {port}, {} more sharing it)", s["clients"].as_u64().unwrap_or(0));
            let connected = s["extension"]["connected"].as_bool() == Some(true);
            let info = &s["extension"]["info"];
            line(
                connected,
                if connected {
                    format!(
                        "extension connected: {} (extension {}, {})",
                        info["browser"].as_str().unwrap_or("Chrome"),
                        info["extensionVersion"].as_str().unwrap_or("?"),
                        match info["via"].as_str() {
                            Some("native") => "direct",
                            _ => "manual pairing",
                        }
                    )
                } else {
                    "extension not connected".into()
                },
                "open Chrome; in chrome://extensions the T3 Browser Use extension must be loaded and switched on",
            );
        }
        None => {
            crate::say!("  · no agent is running right now (port {port} is free). The extension connects when a chat starts; that is fine.")
        }
    }
    crate::say!();
    if ok {
        crate::say!("Everything is in place.");
    }
    ok
}

/// `t3-browser-use uninstall [--all]`
pub fn uninstall(all: bool) {
    for b in browsers() {
        if registered(&b).is_some() {
            unregister(&b);
            crate::say!("  removed the connection to {}", b.name);
        }
    }
    let home = config::home();
    for dir in ["bin", "extension", "skill"] {
        let _ = std::fs::remove_dir_all(home.join(dir));
    }
    let _ = std::fs::remove_file(home.join("native-host.json"));
    if all {
        for f in ["token", "port", "extension-ids", "no-auto-update", "last-update-check"] {
            let _ = std::fs::remove_file(home.join(f));
        }
    }
    crate::say!(
        "Removed the program files from {}. Remove the extension in chrome://extensions and the MCP server entry in your agent's settings yourself.",
        home.display()
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extension_is_embedded() {
        assert!(embedded::EXTENSION.iter().any(|(n, _)| *n == "manifest.json"));
        assert!(embedded::EXTENSION.iter().any(|(n, _)| *n == "background.js"));
        assert!(!extension_version().is_empty());
    }

    #[test]
    fn host_manifest_allows_only_the_extension() {
        let m = host_manifest(Path::new("/x/t3-browser-use"));
        assert_eq!(m["name"], HOST_NAME);
        assert_eq!(m["type"], "stdio");
        let origins = m["allowed_origins"].as_array().unwrap();
        assert!(!origins.is_empty());
        for o in origins {
            let o = o.as_str().unwrap();
            assert!(o.starts_with("chrome-extension://") && o.ends_with('/'), "{o}");
        }
    }

    #[test]
    fn options() {
        let args = |s: &str| s.split_whitespace().map(str::to_string).collect::<Vec<_>>();
        let o = parse_options(&args("--port 5000 --extension-id abcdefghijklmnopabcdefghijklmnop")).unwrap();
        assert_eq!(o.port, Some(5000));
        assert_eq!(o.extension_ids.len(), 1);
        assert!(parse_options(&args("--extension-id nope")).is_err());
        assert!(parse_options(&args("--what")).is_err());
    }
}
