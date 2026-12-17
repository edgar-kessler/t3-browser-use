//! t3-browser-use: MCP server that lets coding agents (T3 Code, Claude Code, Codex …) work in the
//! user's own, signed-in Chrome, in the background, through the extension in `../extension`.
//!
//! Layout: `mcp` (stdio protocol, tools) → `link` (be the broker or talk to it) → `broker` (the
//! one connection to the extension on 127.0.0.1) → `host` (native messaging bridge that Chrome
//! starts) → extension → Chrome. `setup` puts the pieces in place.

/// Print a line for the person at the terminal. Unlike `println!` it does not end the program
/// when nobody reads any more (`t3-browser-use doctor | head`).
#[macro_export]
macro_rules! say {
    ($($arg:tt)*) => {{
        use std::io::Write as _;
        let _ = writeln!(std::io::stdout(), $($arg)*);
    }};
}

pub mod broker;
pub mod config;
pub mod host;
pub mod link;
pub mod mcp;
pub mod setup;
pub mod update;
pub mod ws;

use std::io::{Read, Write};
use std::time::Duration;

/// `GET /status` of the running broker (`None`: there is none).
pub fn fetch_status(port: u16) -> Option<serde_json::Value> {
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let mut s = std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(400)).ok()?;
    s.set_read_timeout(Some(Duration::from_secs(2))).ok()?;
    write!(s, "GET /status HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n").ok()?;
    let mut out = String::new();
    s.read_to_string(&mut out).ok()?;
    let (head, body) = out.split_once("\r\n\r\n")?;
    if !head.starts_with("HTTP/1.1 200") {
        return None;
    }
    serde_json::from_str(body).ok()
}
