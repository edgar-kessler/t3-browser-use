# T3 Browser Use

Let your coding agent work in **your own Chrome**: the one you are signed in to, with your
tabs, cookies and extensions. It works in the background. Chrome does not come to the front,
your current tab stays where it is, and you keep typing.

Made for [T3 Code](https://github.com/pingdotgg/t3code); works with every MCP client (Claude
Code, Codex, Cursor and others).

> An independent open source project. Not affiliated with T3 Code or its makers.

## What you get

- **Your real browser.** No second profile, no embedded browser, no logging in again.
- **In the background.** Each chat gets its own collapsed tab group, named after the chat.
  Clicks, typing and screenshots work in tabs you are not looking at.
- **You decide per website.** Block, read only, or full access. Websites without a rule ask
  you first, or you choose "Allow everything".
- **You see what happens.** On the page: the agent's own pointer, a frame, the chat's name and
  a Stop button. They stay for as long as the agent is at work, also while it thinks and from
  page to page. When it is done, the page and the chat's tab group turn green. In the popup:
  who is working, pause and resume per chat.
- **Several chats at once.** Every chat has its own tabs and its own selected tab.
- **Nothing to configure.** No token to copy. One small program, about 1 MB, no Node.

## Install

**1. The program**

```sh
curl -fsSL https://raw.githubusercontent.com/edgar-kessler/t3-browser-use/main/install.sh | sh
```

This puts everything in `~/.t3-browser-use` and connects it to the Chromium browsers it finds
(Chrome, Brave, Edge, Arc, Vivaldi, Chromium). On Windows, download the zip from the
[releases](https://github.com/edgar-kessler/t3-browser-use/releases), unpack it and run
`t3-browser-use.exe setup`. Building it yourself works too:

```sh
git clone https://github.com/edgar-kessler/t3-browser-use && cd t3-browser-use
cargo run --release --manifest-path server/Cargo.toml -- setup
```

**2. The extension**

Open `chrome://extensions`, switch on **Developer mode**, click **Load unpacked** and choose
`~/.t3-browser-use/extension`.

**3. Your agent**

| Agent | How |
| --- | --- |
| T3 Code | Settings → Tools → add an MCP server named `t3-browser-use`, command `~/.t3-browser-use/bin/t3-browser-use`, args `mcp` |
| Claude Code | `claude mcp add --scope user t3-browser-use -- ~/.t3-browser-use/bin/t3-browser-use mcp` |
| Codex | `codex mcp add t3-browser-use -- ~/.t3-browser-use/bin/t3-browser-use mcp` |
| Others | command `~/.t3-browser-use/bin/t3-browser-use`, args `["mcp"]` (use the full path) |

Start a new chat and ask for something in the browser: *"Open our staging site and check that
the login form works."* `t3-browser-use doctor` tells you what is missing if it does not.

## Permissions

Click the extension's icon to choose what agents may do on websites without a rule:

| Mode | What it means |
| --- | --- |
| **Ask me** (default) | The first time an agent wants a website, you choose: Block, Read only or Allow. |
| **Read only** | Agents can read every website. They ask before they click or type. |
| **Allow everything** | Agents can read, click and type everywhere. Blocked websites stay blocked. |

Rules per website live on the options page. A rule covers subdomains (`github.com` includes
`gist.github.com`). `localhost` and `127.0.0.1` start with full access, so your dev server works
right away; remove the rule if you do not want that.

| Level | The agent can |
| --- | --- |
| Blocked | nothing |
| Read only | open the page, read it, scroll, take screenshots, read console and network |
| Full access | also click, type, press keys, upload files, run scripts, answer dialogs |

Only the popup and the options page can approve anything. An agent cannot approve itself, and
neither can a web page.

## Tools

`open` `tabs` `select_tab` `show_tab` `navigate` `snapshot` `click` `type` `press_key` `fill_form`
`select_option` `hover` `scroll` `drag` `upload_file` `wait_for` `screenshot` `evaluate`
`handle_dialog` `console_logs` `network_requests` `downloads` `close_tab` `status`

`snapshot` returns the page as a short list of interactive elements with refs
(`k3f.12 button "Send"`), so the agent clicks by ref and needs no screenshot for most steps.
Only `show_tab` brings a tab to the front, and agents are told to use it only when you ask.

## How it works

```
agent (T3 Code, Claude Code …)
   │  MCP over stdio
t3-browser-use mcp ──┐          one per chat
t3-browser-use mcp ──┤→ broker on 127.0.0.1:47911 (the first process; others share it)
                     │
              t3-browser-use (native messaging host, started by Chrome)
                     │
              the extension → your tabs
```

- Chrome starts the program itself through
  [native messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging).
  The pairing token stays on disk and never enters the browser.
- The broker listens on `127.0.0.1` only, checks the `Origin` and `Host` of every connection and
  requires the token. Web pages cannot connect to it.
- Page content reaches the agent marked as untrusted data, and agents are told not to follow
  instructions found in it.
- More in [docs/security.md](docs/security.md).

## Good to know

- **Chrome's debugging bar.** While an agent works, Chrome shows "T3 Browser Use started
  debugging this browser". That is Chrome's notice for the way real clicks and typing reach a
  page. It disappears two minutes after the agent's last action.
- **When an agent counts as done.** Inside T3 Code the chat itself says so: the page and the tab
  group turn green a few seconds after the chat's turn ends. Other clients do not tell, so
  there an agent counts as done after 45 seconds without a browser action.
- **Where agents work.** By default in a collapsed tab group in the window you use. The options
  page can give them a window of their own instead.
- **Two browser profiles.** One is connected at a time; the popup of the other offers "Use this
  browser".
- **Agent on another machine.** Possible today through a forwarded port, see
  [docs/remote.md](docs/remote.md). A hosted relay is designed there but not built.
- **Tested on** macOS with Chrome 158. Linux should work the same way. Windows support is
  written but untested; reports are welcome.

## Uninstall

```sh
~/.t3-browser-use/bin/t3-browser-use uninstall --all
```

Then remove the extension in `chrome://extensions` and the MCP server entry in your agent.

## Development

```sh
cd server && cargo test                      # protocol, broker, native host, setup
node e2e/run.mjs --chrome "<Chrome for Testing>"   # real binary + real extension, headless
```

The end-to-end test starts a throwaway headless Chrome with a temporary profile. It never
touches your own browser. Chrome for Testing:
`npx @puppeteer/browsers install chrome@stable`.

Layout: `server/` (Rust: MCP server, broker, native messaging host, setup), `extension/`
(Manifest V3, plain JavaScript, no build step), `e2e/`, `docs/`.

## License

MIT or Apache-2.0, at your option.
