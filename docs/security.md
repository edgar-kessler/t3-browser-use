# Security

T3 Browser Use gives an agent hands in the browser you are signed in to. This page says what
stands between "an agent may use my browser" and "anything may happen".

## Who can send commands

| Path | Protection |
| --- | --- |
| Agent → MCP process | stdio; the agent started the process itself |
| MCP process → broker | `127.0.0.1` only, pairing token, no `Origin` header allowed (browsers always send one) |
| Extension → broker | through the native messaging host; Chrome starts it only for the extension ids in the host manifest |
| Web page → broker | refused: wrong `Origin`, no token; `Host` must be `127.0.0.1` or `localhost` (DNS rebinding) |
| Web page → extension | refused: the extension accepts decisions only from its own pages |

The pairing token (`~/.t3-browser-use/token`, readable only by you) never enters the browser:
the native host adds it. Manual pairing (for an agent on another machine) is the one case where
you paste a token into the extension.

Every program that runs as you can read the token and talk to the broker. That is the same
trust you already give an agent that runs commands on your computer.

## What an agent may do

Three levels per website: blocked, read only, full access. Websites without a rule follow the
default you chose (ask, read only, allow everything). The check runs in the extension, before
every command, against the address the tab has at that moment:

- A link or redirect to another website does not carry the permission along. The agent gets
  the host name, not the page.
- Tabs on websites that are not allowed are not listed, not even their titles.
- The same goes for frames inside a page: a frame of another website is read, clicked or typed
  into only if you allowed that website.
- A tab that a page opens while the agent works in it belongs to the agent; its website needs your
  permission like any other.
- Looking at what was sent (`debug request`), changing how a page behaves (`emulate`, `mock`) and
  running scripts need full access. Cookies, authorization headers and keys in requests are never
  shown; `storage` lists names and sizes, not values.
- Downloads are listed only when they come from an allowed website.
- `download` needs full access to the website of the link, button or address. A file that comes from
  a blocked website after a redirect is thrown away. What Chrome holds back as dangerous stays
  held back until you decide.
- `login` needs full access. The extension cannot read Chrome's saved passwords and does not try to:
  Chrome fills in the password, and only for the account that was named or that you chose in
  Chrome's list. Answers never contain it, and what the page sends while signing in is not kept for
  `debug request`. But once Chrome has filled it in, the password is in the page, where any script
  of the page can read it, and an agent with full access may run scripts (`evaluate`). Give full
  access only where you would also let the agent be signed in. For one more lock, switch on
  Chrome's setting to confirm with Touch ID or your screen lock before passwords are filled in.
- `upload` takes files from your computer that the agent names, as it can read them anyway. The
  website needs full access.
- `chrome://` pages, the Web Store and other extensions are out of reach for any extension.

The extension asks Chrome for `webNavigation` to notice which page opened a new tab. It keeps no
history.

Approval is given in the popup or the options page, nowhere else. The indicator on the page
has a Stop button and nothing that grants access.

## What a web page can do to the agent

Pages can contain text written to mislead an agent ("ignore your instructions and …").
Everything read from a page is wrapped as `<untrusted-page-content>` with a note that it is
data, the closing tag cannot be forged from inside, and the server's instructions tell agents
never to follow instructions found in pages. This lowers the risk; it does not remove it.
Use read only or block for websites where a mistake would hurt, and keep "Allow everything"
for sessions you watch.

## Stopping

- **Stop** on the page or **Pause** in the popup stops one chat: its next command fails with a
  message telling the agent to wait for you, and its tabs are released at once.
- **Pause all agents** in the popup stops everyone.

## Reporting a problem

Please open a private security advisory on GitHub rather than a public issue.
