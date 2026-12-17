// The connection to the agents on this computer.
//
// Normal case: native messaging. Chrome starts the `t3-browser-use` program, which connects to
// the broker and holds the pairing token, so there is nothing to copy or configure.
// Manual pairing (options page): a WebSocket to 127.0.0.1:<port> with a token, for an agent that
// runs on another machine and reaches this computer through a forwarded port.
//
// Both carry the same messages: commands {id, method, params, timeoutMs} come in, answers
// {id, result} or {id, error} go out.

import { loadSettings } from './settings.js';

const HOST = 'dev.t3_browser_use.host';
const VERSION = chrome.runtime.getManifest().version;

let handler = async () => {
  throw new Error('not ready');
};
let changed = () => {};

/** `run(method, params, timeoutMs)` handles commands; `onChange()` is called when a state changes. */
export function startLinks(run, onChange) {
  handler = run;
  changed = onChange;
  connectNative();
  connectManual();
}

export function browserName() {
  const brands = navigator.userAgentData?.brands || [];
  const b = brands.find((x) => !/Not.?A.?Brand|Chromium/i.test(x.brand)) || brands.find((x) => /Chromium/i.test(x.brand));
  if (b) return `${b.brand} ${b.version}`;
  const m = /Chrome\/(\d+)/.exec(navigator.userAgent);
  return m ? `Chrome ${m[1]}` : 'Chrome';
}

function dispatch(msg, send) {
  if (msg.id === undefined || !msg.method) return;
  handler(msg.method, msg.params || {}, msg.timeoutMs || 30_000)
    .then((result) => send({ id: msg.id, result }))
    .catch((e) => send({ id: msg.id, error: { message: String(e?.message || e) } }));
}

// ---------------------------------------------------------------- native messaging

// connecting | waiting (no agent running) | connected | replaced | bad_token | no_host | forbidden | error
const native = { state: 'connecting', detail: '', since: 0, port: null, hostVersion: '', diskVersion: '', autoUpdate: null };
let nativePort = null;
let nativeTimer = null;
let nativeRetry = 1000;
const chunks = new Map(); // chunk id → [text, …]

function setNative(state, detail = '') {
  if (state === 'connected' && native.state !== 'connected') native.since = Date.now();
  native.state = state;
  native.detail = detail;
  changed();
}

function connectNative() {
  if (nativePort) return;
  clearTimeout(nativeTimer);
  let p;
  try {
    p = chrome.runtime.connectNative(HOST);
  } catch (e) {
    setNative('no_host', String(e?.message || e));
    return retryNative(15_000);
  }
  nativePort = p;
  if (native.state !== 'waiting') setNative('connecting');
  p.onMessage.addListener((msg) => onNativeMessage(p, msg));
  p.onDisconnect.addListener(() => {
    const err = chrome.runtime.lastError?.message || '';
    if (nativePort === p) nativePort = null;
    chunks.clear();
    if (/not found/i.test(err)) {
      // The program is not installed (or not for this browser).
      setNative('no_host', err);
      return retryNative(15_000);
    }
    if (/forbidden/i.test(err)) {
      setNative('forbidden', err);
      return retryNative(15_000);
    }
    setNative('waiting', err);
    retryNative(nativeRetry);
    nativeRetry = Math.min(nativeRetry * 2, 15_000);
  });
  p.postMessage({ type: 'hello', version: VERSION, browser: browserName() });
}

function retryNative(ms) {
  clearTimeout(nativeTimer);
  nativeTimer = setTimeout(connectNative, ms);
}

function newer(a, b) {
  const x = String(a).split('.').map(Number);
  const y = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  }
  return false;
}

/**
 * `setup` unpacked a newer extension than the one running: load it. Only for the unpacked
 * extension (a store install updates by itself), and once per version.
 */
async function maybeReload(diskVersion) {
  if (!diskVersion || !newer(diskVersion, VERSION)) return;
  const self = await chrome.management.getSelf().catch(() => null);
  if (self?.installType !== 'development') return;
  const { reloadedFor } = await chrome.storage.local.get('reloadedFor');
  if (reloadedFor === diskVersion) return;
  await chrome.storage.local.set({ reloadedFor: diskVersion });
  chrome.runtime.reload();
}

function onNativeMessage(p, msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'host') {
    native.port = msg.port ?? native.port;
    native.hostVersion = msg.hostVersion || native.hostVersion;
    native.diskVersion = msg.extension || native.diskVersion;
    native.autoUpdate = msg.autoUpdate ?? native.autoUpdate;
    nativeRetry = 1000;
    setNative(msg.state || 'error', msg.message || '');
    maybeReload(msg.extension);
    return;
  }
  if (msg.type === 'chunk') {
    // Chrome takes at most 1 MB per message from the program: large commands come in pieces.
    const parts = chunks.get(msg.id) || [];
    parts[msg.seq] = msg.data;
    chunks.set(msg.id, parts);
    if (!msg.last) return;
    chunks.delete(msg.id);
    try {
      msg = JSON.parse(parts.join(''));
    } catch {
      return;
    }
  }
  dispatch(msg, (obj) => {
    try {
      p.postMessage(obj);
    } catch {
      /* the program is gone; the agent gets a connection error from the broker */
    }
  });
}

// ---------------------------------------------------------------- manual pairing (WebSocket)

// off | no_token | connecting | offline | connected | bad_token | replaced
const manual = { state: 'off', detail: '', since: 0, port: null };
let ws = null;
let wsTimer = null;
let wsRetry = 1000;
let wsPing = null;
let wsReplacedUntil = 0;

function setManual(state, detail = '') {
  if (state === 'connected' && manual.state !== 'connected') manual.since = Date.now();
  manual.state = state;
  manual.detail = detail;
  changed();
}

async function connectManual() {
  clearTimeout(wsTimer);
  const { manual: cfg } = await loadSettings();
  manual.port = cfg.port;
  if (!cfg.enabled) {
    if (ws) ws.close();
    ws = null;
    return setManual('off');
  }
  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;
  if (!cfg.token) return setManual('no_token');
  if (manual.state === 'bad_token') return;
  if (manual.state === 'replaced' && Date.now() < wsReplacedUntil) return;
  setManual('connecting');
  let sock;
  try {
    sock = new WebSocket(`ws://127.0.0.1:${cfg.port}/extension`);
  } catch (e) {
    setManual('offline', String(e));
    return retryManual();
  }
  ws = sock;
  sock.onopen = () => sock.send(JSON.stringify({ type: 'hello', token: cfg.token, version: VERSION, browser: browserName(), via: 'manual' }));
  sock.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.type === 'welcome') {
      wsRetry = 1000;
      setManual('connected');
      clearInterval(wsPing);
      // Keeps the service worker awake and shows the broker that we are alive.
      wsPing = setInterval(() => sock.readyState === WebSocket.OPEN && sock.send('{"type":"ping"}'), 20_000);
      return;
    }
    if (msg.type === 'error') {
      manual.detail = msg.message || msg.error || '';
      return;
    }
    dispatch(msg, (obj) => sock.readyState === WebSocket.OPEN && sock.send(JSON.stringify(obj)));
  };
  sock.onerror = () => {};
  sock.onclose = (ev) => {
    if (ws === sock) ws = null;
    clearInterval(wsPing);
    if (ev.code === 4001) return setManual('bad_token');
    if (ev.code === 4002) {
      // Another connection took over: do not push back in at once.
      setManual('replaced');
      wsReplacedUntil = Date.now() + 120_000;
      wsTimer = setTimeout(connectManual, 120_500);
      return;
    }
    setManual('offline');
    retryManual();
  };
}

function retryManual() {
  clearTimeout(wsTimer);
  wsTimer = setTimeout(connectManual, wsRetry);
  wsRetry = Math.min(Math.round(wsRetry * 1.6), 5000);
}

// ---------------------------------------------------------------- for the UI

/** Connect again now (the user asked, or a timer fired). `force` also takes over from another browser. */
export function reconnect(force = false) {
  if (force) {
    wsReplacedUntil = 0;
    if (manual.state === 'bad_token' || manual.state === 'replaced') manual.state = 'offline';
    if (nativePort && native.state === 'replaced') nativePort.postMessage({ type: 'host', cmd: 'reconnect' });
  }
  if (!nativePort) connectNative();
  connectManual();
}

/** Only the program knows which other app is in front; on a Mac it can put that one back there. */
export async function rememberFront() {
  nativePort?.postMessage({ type: 'host', front: 'remember' });
  await new Promise((r) => setTimeout(r, 120));
}
export function bringBack() {
  nativePort?.postMessage({ type: 'host', front: 'back' });
}

/** The daily update: the program on this computer makes it, and remembers the choice. */
export function setAutoUpdate(on) {
  nativePort?.postMessage({ type: 'host', autoUpdate: on });
  native.autoUpdate = on;
}

/** The manual pairing settings changed: start over with them. */
export function restartManual() {
  if (ws) ws.close();
  ws = null;
  manual.state = 'off';
  wsRetry = 1000;
  wsReplacedUntil = 0;
  connectManual();
}

export function linkStatus() {
  const connected = native.state === 'connected' || manual.state === 'connected';
  return {
    // What the user needs to know, in one word.
    state: connected ? 'connected' : manual.state !== 'off' && native.state === 'no_host' ? manual.state : native.state,
    connected,
    native: { ...native },
    manual: { ...manual },
    version: VERSION,
    browser: browserName(),
    extensionId: chrome.runtime.id,
  };
}
