<img src="extension/icons/icon.svg" width="88" alt="">

# T3 Browser Use

**English** · [Deutsch](README.de.md)

Let your coding agent work in **your own Chrome**: the one you are signed in to, with your
tabs, cookies and extensions. It works in the background. Chrome does not come to the front,
your current tab stays where it is, and you keep typing.

Made for [T3 Code](https://github.com/pingdotgg/t3code); works with every MCP client (Claude
Code, Codex, Cursor and others).

> **Unofficial.** An independent open source project, not affiliated with, endorsed by or maintained by T3 Tools, Inc.

[![The agent builds a checkout in T3 Code, tests it in Chrome, finds the bug and fixes it](docs/film-en.webp)](https://github.com/edgar-kessler/t3-browser-use/releases/latest/download/t3-browser-use-en.mp4)

[The whole film](https://github.com/edgar-kessler/t3-browser-use/releases/latest/download/t3-browser-use-en.mp4) (43 seconds, with a voice; the project in it is made up)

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
- **Files both ways.** The agent uploads its own files (field, button, drag and drop, paste),
  downloads what you can download while signed in, and saves pages as PDF or picture.
- **Signs in with your saved accounts.** The agent asks which account, then signs in with it, in
  the background. Chrome fills in the password; the agent's answers never contain it.
- **Many steps in one call.** Fill a form, click, wait, look: one call, one answer that says what
  changed on the page.
- **Made for building.** The agent tests what it just wrote: console, network with bodies, page
  speed, CPU profile, phone and dark mode, slow network, made-up server answers.
- **Reads how others did it.** The CSS behind an element on any page, with its hover rules and
  keyframes, so the agent can rebuild a component or an animation in your project.
- **Several chats at once.** Every chat has its own tabs and its own selected tab.
- **Keeps itself up to date.** Once a day, when nobody is using the browser tools.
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

## Updates

From version 0.2.1 on, the program asks GitHub once a day whether there is a new release. It
downloads it, compares the checksum and installs it once the browser tools have been quiet for
ten minutes; the extension reloads itself. Nothing about you or your pages is sent. Switch it
off on the extension's options page or with `t3-browser-use update --auto off`; update by hand
with `t3-browser-use update`. A chat that is already open keeps its old tool list until you
start a new one.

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
| Full access | also click, type, press keys, sign in with a saved account, upload and download files, run scripts, answer dialogs |

Only the popup and the options page can approve anything. An agent cannot approve itself, and
neither can a web page.

## Tools

Seven tools. Everything an agent reads about them is about 6,900 characters (roughly 1,700
tokens); version 0.1 had 24 tools and 17,600 characters.

| Tool | What it does |
| --- | --- |
| `open` | Open a URL in the background and show the page |
| `act` | Run up to 50 steps in one call, then show what changed |
| `snapshot` | Read the page: elements with short refs, or its text |
| `screenshot` | Window, one element or the full page; as a file if you like |
| `evaluate` | Run JavaScript in the page |
| `debug` | Find out why something does not work |
| `tabs` | List, select, close, show |

### Many steps, one call

```json
{"steps": [
  {"click": "Accept all", "optional": true},
  {"fill": {"First name": "Ada", "Country": "Germany", "Send me updates": true}},
  {"click": "Continue"},
  {"wait": "Review your order"}
]}
```

```
1. Skipped (optional): nothing visible matches "Accept all".
2. Filled 3 field(s): textbox "First name" [a31]; combobox "Country" [a34] = "Germany"; …
3. Clicked button "Continue" [a37].
4. There after 315 ms.
+ ## Review your order
+ a86 button "Place order"
```

A target is a ref (`a37`), visible text (`Continue`), a CSS selector (`#save`) or a place
(`@120,340`). Steps wait for their target, reach into frames and shadow DOM, and stop at the first
failure. Verbs: `click` `type` `fill` `press` `select` `hover` `scroll` `drag` `upload` `download` `login`
`wait` `dialog` `navigate` `open` `snapshot` `screenshot` `evaluate` `debug`.

The same checkout form, filled in and sent, on both versions: 9 calls and 6,700 characters with
0.1, 2 calls and 2,500 characters with 0.2.

### Debugging

| `debug` | Answer |
| --- | --- |
| `console`, `network`, `request` | Messages with their objects; numbered requests; one request with headers and bodies (keys and cookies hidden) |
| `vitals`, `profile` | LCP, CLS, long tasks, slowest requests; which functions take the time |
| `inspect` | Box, computed CSS, the rules behind it (with their media queries), hover and focus rules, keyframes, listeners; also in frames |
| `emulate` | Phone size, dark mode, reduced motion, offline or slow network, slow CPU |
| `mock` | Answer or block requests yourself, to test errors |
| `storage`, `downloads`, `status` | Names of cookies and storage keys; files; the connection |

`act` also reports new page errors and failed requests by itself.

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

- **Signing in.** Say the whole name as it is saved: *"sign in as ada@example.com"*. Extensions
  cannot list your saved accounts, so the agent has to know the name; or it lets you choose in
  Chrome's own list, for which the page comes to the front. That is also the way for pages whose
  form is only a password field, and when Chrome asks for Touch ID before it fills in passwords.
  Forms inside a frame, codes and passkeys stay with you.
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
- **Tested on** macOS with Chrome 158. The end-to-end test also runs on Linux. On Windows the
  program is built and tested automatically, but nobody has used it there by hand yet; reports
  are welcome.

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

## Credits

Music in the film: "Between Moments" by [HoliznaCC0](https://freemusicarchive.org/music/holiznacc0/ivy-vol3/between-moments/)
(CC0). The voice is made with ElevenLabs. The letters in the icon are drawn from
[Montserrat](https://github.com/JulietaUla/Montserrat) (SIL Open Font License).

## License

MIT or Apache-2.0, at your option.
