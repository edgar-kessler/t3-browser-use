//! The finished binary: over stdio the way an agent starts it, as native messaging host the way
//! Chrome starts it, and `setup` in a throwaway home folder. No Chrome involved.

use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{Value, json};
use t3_browser_use::broker::Broker;
#[cfg(unix)]
use t3_browser_use::config::HOST_NAME;
use t3_browser_use::config::{Config, EXTENSION_IDS};

const BIN: &str = env!("CARGO_BIN_EXE_t3-browser-use");
const TOKEN: &str = "0123456789abcdef0123456789abcdef";

fn temp_home(name: &str) -> std::path::PathBuf {
    let d = std::env::temp_dir().join(format!("t3-browser-use-test-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    d
}

/// A port nobody uses. The tests run side by side, so each call hands out another one.
fn free_port() -> u16 {
    use std::sync::atomic::{AtomicU16, Ordering};
    static NEXT: AtomicU16 = AtomicU16::new(0);
    loop {
        let port = 21_000 + (std::process::id() % 20_000) as u16 + NEXT.fetch_add(1, Ordering::Relaxed);
        // Probe by connecting, not by listening: a listening socket could leak into a child
        // process that another test starts at the same moment, and keep the port taken.
        if std::net::TcpStream::connect(("127.0.0.1", port)).is_err() {
            return port;
        }
    }
}

#[test]
fn token_is_created_once_and_private() {
    let home = temp_home("token");
    let run = |args: &[&str]| {
        let out = Command::new(BIN).args(args).env("T3_BROWSER_USE_HOME", &home).output().unwrap();
        assert!(out.status.success());
        String::from_utf8(out.stdout).unwrap().trim().to_string()
    };
    let a = run(&["token"]);
    assert_eq!(a.len(), 32);
    assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
    assert_eq!(run(&["token"]), a, "the token stays the same");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(home.join("token")).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    let b = run(&["token", "--new"]);
    assert_ne!(a, b);
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn stdio_session_without_chrome() {
    let home = temp_home("stdio");
    let port = free_port();
    let mut child = Command::new(BIN)
        .arg("mcp")
        .env("T3_BROWSER_USE_HOME", &home)
        .env("T3_BROWSER_USE_PORT", port.to_string())
        .env_remove("T3CODE_THREAD_ID")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut send = |v: Value| writeln!(stdin, "{v}").unwrap();
    send(
        json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}),
    );
    let r: Value = serde_json::from_str(&lines.next().unwrap().unwrap()).unwrap();
    assert_eq!(r["result"]["serverInfo"]["name"], "t3-browser-use");
    send(json!({"jsonrpc":"2.0","method":"notifications/initialized"}));
    send(json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"debug","arguments":{"what":"status"}}}));
    let r: Value = serde_json::from_str(&lines.next().unwrap().unwrap()).unwrap();
    assert_eq!(r["id"], 2);
    let text = r["result"]["content"][0]["text"].as_str().unwrap();
    assert!(text.starts_with("Not connected"), "{text}");
    // The process became the broker: /status answers.
    let st = t3_browser_use::fetch_status(port).expect("the broker runs");
    assert_eq!(st["extension"]["connected"], false);
    drop(stdin);
    let _ = child.wait();
    let _ = std::fs::remove_dir_all(&home);
}

// ------------------------------------------------------------------ native messaging host

struct Host {
    child: Child,
    stdin: ChildStdin,
    stdout: ChildStdout,
}

impl Host {
    /// Start the binary the way Chrome does: the extension's origin is the first argument.
    fn start(home: &std::path::Path, port: u16) -> Host {
        let mut child = Command::new(BIN)
            .arg(format!("chrome-extension://{}/", EXTENSION_IDS[0]))
            .env("T3_BROWSER_USE_HOME", home)
            .env("T3_BROWSER_USE_PORT", port.to_string())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        Host { child, stdin, stdout }
    }

    fn send(&mut self, v: &Value) {
        let text = v.to_string();
        self.stdin.write_all(&(text.len() as u32).to_ne_bytes()).unwrap();
        self.stdin.write_all(text.as_bytes()).unwrap();
        self.stdin.flush().unwrap();
    }

    fn recv(&mut self) -> Value {
        let mut len = [0u8; 4];
        self.stdout.read_exact(&mut len).unwrap();
        let len = u32::from_ne_bytes(len) as usize;
        assert!(len <= 1024 * 1024, "Chrome takes at most 1 MB per message, got {len}");
        let mut buf = vec![0u8; len];
        self.stdout.read_exact(&mut buf).unwrap();
        serde_json::from_slice(&buf).unwrap()
    }

    /// The next message that is not a state report.
    fn recv_command(&mut self) -> Value {
        loop {
            let v = self.recv();
            if v["type"] != "host" {
                return v;
            }
        }
    }

    fn wait_state(&mut self, state: &str) -> Value {
        loop {
            let v = self.recv();
            if v["type"] == "host" && v["state"] == state {
                return v;
            }
        }
    }
}

fn home_with_token(name: &str) -> std::path::PathBuf {
    let home = temp_home(name);
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(home.join("token"), TOKEN).unwrap();
    home
}

fn broker_on(port: u16) -> Arc<Broker> {
    let b = Broker::bind(&Config { port, token: TOKEN.into() }).unwrap();
    b.set_ext_wait(Duration::from_secs(5));
    b
}

/// The host waits for a broker, connects with the token from disk (the extension never sees
/// it), passes commands and answers through, and reconnects when the broker changes.
#[test]
fn native_host_bridges_extension_and_broker() {
    let home = home_with_token("host");
    let port = free_port();
    let mut host = Host::start(&home, port);
    host.send(&json!({"type": "hello", "version": "0.1.0", "browser": "Chrome 159"}));
    assert_eq!(host.wait_state("waiting")["port"], port);

    let b = broker_on(port);
    let st = host.wait_state("connected");
    assert_eq!(st["server"], env!("CARGO_PKG_VERSION"));
    let info = b.status()["extension"]["info"].clone();
    assert_eq!(info["browser"], "Chrome 159");
    assert_eq!(info["via"], "native");

    let b2 = b.clone();
    let call = std::thread::spawn(move || b2.call("click", json!({"ref": "k1.1"}), Duration::from_secs(5)));
    let cmd = host.recv_command();
    assert_eq!(cmd["method"], "click");
    assert_eq!(cmd["params"]["ref"], "k1.1");
    assert!(cmd.get("token").is_none());
    host.send(&json!({"id": cmd["id"], "result": {"text": "done"}}));
    assert_eq!(call.join().unwrap().unwrap()["text"], "done");

    // A command too large for Chrome's 1 MB limit arrives in chunks and fits together again.
    let big = "x\"ä".repeat(600_000);
    let (b2, big2) = (b.clone(), big.clone());
    let call = std::thread::spawn(move || b2.call("upload_file", json!({"data": big2}), Duration::from_secs(60)));
    let mut text = String::new();
    let mut seq = 0;
    loop {
        let v = host.recv_command();
        assert_eq!(v["type"], "chunk", "{}", &v.to_string()[..80]);
        assert_eq!(v["seq"], seq);
        seq += 1;
        text.push_str(v["data"].as_str().unwrap());
        if v["last"] == true {
            break;
        }
    }
    assert!(seq > 2);
    let cmd: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(cmd["params"]["data"].as_str().unwrap(), big);
    // Answers may be large in one piece (Chrome allows 64 MiB in this direction).
    host.send(&json!({"id": cmd["id"], "result": {"image": "y".repeat(3_000_000)}}));
    assert_eq!(call.join().unwrap().unwrap()["image"].as_str().unwrap().len(), 3_000_000);

    // The broker goes away (the agent ended): the host waits and connects to the next one.
    b.stop();
    host.wait_state("waiting");
    std::thread::sleep(Duration::from_millis(200));
    let b = broker_on(port);
    host.wait_state("connected");
    assert_eq!(b.status()["extension"]["connected"], true);

    // Chrome closes the pipe: the host ends.
    let Host { mut child, stdin, stdout } = host;
    drop(stdin);
    drop(stdout);
    let status = child.wait().unwrap();
    assert!(status.success());
    b.stop();
    let _ = std::fs::remove_dir_all(&home);
}

/// Two browser profiles: the newer one wins, the older one stands back (no tug of war) and
/// returns when the newer one is gone.
#[test]
fn native_host_stands_back_when_replaced() {
    let home = home_with_token("replaced");
    let port = free_port();
    let b = broker_on(port);
    let mut first = Host::start(&home, port);
    first.send(&json!({"type": "hello", "browser": "First"}));
    first.wait_state("connected");
    let mut second = Host::start(&home, port);
    second.send(&json!({"type": "hello", "browser": "Second"}));
    second.wait_state("connected");
    first.wait_state("replaced");
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!(b.status()["extension"]["info"]["browser"], "Second", "the first one does not push back in");

    // The user picks the first browser again.
    first.send(&json!({"type": "host", "cmd": "reconnect"}));
    first.wait_state("connected");
    second.wait_state("replaced");
    assert_eq!(b.status()["extension"]["info"]["browser"], "First");
    for h in [&mut first, &mut second] {
        let _ = h.child.kill();
        let _ = h.child.wait();
    }
    b.stop();
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn native_host_reports_a_foreign_token() {
    let home = temp_home("badtoken");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(home.join("token"), "ffffffffffffffffffffffffffffffff").unwrap();
    let port = free_port();
    let b = broker_on(port);
    let mut host = Host::start(&home, port);
    host.send(&json!({"type": "hello"}));
    host.wait_state("bad_token");
    assert_eq!(b.status()["extension"]["connected"], false);
    let _ = host.child.kill();
    let _ = host.child.wait();
    b.stop();
    let _ = std::fs::remove_dir_all(&home);
}

// ------------------------------------------------------------------ setup

/// `setup` in a throwaway home: binary, extension and host manifest land where they should,
/// `doctor` is content, `uninstall` removes the program but never the token.
#[cfg(unix)]
#[test]
fn setup_doctor_uninstall() {
    let user = temp_home("setup");
    let chrome =
        if cfg!(target_os = "macos") { user.join("Library/Application Support/Google/Chrome") } else { user.join(".config/google-chrome") };
    std::fs::create_dir_all(&chrome).unwrap();
    let home = user.join(".t3-browser-use");
    let port = free_port();
    let run = |args: &[&str]| {
        let out = Command::new(BIN)
            .args(args)
            .env("HOME", &user)
            .env_remove("XDG_CONFIG_HOME")
            .env_remove("T3_BROWSER_USE_HOME")
            .env("T3_BROWSER_USE_PORT", port.to_string())
            .output()
            .unwrap();
        (out.status.success(), String::from_utf8_lossy(&out.stdout).into_owned() + &String::from_utf8_lossy(&out.stderr))
    };
    let (ok, text) = run(&["setup", "--extension-id", "abcdefghijklmnopabcdefghijklmnop"]);
    assert!(ok, "{text}");
    assert!(text.contains("connected to Google Chrome"), "{text}");
    assert!(text.contains("Load unpacked"), "{text}");

    let bin = home.join("bin/t3-browser-use");
    assert!(bin.is_file());
    let manifest: Value = serde_json::from_str(&std::fs::read_to_string(home.join("extension/manifest.json")).unwrap()).unwrap();
    assert_eq!(manifest["manifest_version"], 3);
    assert!(home.join("extension/background.js").is_file());
    assert!(home.join("token").is_file());

    let host: Value =
        serde_json::from_str(&std::fs::read_to_string(chrome.join(format!("NativeMessagingHosts/{HOST_NAME}.json"))).unwrap()).unwrap();
    assert_eq!(host["name"], HOST_NAME);
    assert_eq!(host["path"], bin.to_str().unwrap());
    let origins: Vec<&str> = host["allowed_origins"].as_array().unwrap().iter().map(|o| o.as_str().unwrap()).collect();
    assert!(origins.contains(&format!("chrome-extension://{}/", EXTENSION_IDS[0]).as_str()));
    assert!(origins.contains(&"chrome-extension://abcdefghijklmnopabcdefghijklmnop/"));

    // The installed copy works and sets itself up again without harm (the extra id stays).
    let out = Command::new(&bin).arg("setup").env("HOME", &user).env_remove("T3_BROWSER_USE_HOME").output().unwrap();
    assert!(out.status.success());
    let host: Value =
        serde_json::from_str(&std::fs::read_to_string(chrome.join(format!("NativeMessagingHosts/{HOST_NAME}.json"))).unwrap()).unwrap();
    assert_eq!(host["allowed_origins"].as_array().unwrap().len(), 2);

    let (ok, text) = run(&["doctor"]);
    assert!(ok, "{text}");
    assert!(text.contains("Everything is in place"), "{text}");

    let token = std::fs::read_to_string(home.join("token")).unwrap();
    let (ok, _) = run(&["uninstall"]);
    assert!(ok);
    assert!(!bin.exists());
    assert!(!chrome.join(format!("NativeMessagingHosts/{HOST_NAME}.json")).exists());
    assert_eq!(std::fs::read_to_string(home.join("token")).unwrap(), token, "the token survives");
    let (ok, text) = run(&["doctor"]);
    assert!(!ok, "{text}");
    let _ = std::fs::remove_dir_all(&user);
}
