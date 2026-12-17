//! The broker holds the one connection to the Chrome extension and shares it with every MCP
//! process on the machine.
//!
//! Whoever starts first binds `127.0.0.1:<port>` and is the broker; every further MCP process
//! connects as a client (`/client`). When the broker process ends, the next process that needs
//! something takes over (see `link.rs`) and the extension reconnects by itself.
//!
//! Routes on the port:
//! - `GET /status`: JSON for `t3-browser-use status` (no token, nothing secret)
//! - `GET /extension`: WebSocket of the extension, only with `Origin: chrome-extension://…`.
//!   Locally the native host (`host.rs`) connects here on the extension's behalf.
//! - `GET /client`: WebSocket of further MCP processes, only without `Origin` (so no web page
//!   can dock here)
//!
//! Both WebSockets must send `{"type":"hello","token":…}` first. The `Host` header must name
//! `127.0.0.1` or `localhost` (against DNS rebinding).

use std::collections::HashMap;
use std::io::{self, BufReader};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};

use crate::config::{Config, NAME, token_eq};
use crate::ws::{self, Msg, Request, WsWriter};

pub type Reply = Result<Value, String>;

/// Internal method: the broker's own state, without asking the extension.
pub const STATUS: &str = "__status";

/// Close codes of the WebSockets.
pub const CLOSE_BAD_TOKEN: u16 = 4001;
pub const CLOSE_REPLACED: u16 = 4002;

pub const NOT_CONNECTED: &str = "The T3 Browser Use extension is not connected. Is Chrome running with the \
    extension installed and enabled? Ask the user to open Chrome and check the T3 Browser Use icon; \
    `t3-browser-use doctor` in a terminal shows what is missing.";

pub struct Broker {
    port: u16,
    token: String,
    /// How long a call waits for the extension to (re)connect.
    ext_wait_ms: AtomicU64,
    state: Mutex<State>,
    cv: Condvar,
    started: Instant,
    stopped: AtomicBool,
}

#[derive(Default)]
struct State {
    ext: Option<Ext>,
    /// Open requests to the extension: id → (connection, reply channel).
    pending: HashMap<u64, (u64, Sender<Reply>)>,
    next_id: u64,
    next_conn: u64,
    /// Further MCP processes: connection → write side (to cut them on `stop`).
    clients: HashMap<u64, Arc<Mutex<WsWriter>>>,
}

struct Ext {
    conn: u64,
    writer: Arc<Mutex<WsWriter>>,
    info: Value,
    since: u64,
}

fn unix_now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

impl Broker {
    /// Bind the port and accept. `AddrInUse` means: there already is a broker.
    pub fn bind(cfg: &Config) -> io::Result<Arc<Broker>> {
        let listener = TcpListener::bind(("127.0.0.1", cfg.port))?;
        let port = listener.local_addr()?.port();
        let broker = Arc::new(Broker {
            port,
            token: cfg.token.clone(),
            ext_wait_ms: AtomicU64::new(8_000),
            state: Mutex::new(State::default()),
            cv: Condvar::new(),
            started: Instant::now(),
            stopped: AtomicBool::new(false),
        });
        let b = broker.clone();
        std::thread::Builder::new().name("t3-browser-use-accept".into()).spawn(move || {
            for stream in listener.incoming() {
                if b.stopped.load(Ordering::Relaxed) {
                    break;
                }
                let Ok(stream) = stream else { continue };
                let b = b.clone();
                std::thread::spawn(move || b.handle(stream));
            }
        })?;
        Ok(broker)
    }

    /// How long a call waits for the extension (tests set this low).
    pub fn set_ext_wait(&self, wait: Duration) {
        self.ext_wait_ms.store(wait.as_millis() as u64, Ordering::Relaxed);
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// State for `/status`.
    pub fn status(&self) -> Value {
        let st = self.state.lock().unwrap();
        let ext = match &st.ext {
            Some(e) => json!({"connected": true, "since": e.since, "info": e.info}),
            None => json!({"connected": false}),
        };
        json!({
            "name": NAME,
            "version": env!("CARGO_PKG_VERSION"),
            "pid": std::process::id(),
            "port": self.port,
            "uptimeSecs": self.started.elapsed().as_secs(),
            "clients": st.clients.len(),
            "extension": ext,
        })
    }

    /// One request to the extension; waits for the answer.
    pub fn call(&self, method: &str, params: Value, timeout: Duration) -> Reply {
        if method == STATUS {
            return Ok(self.status());
        }
        let start = Instant::now();
        let mut st = self.state.lock().unwrap();
        let ext_wait = Duration::from_millis(self.ext_wait_ms.load(Ordering::Relaxed));
        let wait_until = start + ext_wait.min(timeout);
        while st.ext.is_none() {
            let now = Instant::now();
            if now >= wait_until {
                return Err(NOT_CONNECTED.to_string());
            }
            st = self.cv.wait_timeout(st, wait_until - now).unwrap().0;
        }
        let ext = st.ext.as_ref().expect("checked above");
        let (conn, writer) = (ext.conn, ext.writer.clone());
        st.next_id += 1;
        let id = st.next_id;
        let (tx, rx) = mpsc::channel();
        st.pending.insert(id, (conn, tx));
        drop(st);

        let msg = json!({"id": id, "method": method, "params": params, "timeoutMs": timeout.as_millis() as u64});
        if let Err(e) = writer.lock().unwrap().send_text(&msg.to_string()) {
            self.state.lock().unwrap().pending.remove(&id);
            return Err(format!("Sending to the extension failed: {e}"));
        }
        let left = timeout.saturating_sub(start.elapsed());
        match rx.recv_timeout(left) {
            Ok(r) => r,
            Err(_) => {
                self.state.lock().unwrap().pending.remove(&id);
                Err(format!(
                    "Timeout: the extension did not answer within {} s. For actions that change something, check with snapshot whether it took effect before repeating it.",
                    timeout.as_secs()
                ))
            }
        }
    }

    pub fn stop(&self) {
        self.stopped.store(true, Ordering::Relaxed);
        let st = self.state.lock().unwrap();
        if let Some(e) = &st.ext {
            e.writer.lock().unwrap().shutdown();
        }
        for w in st.clients.values() {
            w.lock().unwrap().shutdown();
        }
        drop(st);
        // Wake the accept loop.
        let _ = TcpStream::connect(("127.0.0.1", self.port));
    }

    /// The `Host` header must name this computer. The port may differ: with a forwarded port
    /// (agent on another machine) the browser's side has its own port number.
    fn host_ok(&self, req: &Request) -> bool {
        let Some(host) = req.header("host") else { return false };
        let name = match host.rsplit_once(':') {
            Some((name, port)) if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) => name,
            _ => host,
        };
        matches!(name, "127.0.0.1" | "localhost" | "[::1]")
    }

    fn handle(self: Arc<Self>, mut stream: TcpStream) {
        stream.set_nodelay(true).ok();
        stream.set_read_timeout(Some(Duration::from_secs(10))).ok();
        let Ok(read_half) = stream.try_clone() else { return };
        let mut reader = BufReader::new(read_half);
        let Ok(req) = ws::read_request(&mut reader) else { return };
        if !self.host_ok(&req) {
            let _ = ws::respond(&mut stream, "403 Forbidden", "text/plain", "wrong host");
            return;
        }
        let origin = req.header("origin").map(str::to_string);
        match (req.method.as_str(), req.route(), req.is_upgrade()) {
            ("GET", "/status", false) => {
                let _ = ws::respond(&mut stream, "200 OK", "application/json", &self.status().to_string());
            }
            ("GET", "/extension", true) => {
                if !origin.as_deref().is_some_and(|o| o.starts_with("chrome-extension://")) {
                    let _ = ws::respond(&mut stream, "403 Forbidden", "text/plain", "only the Chrome extension");
                    return;
                }
                if let Ok((r, w)) = ws::accept(stream, reader, &req) {
                    self.serve_extension(r, w);
                }
            }
            ("GET", "/client", true) => {
                // Browsers always send Origin, so no web page can dock here.
                if origin.is_some() {
                    let _ = ws::respond(&mut stream, "403 Forbidden", "text/plain", "only local MCP processes");
                    return;
                }
                if let Ok((r, w)) = ws::accept(stream, reader, &req) {
                    self.serve_client(r, w);
                }
            }
            _ => {
                let _ = ws::respond(&mut stream, "404 Not Found", "text/plain", "t3-browser-use: /status, /extension, /client");
            }
        }
    }

    /// The first message must be `hello` with the right token.
    fn hello(&self, r: &mut ws::WsReader, w: &mut WsWriter) -> Option<Value> {
        let msg = match r.recv() {
            Ok(Msg::Text(t)) => serde_json::from_str::<Value>(&t).ok()?,
            _ => return None,
        };
        let token = msg.get("token").and_then(Value::as_str).unwrap_or("");
        if msg.get("type").and_then(Value::as_str) != Some("hello") || !token_eq(token, &self.token) {
            let err = json!({"type": "error", "error": "bad_token", "message": "The pairing token does not match. Show the token with `t3-browser-use token` and enter it in the extension's options (manual pairing)."});
            let _ = w.send_text(&err.to_string());
            w.close(CLOSE_BAD_TOKEN, "bad token");
            return None;
        }
        let welcome = json!({"type": "welcome", "server": NAME, "version": env!("CARGO_PKG_VERSION")});
        w.send_text(&welcome.to_string()).ok()?;
        Some(msg)
    }

    fn serve_extension(&self, mut r: ws::WsReader, mut w: WsWriter) {
        let Some(hello) = self.hello(&mut r, &mut w) else { return };
        let writer = Arc::new(Mutex::new(w));
        let conn = {
            let mut st = self.state.lock().unwrap();
            st.next_conn += 1;
            let conn = st.next_conn;
            let info = json!({
                "browser": hello.get("browser").cloned().unwrap_or(Value::Null),
                "extensionVersion": hello.get("version").cloned().unwrap_or(Value::Null),
                "via": hello.get("via").cloned().unwrap_or(Value::Null),
            });
            // One extension at a time: the new one replaces the old one.
            if let Some(old) = st.ext.replace(Ext { conn, writer: writer.clone(), info, since: unix_now() }) {
                old.writer.lock().unwrap().close(CLOSE_REPLACED, "replaced");
                fail_conn(&mut st, old.conn, "The extension reconnected; the request was lost.");
            }
            self.cv.notify_all();
            conn
        };
        // The extension (or the native host) pings every 20 s; if all stays quiet, it is gone.
        let _ = r.set_read_timeout(Some(Duration::from_secs(75)));
        loop {
            match r.recv() {
                Ok(Msg::Text(t)) => {
                    let Ok(v) = serde_json::from_str::<Value>(&t) else { continue };
                    if let Some(id) = v.get("id").and_then(Value::as_u64) {
                        let reply = match v.get("error") {
                            Some(e) if !e.is_null() => {
                                Err(e.get("message").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| e.to_string()))
                            }
                            _ => Ok(v.get("result").cloned().unwrap_or(Value::Null)),
                        };
                        let tx = self.state.lock().unwrap().pending.remove(&id);
                        if let Some((_, tx)) = tx {
                            let _ = tx.send(reply);
                        }
                    } else if v.get("type").and_then(Value::as_str) == Some("ping") {
                        let _ = writer.lock().unwrap().send_text(r#"{"type":"pong"}"#);
                    }
                }
                Ok(Msg::Ping(p)) => {
                    let _ = writer.lock().unwrap().send_pong(&p);
                }
                Ok(Msg::Close) | Err(_) => break,
            }
        }
        let mut st = self.state.lock().unwrap();
        if st.ext.as_ref().is_some_and(|e| e.conn == conn) {
            st.ext = None;
        }
        fail_conn(&mut st, conn, "The connection to the extension was lost.");
    }

    fn serve_client(self: &Arc<Self>, mut r: ws::WsReader, mut w: WsWriter) {
        if self.hello(&mut r, &mut w).is_none() {
            return;
        }
        let _ = r.set_read_timeout(None);
        let writer = Arc::new(Mutex::new(w));
        let conn = {
            let mut st = self.state.lock().unwrap();
            st.next_conn += 1;
            let conn = st.next_conn;
            st.clients.insert(conn, writer.clone());
            conn
        };
        loop {
            match r.recv() {
                Ok(Msg::Text(t)) => {
                    let Ok(v) = serde_json::from_str::<Value>(&t) else { continue };
                    let Some(id) = v.get("id").cloned() else { continue };
                    let method = v.get("method").and_then(Value::as_str).unwrap_or("").to_string();
                    let params = v.get("params").cloned().unwrap_or(Value::Null);
                    let timeout = Duration::from_millis(v.get("timeoutMs").and_then(Value::as_u64).unwrap_or(30_000));
                    let (b, writer) = (self.clone(), writer.clone());
                    std::thread::spawn(move || {
                        let out = match b.call(&method, params, timeout) {
                            Ok(res) => json!({"id": id, "result": res}),
                            Err(e) => json!({"id": id, "error": {"message": e}}),
                        };
                        let _ = writer.lock().unwrap().send_text(&out.to_string());
                    });
                }
                Ok(Msg::Ping(p)) => {
                    let _ = writer.lock().unwrap().send_pong(&p);
                }
                Ok(Msg::Close) | Err(_) => break,
            }
        }
        self.state.lock().unwrap().clients.remove(&conn);
    }
}

fn fail_conn(st: &mut State, conn: u64, why: &str) {
    let ids: Vec<u64> = st.pending.iter().filter(|(_, (c, _))| *c == conn).map(|(id, _)| *id).collect();
    for id in ids {
        if let Some((_, tx)) = st.pending.remove(&id) {
            let _ = tx.send(Err(why.to_string()));
        }
    }
}
