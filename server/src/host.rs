//! Native messaging host: the bridge between the Chrome extension and the broker.
//!
//! Chrome starts this binary when the extension calls `chrome.runtime.connectNative` and talks to
//! it over stdin/stdout (4-byte length in native byte order, then JSON). The host connects to the
//! broker's `/extension` WebSocket on the extension's behalf and adds the pairing token from disk,
//! so nobody has to copy a token into the extension.
//!
//! - No broker yet (no agent running): keep trying; the extension shows "waiting".
//! - The broker says "replaced" (another browser profile connected): stand back until that one is
//!   gone or the user asks this browser to take over.
//! - Chrome accepts at most 1 MB per message from a host: larger commands (file uploads) are sent
//!   in chunks that the extension puts back together.
//! - The host ends when Chrome closes the pipe.

use std::io::{self, Read, Write};
use std::process::{ExitCode, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::broker::{CLOSE_BAD_TOKEN, CLOSE_REPLACED};
use crate::ws::{self, Msg, WsWriter};
use crate::{config, fetch_status, update};

/// Largest message Chrome sends to a host.
const MAX_FROM_CHROME: usize = 64 * 1024 * 1024 + 4096;
/// Messages to Chrome above this size are chunked (Chrome's limit is 1 MB).
const CHUNK_ABOVE: usize = 700 * 1024;
/// Size of one chunk of JSON text; escaping it as a JSON string at most doubles it.
const CHUNK_BYTES: usize = 300 * 1024;

/// Write side to Chrome.
#[derive(Clone)]
struct ToChrome(Arc<Mutex<io::Stdout>>);

impl ToChrome {
    fn raw(&self, text: &str) {
        let mut out = self.0.lock().unwrap();
        let len = (text.len() as u32).to_ne_bytes();
        if out.write_all(&len).and_then(|_| out.write_all(text.as_bytes())).and_then(|_| out.flush()).is_err() {
            // Chrome is gone.
            std::process::exit(0);
        }
    }

    /// One message, chunked when it is too large for Chrome.
    fn send(&self, text: &str, chunk_id: u64) {
        if text.len() <= CHUNK_ABOVE {
            return self.raw(text);
        }
        let pieces = split(text, CHUNK_BYTES);
        let last = pieces.len() - 1;
        for (seq, piece) in pieces.iter().enumerate() {
            let frame = json!({"type": "chunk", "id": chunk_id, "seq": seq, "last": seq == last, "data": piece});
            self.raw(&frame.to_string());
        }
    }

    fn state(&self, state: &str, extra: Value) {
        // `extension`: the version `setup` unpacks. An unpacked extension that is older reloads itself.
        let mut v = json!({
            "type": "host",
            "state": state,
            "hostVersion": env!("CARGO_PKG_VERSION"),
            "extension": crate::setup::extension_version(),
            "autoUpdate": update::automatic(),
        });
        if let (Some(v), Value::Object(extra)) = (v.as_object_mut(), extra) {
            v.extend(extra);
        }
        self.raw(&v.to_string());
    }
}

/// Split at character boundaries into pieces of at most `max` bytes.
pub fn split(text: &str, max: usize) -> Vec<&str> {
    let mut out = Vec::new();
    let mut rest = text;
    while rest.len() > max {
        let mut cut = max;
        while !rest.is_char_boundary(cut) {
            cut -= 1;
        }
        let (a, b) = rest.split_at(cut);
        out.push(a);
        rest = b;
    }
    out.push(rest);
    out
}

/// Read one native message (`None`: Chrome closed the pipe).
pub fn read_frame(r: &mut impl Read) -> Option<String> {
    let mut len = [0u8; 4];
    r.read_exact(&mut len).ok()?;
    let len = u32::from_ne_bytes(len) as usize;
    if len > MAX_FROM_CHROME {
        return None;
    }
    let mut buf = vec![0u8; len];
    r.read_exact(&mut buf).ok()?;
    String::from_utf8(buf).ok()
}

enum Wake {
    Hello,
    Reconnect,
}

struct Shared {
    /// The extension's own hello (browser, version), sent on to the broker with the token.
    hello: Mutex<Value>,
    broker: Mutex<Option<WsWriter>>,
    /// When the last command for the browser came in.
    used: Mutex<Instant>,
}

/// So long without a command, and an update interrupts nobody.
const QUIET: Duration = Duration::from_secs(10 * 60);

/// Run as native messaging host. `origin` is `chrome-extension://<id>/` (Chrome's first argument).
pub fn run(origin: &str) -> ExitCode {
    let origin = origin.trim_end_matches('/').to_string();
    let chrome = ToChrome(Arc::new(Mutex::new(io::stdout())));
    let shared = Arc::new(Shared { hello: Mutex::new(Value::Null), broker: Mutex::new(None), used: Mutex::new(Instant::now()) });
    let (wake_tx, wake_rx) = mpsc::channel();

    {
        let (shared, chrome) = (shared.clone(), chrome.clone());
        std::thread::spawn(move || from_chrome(&shared, &chrome, &wake_tx));
    }
    {
        // Shows the broker that this side is alive (it drops silent connections).
        let shared = shared.clone();
        let installed = || std::fs::read(config::home().join("extension").join("manifest.json")).ok();
        let at_start = installed();
        std::thread::spawn(move || {
            loop {
                std::thread::sleep(Duration::from_secs(20));
                // `setup` has installed another version: make room. The extension connects again,
                // Chrome starts the new program, and that one tells the extension to reload.
                let now = installed();
                if now.is_some() && now != at_start {
                    std::process::exit(0);
                }
                if let Some(w) = shared.broker.lock().unwrap().as_mut() {
                    let _ = w.send_text(r#"{"type":"ping"}"#);
                }
                if shared.used.lock().unwrap().elapsed() > QUIET && update::due() {
                    // In a program of its own: this one ends as soon as the new version is in place.
                    std::thread::spawn(|| {
                        let _ = std::process::Command::new(config::installed_binary())
                            .arg("update")
                            .stdin(Stdio::null())
                            .stdout(Stdio::null())
                            .stderr(Stdio::null())
                            .status();
                    });
                }
            }
        });
    }
    to_chrome(&origin, &shared, &chrome, &wake_rx)
}

/// The path of the app in front (Mac only: elsewhere programs cannot put another one in front).
fn front_app() -> Option<String> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    let ask = |args: &[&str]| {
        let out = std::process::Command::new("lsappinfo").args(args).stdin(Stdio::null()).output().ok()?;
        String::from_utf8(out.stdout).ok()
    };
    let id = ask(&["front"])?;
    let info = ask(&["info", "-only", "bundlepath", id.trim()])?;
    let path = info.split_once("bundle path=\"")?.1.split_once('"')?.0;
    path.ends_with(".app").then(|| path.to_string())
}

/// Chrome → broker. Ends the process when Chrome closes the pipe.
fn from_chrome(shared: &Shared, chrome: &ToChrome, wake: &Sender<Wake>) {
    let mut stdin = io::stdin().lock();
    // The app in front before a sign-in page came to the front.
    let mut before = None;
    while let Some(text) = read_frame(&mut stdin) {
        let Ok(v) = serde_json::from_str::<Value>(&text) else { continue };
        match v.get("type").and_then(Value::as_str) {
            Some("hello") => {
                *shared.hello.lock().unwrap() = v;
                let _ = wake.send(Wake::Hello);
            }
            Some("host") => {
                if v.get("cmd").and_then(Value::as_str) == Some("reconnect") {
                    let _ = wake.send(Wake::Reconnect);
                }
                match v.get("front").and_then(Value::as_str) {
                    Some("remember") => before = front_app(),
                    Some("back") => {
                        if let Some(app) = before.take() {
                            let _ = std::process::Command::new("open").arg("-a").arg(app).stdin(Stdio::null()).status();
                        }
                    }
                    _ => {}
                }
                if let Some(on) = v.get("autoUpdate").and_then(Value::as_bool) {
                    let _ = update::set_automatic(on);
                }
            }
            Some("ping") => chrome.raw(r#"{"type":"pong"}"#),
            _ => {
                if let Some(w) = shared.broker.lock().unwrap().as_mut() {
                    let _ = w.send_text(&text);
                }
            }
        }
    }
    if let Some(w) = shared.broker.lock().unwrap().as_mut() {
        w.shutdown();
    }
    std::process::exit(0);
}

/// Sleep, but wake up early for a reconnect request. `true`: reconnect was requested.
fn pause(wake: &Receiver<Wake>, d: Duration) -> bool {
    let end = std::time::Instant::now() + d;
    loop {
        let left = end.saturating_duration_since(std::time::Instant::now());
        match wake.recv_timeout(left) {
            Ok(Wake::Reconnect) => return true,
            Ok(Wake::Hello) => continue,
            Err(RecvTimeoutError::Timeout) => return false,
            Err(RecvTimeoutError::Disconnected) => {
                std::thread::sleep(left);
                return false;
            }
        }
    }
}

/// Broker → Chrome, reconnecting for as long as Chrome keeps the host.
fn to_chrome(origin: &str, shared: &Shared, chrome: &ToChrome, wake: &Receiver<Wake>) -> ExitCode {
    static CHUNK: AtomicU64 = AtomicU64::new(1);
    // The extension says hello right after connecting; its browser name goes into the broker's status.
    let _ = wake.recv_timeout(Duration::from_secs(3));
    let mut said_waiting = false;
    loop {
        let port = config::port();
        let token = match config::token(false) {
            Ok(t) => t,
            Err(e) => {
                chrome.state("error", json!({"message": format!("Cannot read the pairing token in {}: {e}", config::home().display())}));
                pause(wake, Duration::from_secs(10));
                continue;
            }
        };
        let Ok((mut r, mut w)) = ws::connect(&format!("127.0.0.1:{port}"), "/extension", Some(origin)) else {
            if !said_waiting {
                chrome.state("waiting", json!({"port": port}));
                said_waiting = true;
            }
            pause(wake, Duration::from_millis(700));
            continue;
        };
        said_waiting = false;
        let mut hello = shared.hello.lock().unwrap().clone();
        if !hello.is_object() {
            hello = json!({});
        }
        hello["type"] = json!("hello");
        hello["token"] = json!(token);
        hello["via"] = json!("native");
        let _ = r.set_read_timeout(Some(Duration::from_secs(5)));
        let welcome = match w.send_text(&hello.to_string()).and_then(|_| r.recv()) {
            Ok(Msg::Text(t)) => serde_json::from_str::<Value>(&t).unwrap_or(Value::Null),
            _ => Value::Null,
        };
        if welcome.get("type").and_then(Value::as_str) != Some("welcome") {
            let bad_token = welcome.get("error").and_then(Value::as_str) == Some("bad_token") || r.close_code == Some(CLOSE_BAD_TOKEN);
            if bad_token {
                chrome.state(
                    "bad_token",
                    json!({"port": port, "message": "The agent on this port uses another pairing token (another T3_BROWSER_USE_HOME?)."}),
                );
                pause(wake, Duration::from_secs(10));
            } else {
                // Something else listens on the port.
                chrome.state("waiting", json!({"port": port}));
                pause(wake, Duration::from_secs(2));
            }
            continue;
        }
        let _ = r.set_read_timeout(None);
        *shared.broker.lock().unwrap() = Some(w);
        chrome.state("connected", json!({"port": port, "server": welcome.get("version").cloned().unwrap_or(Value::Null)}));
        loop {
            match r.recv() {
                Ok(Msg::Text(t)) => {
                    // The broker's pong is for us.
                    if t.len() < 64 && t.contains(r#""type":"pong""#) {
                        continue;
                    }
                    *shared.used.lock().unwrap() = Instant::now();
                    chrome.send(&t, CHUNK.fetch_add(1, Ordering::Relaxed));
                }
                Ok(Msg::Ping(p)) => {
                    if let Some(w) = shared.broker.lock().unwrap().as_mut() {
                        let _ = w.send_pong(&p);
                    }
                }
                Ok(Msg::Close) | Err(_) => break,
            }
        }
        *shared.broker.lock().unwrap() = None;
        if r.close_code == Some(CLOSE_REPLACED) {
            // Another browser profile took over. Come back when it is gone or the user asks.
            chrome.state("replaced", json!({"port": port}));
            loop {
                if pause(wake, Duration::from_secs(5)) {
                    break;
                }
                match fetch_status(port) {
                    Some(s) if s["extension"]["connected"].as_bool() == Some(true) => {}
                    _ => break,
                }
            }
        } else {
            chrome.state("waiting", json!({"port": port}));
            said_waiting = true;
            pause(wake, Duration::from_millis(300));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_keeps_characters_whole() {
        let text = "aä€😀".repeat(1000);
        for max in [4, 5, 7, 64, 1000] {
            let parts = split(&text, max);
            assert!(parts.iter().all(|p| p.len() <= max && !p.is_empty()));
            assert_eq!(parts.concat(), text);
        }
        assert_eq!(split("abc", 10), vec!["abc"]);
    }

    #[test]
    fn frames_are_length_prefixed() {
        let mut data = Vec::new();
        for msg in ["{\"a\":1}", "{}"] {
            data.extend_from_slice(&(msg.len() as u32).to_ne_bytes());
            data.extend_from_slice(msg.as_bytes());
        }
        let mut r = &data[..];
        assert_eq!(read_frame(&mut r).as_deref(), Some("{\"a\":1}"));
        assert_eq!(read_frame(&mut r).as_deref(), Some("{}"));
        assert_eq!(read_frame(&mut r), None);
    }
}
