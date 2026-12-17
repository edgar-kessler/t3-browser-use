//! A small HTTP/1.1 and WebSocket (RFC 6455) implementation on `std::net`, just enough for the
//! broker: read requests, answer `/status`, upgrade connections, exchange text messages.
//! Server and client side (further MCP processes, the native host and the tests are clients).

use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::TcpStream;

use base64::Engine;
use sha1::{Digest, Sha1};

/// Largest accepted message (full-page screenshots as base64 fit).
pub const MAX_MESSAGE: usize = 64 * 1024 * 1024;
const GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/// Headers of an HTTP request (names in lower case).
#[derive(Debug, Default)]
pub struct Request {
    pub method: String,
    pub path: String,
    pub headers: HashMap<String, String>,
}

impl Request {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).map(String::as_str)
    }

    /// Path without the query.
    pub fn route(&self) -> &str {
        self.path.split('?').next().unwrap_or("")
    }

    pub fn is_upgrade(&self) -> bool {
        self.header("upgrade").is_some_and(|u| u.eq_ignore_ascii_case("websocket")) && self.header("sec-websocket-key").is_some()
    }
}

/// Reads the request line and the headers (at most 16 KiB).
pub fn read_request(r: &mut BufReader<TcpStream>) -> io::Result<Request> {
    let mut req = Request::default();
    let mut total = 0usize;
    let mut first = true;
    loop {
        let mut line = String::new();
        let n = r.read_line(&mut line)?;
        if n == 0 {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "connection closed before the end of the headers"));
        }
        total += n;
        if total > 16 * 1024 {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "headers too long"));
        }
        let line = line.trim_end_matches(['\r', '\n']);
        if first {
            let mut parts = line.split(' ');
            req.method = parts.next().unwrap_or("").to_string();
            req.path = parts.next().unwrap_or("").to_string();
            first = false;
            continue;
        }
        if line.is_empty() {
            return Ok(req);
        }
        if let Some((k, v)) = line.split_once(':') {
            req.headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
}

/// Plain HTTP response (the connection is closed afterwards).
pub fn respond(stream: &mut TcpStream, status: &str, content_type: &str, body: &str) -> io::Result<()> {
    write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )?;
    stream.flush()
}

fn accept_key(key: &str) -> String {
    let mut h = Sha1::new();
    h.update(key.as_bytes());
    h.update(GUID.as_bytes());
    base64::engine::general_purpose::STANDARD.encode(h.finalize())
}

/// Server side: upgrade the request to a WebSocket.
pub fn accept(stream: TcpStream, reader: BufReader<TcpStream>, req: &Request) -> io::Result<(WsReader, WsWriter)> {
    let key = req.header("sec-websocket-key").unwrap_or("");
    let mut w = stream;
    write!(
        w,
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n\r\n",
        accept_key(key)
    )?;
    w.flush()?;
    Ok((WsReader { r: reader, close_code: None }, WsWriter { w, mask: false, rng: seed() }))
}

/// Client side: connect to `ws://addr/path`. `origin` sets the header a browser would send
/// (the native host passes the extension's origin on).
pub fn connect(addr: &str, path: &str, origin: Option<&str>) -> io::Result<(WsReader, WsWriter)> {
    let stream = TcpStream::connect(addr)?;
    stream.set_nodelay(true).ok();
    let mut rng = seed();
    let key_bytes: Vec<u8> = (0..16).map(|_| next(&mut rng) as u8).collect();
    let key = base64::engine::general_purpose::STANDARD.encode(key_bytes);
    let mut w = stream.try_clone()?;
    let origin = origin.map(|o| format!("Origin: {o}\r\n")).unwrap_or_default();
    write!(
        w,
        "GET {path} HTTP/1.1\r\nHost: {addr}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n{origin}\r\n"
    )?;
    w.flush()?;
    let mut r = BufReader::new(stream);
    let mut status = String::new();
    r.read_line(&mut status)?;
    let mut accept = String::new();
    loop {
        let mut line = String::new();
        if r.read_line(&mut line)? == 0 {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "handshake aborted"));
        }
        let line = line.trim_end();
        if line.is_empty() {
            break;
        }
        if let Some((k, v)) = line.split_once(':')
            && k.trim().eq_ignore_ascii_case("sec-websocket-accept")
        {
            accept = v.trim().to_string();
        }
    }
    if !status.contains(" 101 ") {
        return Err(io::Error::new(io::ErrorKind::ConnectionRefused, format!("handshake rejected: {}", status.trim())));
    }
    if accept != accept_key(&key) {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "wrong Sec-WebSocket-Accept"));
    }
    Ok((WsReader { r, close_code: None }, WsWriter { w, mask: true, rng }))
}

/// What arrives when reading.
#[derive(Debug, PartialEq)]
pub enum Msg {
    Text(String),
    Ping(Vec<u8>),
    Close,
}

pub struct WsReader {
    r: BufReader<TcpStream>,
    /// Status code of the close frame, once `recv` returned `Msg::Close`.
    pub close_code: Option<u16>,
}

impl WsReader {
    pub fn set_read_timeout(&self, t: Option<std::time::Duration>) -> io::Result<()> {
        self.r.get_ref().set_read_timeout(t)
    }

    /// Next complete message (fragments are joined, pongs skipped).
    pub fn recv(&mut self) -> io::Result<Msg> {
        let mut buf: Vec<u8> = Vec::new();
        let mut in_message = false;
        loop {
            let (fin, opcode, payload) = self.frame()?;
            match opcode {
                0x8 => {
                    if payload.len() >= 2 {
                        self.close_code = Some(u16::from_be_bytes([payload[0], payload[1]]));
                    }
                    return Ok(Msg::Close);
                }
                0x9 => return Ok(Msg::Ping(payload)),
                0xA => continue,
                0x1 | 0x2 if !in_message => {
                    buf = payload;
                    in_message = true;
                }
                0x0 if in_message => {
                    if buf.len() + payload.len() > MAX_MESSAGE {
                        return Err(io::Error::new(io::ErrorKind::InvalidData, "message too large"));
                    }
                    buf.extend_from_slice(&payload);
                }
                _ => return Err(io::Error::new(io::ErrorKind::InvalidData, "unexpected WebSocket frame")),
            }
            if fin {
                return String::from_utf8(buf).map(Msg::Text).map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "not UTF-8"));
            }
        }
    }

    fn frame(&mut self) -> io::Result<(bool, u8, Vec<u8>)> {
        let mut h = [0u8; 2];
        self.r.read_exact(&mut h)?;
        let fin = h[0] & 0x80 != 0;
        let opcode = h[0] & 0x0f;
        let masked = h[1] & 0x80 != 0;
        let mut len = (h[1] & 0x7f) as u64;
        if len == 126 {
            let mut b = [0u8; 2];
            self.r.read_exact(&mut b)?;
            len = u16::from_be_bytes(b) as u64;
        } else if len == 127 {
            let mut b = [0u8; 8];
            self.r.read_exact(&mut b)?;
            len = u64::from_be_bytes(b);
        }
        if len > MAX_MESSAGE as u64 {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "frame too large"));
        }
        let mut mask = [0u8; 4];
        if masked {
            self.r.read_exact(&mut mask)?;
        }
        let mut payload = vec![0u8; len as usize];
        self.r.read_exact(&mut payload)?;
        if masked {
            for (i, b) in payload.iter_mut().enumerate() {
                *b ^= mask[i % 4];
            }
        }
        Ok((fin, opcode, payload))
    }
}

pub struct WsWriter {
    w: TcpStream,
    mask: bool,
    rng: u64,
}

impl WsWriter {
    pub fn send_text(&mut self, text: &str) -> io::Result<()> {
        self.frame(0x1, text.as_bytes())
    }

    pub fn send_pong(&mut self, payload: &[u8]) -> io::Result<()> {
        self.frame(0xA, payload)
    }

    pub fn send_ping(&mut self) -> io::Result<()> {
        self.frame(0x9, b"")
    }

    /// Close with code and reason (e.g. 4001 = wrong token).
    pub fn close(&mut self, code: u16, reason: &str) {
        let mut p = code.to_be_bytes().to_vec();
        p.extend_from_slice(&reason.as_bytes()[..reason.len().min(120)]);
        let _ = self.frame(0x8, &p);
        let _ = self.w.shutdown(std::net::Shutdown::Both);
    }

    /// Cut the connection (the reading thread wakes up too).
    pub fn shutdown(&self) {
        let _ = self.w.shutdown(std::net::Shutdown::Both);
    }

    fn frame(&mut self, opcode: u8, payload: &[u8]) -> io::Result<()> {
        let mut out = Vec::with_capacity(payload.len() + 14);
        out.push(0x80 | opcode);
        let m = if self.mask { 0x80 } else { 0 };
        let n = payload.len();
        if n < 126 {
            out.push(m | n as u8);
        } else if n <= u16::MAX as usize {
            out.push(m | 126);
            out.extend_from_slice(&(n as u16).to_be_bytes());
        } else {
            out.push(m | 127);
            out.extend_from_slice(&(n as u64).to_be_bytes());
        }
        if self.mask {
            let key = (next(&mut self.rng) as u32).to_be_bytes();
            out.extend_from_slice(&key);
            out.extend(payload.iter().enumerate().map(|(i, b)| b ^ key[i % 4]));
        } else {
            out.extend_from_slice(payload);
        }
        self.w.write_all(&out)?;
        self.w.flush()
    }
}

/// Randomness for masks and handshake keys (need not be cryptographic).
fn seed() -> u64 {
    let mut b = [0u8; 8];
    if getrandom::fill(&mut b).is_err() {
        let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
        return t.as_nanos() as u64 | 1;
    }
    u64::from_le_bytes(b) | 1
}

fn next(s: &mut u64) -> u64 {
    // xorshift64*
    *s ^= *s >> 12;
    *s ^= *s << 25;
    *s ^= *s >> 27;
    s.wrapping_mul(0x2545_F491_4F6C_DD1D)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accept_key_matches_rfc_example() {
        assert_eq!(accept_key("dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
    }

    #[test]
    fn roundtrip_small_and_large_messages() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        let server = std::thread::spawn(move || {
            let (s, _) = listener.accept().unwrap();
            let mut r = BufReader::new(s.try_clone().unwrap());
            let req = read_request(&mut r).unwrap();
            assert_eq!(req.route(), "/x");
            let (mut rd, mut wr) = accept(s, r, &req).unwrap();
            loop {
                match rd.recv().unwrap() {
                    Msg::Text(t) => wr.send_text(&t).unwrap(),
                    Msg::Ping(p) => wr.send_pong(&p).unwrap(),
                    Msg::Close => break,
                }
            }
        });
        let (mut rd, mut wr) = connect(&addr, "/x?y=1", None).unwrap();
        for n in [0usize, 5, 125, 126, 300, 70_000] {
            let s: String = "ä".repeat(n);
            wr.send_text(&s).unwrap();
            assert_eq!(rd.recv().unwrap(), Msg::Text(s));
        }
        wr.close(1000, "done");
        server.join().unwrap();
    }
}
