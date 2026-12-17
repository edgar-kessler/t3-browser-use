//! `t3-browser-use`: see `t3-browser-use --help`.

use std::io::{BufRead, Write};
use std::process::{Command, ExitCode, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use t3_browser_use::config::{self, Config};
use t3_browser_use::link::Link;
use t3_browser_use::mcp::Session;
use t3_browser_use::{broker, fetch_status, host, mcp, say, setup, update};

const HELP: &str = "t3-browser-use: let coding agents work in your own Chrome, in the background (MCP over stdio)

USAGE:
  t3-browser-use setup        install: copy the binary, unpack the extension, connect Chrome
        --port <n>            use another port on 127.0.0.1 (default 47911)
        --extension-id <id>   also allow an extension with this id (self-packed builds)
  t3-browser-use update       install the latest release, if it is newer (also happens by itself, once a day)
        --auto on|off         switch the daily update on or off
  t3-browser-use doctor       check the setup and say what is missing
  t3-browser-use [mcp]        MCP server over stdio (this is what agents start)
  t3-browser-use status       is a broker running, is the extension connected?
  t3-browser-use token        show the pairing token (only for manual pairing)
  t3-browser-use token --new  make a new token
  t3-browser-use serve        only run the broker (foreground, for testing)
  t3-browser-use uninstall    remove the program files and the connection to Chrome
        --all                 also remove the token and settings

ENVIRONMENT:
  T3_BROWSER_USE_PORT    port on 127.0.0.1 (default 47911)
  T3_BROWSER_USE_HOME    folder for token, binary and extension (default ~/.t3-browser-use)
  T3_BROWSER_USE_LABEL   name of this agent in the browser (default: the T3 Code thread title)

https://github.com/edgar-kessler/t3-browser-use";

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    // Chrome starts the native messaging host with the extension's origin as first argument.
    if let Some(origin) = args.first().filter(|a| a.starts_with("chrome-extension://")) {
        return host::run(origin);
    }
    match args.first().map(String::as_str) {
        None | Some("mcp") => run_mcp(),
        Some("setup") => match setup::parse_options(&args[1..]).and_then(|o| setup::setup(&o)) {
            Ok(()) => ExitCode::SUCCESS,
            Err(e) => {
                eprintln!("t3-browser-use setup: {e}");
                ExitCode::FAILURE
            }
        },
        Some("update") => {
            let result = match args[1..].iter().map(String::as_str).collect::<Vec<_>>()[..] {
                [] => update::update(),
                ["--auto", v @ ("on" | "off")] => {
                    update::set_automatic(v == "on").map(|()| format!("daily update: {v}")).map_err(|e| e.to_string())
                }
                _ => Err("use `update` or `update --auto on|off`".into()),
            };
            match result {
                Ok(text) => {
                    say!("{text}");
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    eprintln!("t3-browser-use update: {e}");
                    ExitCode::FAILURE
                }
            }
        }
        Some("doctor") => {
            if setup::doctor() {
                ExitCode::SUCCESS
            } else {
                ExitCode::FAILURE
            }
        }
        Some("uninstall") => {
            setup::uninstall(args.iter().any(|a| a == "--all"));
            ExitCode::SUCCESS
        }
        Some("token") => match config::token(args.iter().any(|a| a == "--new")) {
            Ok(t) => {
                say!("{t}");
                ExitCode::SUCCESS
            }
            Err(e) => {
                eprintln!("t3-browser-use: cannot read or write the token in {}: {e}", config::home().display());
                ExitCode::FAILURE
            }
        },
        Some("status") => match fetch_status(config::port()) {
            Some(s) => {
                say!("{}", serde_json::to_string_pretty(&s).unwrap_or_default());
                if s["extension"]["connected"].as_bool() == Some(true) { ExitCode::SUCCESS } else { ExitCode::from(3) }
            }
            None => {
                say!("No broker on 127.0.0.1:{}. It starts with the first agent (or `t3-browser-use serve`).", config::port());
                ExitCode::from(2)
            }
        },
        Some("serve") => serve(),
        Some("-h" | "--help" | "help") => {
            say!("{HELP}");
            ExitCode::SUCCESS
        }
        Some("-V" | "--version") => {
            say!("t3-browser-use {}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        Some(other) => {
            eprintln!("t3-browser-use: unknown command '{other}'. Help: `t3-browser-use --help`");
            ExitCode::from(2)
        }
    }
}

fn load() -> Option<Config> {
    match Config::load() {
        Ok(c) => Some(c),
        Err(e) => {
            eprintln!("t3-browser-use: cannot read or write the token in {}: {e}", config::home().display());
            None
        }
    }
}

fn serve() -> ExitCode {
    let Some(cfg) = load() else { return ExitCode::FAILURE };
    match broker::Broker::bind(&cfg) {
        Ok(b) => {
            eprintln!("t3-browser-use: broker runs on 127.0.0.1:{}. Ctrl+C ends it.", b.port());
            loop {
                std::thread::sleep(Duration::from_secs(3600));
            }
        }
        Err(e) => {
            eprintln!("t3-browser-use: port {} is not free ({e}). Is a broker already running? `t3-browser-use status`", cfg.port);
            ExitCode::FAILURE
        }
    }
}

/// What T3 Code knows about the chat this process belongs to. Inside T3 Code every chat is a
/// thread: its title is the name the user knows it by, and its state says whether the agent is
/// still at work.
struct Thread {
    cli: String,
    thread: String,
    /// Milliseconds since `start` of the last title lookup (0: never).
    last: AtomicU64,
    /// Milliseconds since `start` of the last tool call.
    last_call: AtomicU64,
    following: AtomicBool,
    start: Instant,
}

struct ThreadInfo {
    title: Option<String>,
    running: bool,
}

/// After this many seconds without a tool call the chat's state is asked for (then every 20 s,
/// and no longer after ten minutes: an agent that has not touched the browser for that long is
/// done with it). Each question starts T3 Code's command line once, so there are none while
/// tools are in use.
const ASK_AFTER: [u64; 5] = [6, 12, 20, 30, 42];

impl Thread {
    fn from_env() -> Option<Thread> {
        let thread = std::env::var("T3CODE_THREAD_ID").ok().filter(|s| !s.is_empty())?;
        let cli = std::env::var("T3CODE_CLI_PATH").ok().filter(|s| !s.is_empty())?;
        Some(Thread {
            cli,
            thread,
            last: AtomicU64::new(0),
            last_call: AtomicU64::new(0),
            following: AtomicBool::new(false),
            start: Instant::now(),
        })
    }

    fn now(&self) -> u64 {
        self.start.elapsed().as_millis() as u64 + 1
    }

    fn lookup(&self) -> Option<ThreadInfo> {
        let mut child = Command::new(&self.cli)
            .args(["thread", "show", &self.thread, "--json"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        // Never hang on the CLI.
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match child.try_wait() {
                Ok(Some(_)) => break,
                Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(25)),
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
            }
        }
        let out = child.wait_with_output().ok()?;
        let v: serde_json::Value = serde_json::from_slice(&out.stdout).ok()?;
        let t = v.get("thread").filter(|t| t.is_object())?;
        Some(ThreadInfo {
            title: t["title"].as_str().map(str::to_string),
            running: t["status"].as_str() == Some("running") || t["activeRunId"].is_string(),
        })
    }

    /// Look the title up when it was never asked or is older than five minutes. Only chats that
    /// use the browser pay for this. The first lookup is waited for (briefly), so that the tab
    /// group carries the right name from the start.
    fn refresh(self: &Arc<Self>, session: &Arc<mcp::Server<Link>>) {
        let now = self.now();
        let last = self.last.load(Ordering::Relaxed);
        if last != 0 && now - last < 300_000 {
            return;
        }
        if self.last.compare_exchange(last, now, Ordering::Relaxed, Ordering::Relaxed).is_err() {
            return;
        }
        let (me, server) = (self.clone(), session.clone());
        let worker = std::thread::spawn(move || {
            if let Some(title) = me.lookup().and_then(|i| i.title) {
                server.session().set_label(&title);
            }
        });
        if last == 0 {
            let deadline = Instant::now() + Duration::from_millis(1500);
            while !worker.is_finished() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    }

    /// A tool was used: follow the chat from here. While it runs, the extension hears so and the
    /// page keeps showing that the agent is at work; when it ends, the page shows that it is done.
    fn follow(self: &Arc<Self>, server: &Arc<mcp::Server<Link>>) {
        self.last_call.store(self.now(), Ordering::Relaxed);
        if self.following.swap(true, Ordering::AcqRel) {
            return;
        }
        let (me, server) = (self.clone(), server.clone());
        std::thread::spawn(move || {
            let mut call = 0;
            let mut asked = 0usize;
            let mut told_done = false;
            let mut failures = 0;
            loop {
                std::thread::sleep(Duration::from_millis(500));
                let latest = me.last_call.load(Ordering::Relaxed);
                if latest != call {
                    (call, asked, told_done) = (latest, 0, false);
                }
                let quiet = me.now().saturating_sub(call) / 1000;
                if quiet > 10 * 60 || failures >= 3 {
                    break;
                }
                let due = ASK_AFTER.get(asked).copied().unwrap_or_else(|| ASK_AFTER[4] + 20 * (asked as u64 - 4));
                if told_done || quiet < due {
                    continue;
                }
                asked += 1;
                match me.lookup() {
                    Some(info) => {
                        failures = 0;
                        if info.running {
                            server.tell("session_alive");
                        } else if me.last_call.load(Ordering::Relaxed) == call {
                            server.tell("session_done");
                            told_done = true;
                        }
                    }
                    None => failures += 1,
                }
            }
            me.following.store(false, Ordering::Release);
        });
    }
}

fn session_from_env() -> Session {
    let label = std::env::var("T3_BROWSER_USE_LABEL").ok().filter(|s| !s.trim().is_empty());
    let id = match std::env::var("T3CODE_THREAD_ID").ok().filter(|s| !s.is_empty()) {
        // One session per T3 Code thread: it survives a restart of the agent process.
        Some(thread) => format!("t3:{thread}"),
        None => format!("p:{}", config::random_hex(6)),
    };
    match label {
        Some(l) => Session::new(id, l.trim(), true),
        None => Session::new(id, "", false),
    }
}

fn run_mcp() -> ExitCode {
    let Some(cfg) = load() else { return ExitCode::FAILURE };
    let fixed_label = std::env::var("T3_BROWSER_USE_LABEL").is_ok_and(|s| !s.trim().is_empty());
    let server = Arc::new(mcp::Server::with_session(Link::new(cfg), session_from_env()));
    let thread = Thread::from_env().map(Arc::new);
    // Connect right away and keep watch in the background: when the broker process of another
    // agent disappears, this process takes over, so the extension is quickly connected again.
    {
        let s = server.clone();
        std::thread::spawn(move || {
            loop {
                s.backend().warm_up();
                std::thread::sleep(Duration::from_secs(2));
            }
        });
    }
    let out = Arc::new(Mutex::new(std::io::stdout()));
    let write = |out: &Mutex<std::io::Stdout>, reply: String| {
        let mut o = out.lock().unwrap();
        writeln!(o, "{reply}").and_then(|_| o.flush()).is_ok()
    };
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        if mcp::is_tool_call(&line) {
            // Tools run concurrently (otherwise wait_for blocks everything else).
            let (s, out, thread) = (server.clone(), out.clone(), thread.clone());
            std::thread::spawn(move || {
                if let Some(t) = thread.as_ref().filter(|_| !fixed_label) {
                    t.refresh(&s);
                }
                if let Some(reply) = s.handle_line(&line) {
                    write(&out, reply);
                }
                if let Some(t) = &thread {
                    t.follow(&s);
                }
            });
        } else if let Some(reply) = server.handle_line(&line)
            && !write(&out, reply)
        {
            break;
        }
    }
    ExitCode::SUCCESS
}
