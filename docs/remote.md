# Agent on another machine

Normally agent and browser are on the same computer and find each other by themselves. This
page is about the other case: the agent runs on a server (a remote T3 Code environment, a dev
box, a cloud session) and should use the Chrome on your laptop.

## Today: a forwarded port

The broker runs next to the agent, on the server, and listens on the server's `127.0.0.1`.
Bring that port to your laptop and let the extension connect to it:

```sh
# on your laptop: local port 47912 leads to the broker on the server
ssh -N -L 47912:127.0.0.1:47911 you@server

# on the server: show the token
~/.t3-browser-use/bin/t3-browser-use token
```

In the extension's options, switch on **Manual pairing**, enter port `47912` and the token.
The local connection keeps working next to it; chats from both machines get their own tab
groups.

Limits:

- `upload_file` reads files where the agent runs. Dropping and pasting files works (the bytes
  travel along); setting a file field by path does not, because that path is on the server.
- Whoever can reach the forwarded port and knows the token can drive your browser. Keep the
  forward bound to `127.0.0.1` (the default for `ssh -L`).
- This path is exercised by the end-to-end test with two brokers on one machine, not across a
  real network.

## Planned: a relay, end-to-end encrypted

For "from anywhere, without ssh" a relay server would sit between agent and browser. This is a
design, not code.

```
agent ── MCP ── t3-browser-use ══ wss ══ relay ══ wss ══ extension ── your tabs
                      └────────── encrypted end to end ──────────┘
```

- **Pairing.** The extension shows a short code (or QR). `t3-browser-use pair <code>` on the
  server runs a key exchange (X25519, Noise `XX`) through the relay; both sides show the same
  short fingerprint to compare. The result is a long-term key pair per device.
- **The relay sees nothing.** Commands, page content and screenshots are encrypted between the
  two ends. The relay knows which two devices talk and how much, nothing else. It could be
  self-hosted in one small binary.
- **Per-device approval.** The extension lists paired machines; each can be removed, and each
  can have a stricter default than local agents (for example read only).
- **Presence.** Remote commands only run while the browser is open and the device is not
  paused; nothing queues up while you are away.
- **Why it is not built yet.** A relay turns a local tool into a service: accounts or at least
  abuse limits, uptime, a place where a mistake exposes browsers to the internet. The local
  path and the forwarded port cover most uses without that risk.
