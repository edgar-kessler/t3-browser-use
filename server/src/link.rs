//! How an MCP process reaches the extension: be the broker itself or connect to the broker,
//! and take over when the broker disappears.

use std::collections::HashMap;
use std::io;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::broker::{Broker, Reply};
use crate::config::Config;
use crate::ws::{self, Msg, WsWriter};

/// Anything that passes commands on to the extension (in tests: a fake).
pub trait Backend: Send + Sync {
    fn call(&self, method: &str, params: Value, timeout: Duration) -> Reply;
}

impl Backend for Broker {
    fn call(&self, method: &str, params: Value, timeout: Duration) -> Reply {
        Broker::call(self, method, params, timeout)
    }
}

impl<T: Backend + ?Sized> Backend for Arc<T> {
    fn call(&self, method: &str, params: Value, timeout: Duration) -> Reply {
        (**self).call(method, params, timeout)
    }
}

/// Connection of a further MCP process to the broker.
pub struct Remote {
    writer: Arc<Mutex<WsWriter>>,
    pending: Arc<Mutex<HashMap<u64, Sender<Reply>>>>,
    alive: Arc<AtomicBool>,
    next: AtomicU64,
}

/// Why `Remote::connect` failed.
#[derive(Debug)]
pub enum ConnectError {
    /// No broker (port free or connection refused).
    Io(io::Error),
    /// A broker, but our token does not match (another `~/.t3-browser-use`?).
    BadToken,
}

impl Remote {
    pub fn connect(cfg: &Config) -> Result<Remote, ConnectError> {
        let (mut r, mut w) = ws::connect(&cfg.addr(), "/client", None).map_err(ConnectError::Io)?;
        r.set_read_timeout(Some(Duration::from_secs(5))).map_err(ConnectError::Io)?;
        let hello = json!({"type": "hello", "token": cfg.token, "role": "mcp", "pid": std::process::id()});
        w.send_text(&hello.to_string()).map_err(ConnectError::Io)?;
        match r.recv() {
            Ok(Msg::Text(t)) => {
                let v: Value = serde_json::from_str(&t).unwrap_or(Value::Null);
                match v.get("type").and_then(Value::as_str) {
                    Some("welcome") => {}
                    Some("error") => return Err(ConnectError::BadToken),
                    _ => return Err(ConnectError::Io(io::Error::other("unexpected greeting"))),
                }
            }
            Ok(_) => return Err(ConnectError::Io(io::Error::other("the broker closed the connection"))),
            Err(e) => return Err(ConnectError::Io(e)),
        }
        r.set_read_timeout(None).map_err(ConnectError::Io)?;
        let remote = Remote {
            writer: Arc::new(Mutex::new(w)),
            pending: Arc::new(Mutex::new(HashMap::new())),
            alive: Arc::new(AtomicBool::new(true)),
            next: AtomicU64::new(1),
        };
        let (pending, alive, writer) = (remote.pending.clone(), remote.alive.clone(), remote.writer.clone());
        std::thread::Builder::new()
            .name("t3-browser-use-remote".into())
            .spawn(move || {
                loop {
                    match r.recv() {
                        Ok(Msg::Text(t)) => {
                            let Ok(v) = serde_json::from_str::<Value>(&t) else { continue };
                            let Some(id) = v.get("id").and_then(Value::as_u64) else { continue };
                            let reply = match v.get("error") {
                                Some(e) if !e.is_null() => Err(e
                                    .get("message")
                                    .and_then(Value::as_str)
                                    .unwrap_or("error without a message")
                                    .to_string()),
                                _ => Ok(v.get("result").cloned().unwrap_or(Value::Null)),
                            };
                            if let Some(tx) = pending.lock().unwrap().remove(&id) {
                                let _ = tx.send(reply);
                            }
                        }
                        Ok(Msg::Ping(p)) => {
                            let _ = writer.lock().unwrap().send_pong(&p);
                        }
                        Ok(Msg::Close) | Err(_) => break,
                    }
                }
                alive.store(false, Ordering::SeqCst);
                for (_, tx) in pending.lock().unwrap().drain() {
                    let _ = tx.send(Err("The connection to the t3-browser-use broker was lost (another agent ended). The next call reconnects; check with snapshot before repeating an action that changes something.".into()));
                }
            })
            .map_err(ConnectError::Io)?;
        Ok(remote)
    }

    pub fn alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }
}

impl Backend for Remote {
    fn call(&self, method: &str, params: Value, timeout: Duration) -> Reply {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel();
        self.pending.lock().unwrap().insert(id, tx);
        let msg = json!({"id": id, "method": method, "params": params, "timeoutMs": timeout.as_millis() as u64});
        if let Err(e) = self.writer.lock().unwrap().send_text(&msg.to_string()) {
            self.pending.lock().unwrap().remove(&id);
            self.alive.store(false, Ordering::SeqCst);
            return Err(format!("The broker is not reachable: {e}"));
        }
        // The broker has the same deadline; leave some room for the way back.
        match rx.recv_timeout(timeout + Duration::from_secs(2)) {
            Ok(r) => r,
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                Err("Timeout at the broker.".into())
            }
        }
    }
}

impl Drop for Remote {
    fn drop(&mut self) {
        self.writer.lock().unwrap().shutdown();
    }
}

#[derive(Clone)]
enum Mode {
    Broker(Arc<Broker>),
    Remote(Arc<Remote>),
}

/// Broker or client, depending on who was first. Decided again when needed.
pub struct Link {
    cfg: Config,
    mode: Mutex<Option<Mode>>,
}

impl Link {
    pub fn new(cfg: Config) -> Link {
        Link { cfg, mode: Mutex::new(None) }
    }

    /// `true` while this process is the broker.
    pub fn is_broker(&self) -> bool {
        matches!(*self.mode.lock().unwrap(), Some(Mode::Broker(_)))
    }

    /// Give up the broker role or disconnect from the broker (end of process, tests).
    pub fn shutdown(&self) {
        if let Some(Mode::Broker(b)) = self.mode.lock().unwrap().take() {
            b.stop();
        }
    }

    /// Try right at the start (so the extension is already connected when the model asks).
    pub fn warm_up(&self) {
        let _ = self.ensure();
    }

    fn ensure(&self) -> Result<Mode, String> {
        let mut mode = self.mode.lock().unwrap();
        match &*mode {
            Some(Mode::Broker(b)) => return Ok(Mode::Broker(b.clone())),
            Some(Mode::Remote(r)) if r.alive() => return Ok(Mode::Remote(r.clone())),
            _ => {}
        }
        *mode = None;
        let deadline = Instant::now() + Duration::from_secs(3);
        let mut attempt = 0u64;
        loop {
            match Broker::bind(&self.cfg) {
                Ok(b) => {
                    eprintln!("t3-browser-use: broker on 127.0.0.1:{}", b.port());
                    *mode = Some(Mode::Broker(b.clone()));
                    return Ok(Mode::Broker(b));
                }
                Err(e) if e.kind() == io::ErrorKind::AddrInUse => match Remote::connect(&self.cfg) {
                    Ok(r) => {
                        let r = Arc::new(r);
                        *mode = Some(Mode::Remote(r.clone()));
                        return Ok(Mode::Remote(r));
                    }
                    Err(ConnectError::BadToken) => {
                        return Err("A t3-browser-use broker with another token runs on the port (another T3_BROWSER_USE_HOME?).".into());
                    }
                    Err(ConnectError::Io(e)) => {
                        // The broker is just ending, or another program holds the port.
                        if Instant::now() > deadline {
                            return Err(format!(
                                "Port {} is taken, but no t3-browser-use answers there ({e}). Choose another port with T3_BROWSER_USE_PORT.",
                                self.cfg.port
                            ));
                        }
                    }
                },
                Err(e) => return Err(format!("Port 127.0.0.1:{} cannot be used: {e}", self.cfg.port)),
            }
            attempt += 1;
            // Several processes take over at once: retry slightly staggered.
            std::thread::sleep(Duration::from_millis(80 + (std::process::id() as u64 * 7 + attempt * 31) % 120));
        }
    }
}

impl Backend for Link {
    fn call(&self, method: &str, params: Value, timeout: Duration) -> Reply {
        match self.ensure()? {
            Mode::Broker(b) => b.call(method, params, timeout),
            Mode::Remote(r) => r.call(method, params, timeout),
        }
    }
}
