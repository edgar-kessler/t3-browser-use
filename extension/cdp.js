// chrome.debugger (CDP): real mouse and keyboard input, screenshots, console, dialogs and
// network, per tab. Attached on first use, detached after two idle minutes.

const DETACH_AFTER_MS = 120_000;
const LOG_LIMIT = 500;
const REQUEST_LIMIT = 300;

const attached = new Map(); // tabId → timer for detaching
const logs = new Map(); // tabId → [{level, text, at, ts}]
const waiters = []; // {tabId, method, resolve, timer}
export const dialogs = new Map(); // tabId → {type, message, defaultPrompt, url}
const requests = new Map(); // tabId → Map(requestId → entry), oldest first
let requestNumber = 0;
/** What the agent set up for a tab (debug: emulate, mock); put back when the debugger attaches again. */
const setups = new Map(); // tabId → {emulate, mocks: [{url, status, body, type, block}]}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function attach(tabId) {
  if (attached.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (e) {
    const m = String(e?.message || e);
    if (!/already attached/i.test(m)) throw e;
    // After a restart of the service worker we may still be attached.
    await chrome.debugger.detach({ tabId }).catch(() => {});
    await chrome.debugger.attach({ tabId }, '1.3');
  }
  attached.set(tabId, null);
  logs.set(tabId, []); // Runtime.enable replays the messages so far
  const send = (method, params) => chrome.debugger.sendCommand({ tabId }, method, params).catch(() => {});
  // Agents work in background tabs. Without this Chrome treats the page as hidden: no
  // animation frames, slow timers, and pages that pause themselves when not looked at.
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await send('Runtime.enable');
  await send('Log.enable');
  // See dialogs (alert/confirm/prompt) and requests from now on.
  await send('Page.enable');
  await send('Network.enable', { maxTotalBufferSize: 10_000_000, maxResourceBufferSize: 2_000_000 });
  if (setups.has(tabId)) await applySetup(tabId, send);
}

const SPEEDS = {
  offline: { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 },
  slow: { offline: false, latency: 560, downloadThroughput: 50_000, uploadThroughput: 50_000 },
  '4g': { offline: false, latency: 150, downloadThroughput: 200_000, uploadThroughput: 90_000 },
  full: { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
};
export const NETWORK_SPEEDS = Object.keys(SPEEDS);

async function applySetup(tabId, send) {
  const { emulate: e = {}, mocks = [] } = setups.get(tabId) || {};
  if (e.width || e.height || e.mobile) {
    const [width, height] = [e.width || 390, e.height || 844];
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 0, mobile: !!e.mobile });
  } else await send('Emulation.clearDeviceMetricsOverride');
  await send('Emulation.setTouchEmulationEnabled', { enabled: !!e.mobile });
  const features = [];
  if (e.dark !== undefined) features.push({ name: 'prefers-color-scheme', value: e.dark ? 'dark' : 'light' });
  if (e.reduced_motion) features.push({ name: 'prefers-reduced-motion', value: 'reduce' });
  await send('Emulation.setEmulatedMedia', { features });
  await send('Emulation.setCPUThrottlingRate', { rate: Math.max(1, Number(e.cpu) || 1) });
  await send('Network.emulateNetworkConditions', SPEEDS[e.network] || SPEEDS.full);
  if (mocks.length) await send('Fetch.enable', { patterns: mocks.map((m) => ({ urlPattern: m.url })) });
  else await send('Fetch.disable');
}

/** Change what is set up for a tab (`change` edits {emulate, mocks} in place), and apply it. */
export async function setUp(tabId, change) {
  await attach(tabId);
  touch(tabId);
  const s = setups.get(tabId) || { emulate: {}, mocks: [] };
  change(s);
  setups.set(tabId, s);
  await applySetup(tabId, (method, params) => chrome.debugger.sendCommand({ tabId }, method, params));
  return s;
}

const wildcard = (pattern) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);

function answerPaused(tabId, p) {
  const send = (method, params) => chrome.debugger.sendCommand({ tabId }, method, { requestId: p.requestId, ...params }).catch(() => {});
  const m = setups.get(tabId)?.mocks.find((x) => wildcard(x.url).test(p.request.url));
  if (!m) return send('Fetch.continueRequest');
  if (m.block) return send('Fetch.failRequest', { errorReason: 'BlockedByClient' });
  const origin = p.request.headers.Origin || p.request.headers.origin || '*';
  const bytes = new TextEncoder().encode(m.body);
  return send('Fetch.fulfillRequest', {
    responseCode: m.status,
    responseHeaders: [
      { name: 'content-type', value: m.type },
      { name: 'access-control-allow-origin', value: origin },
      { name: 'access-control-allow-credentials', value: 'true' },
      { name: 'access-control-allow-headers', value: '*' },
    ],
    body: btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join('')),
  });
}

function touch(tabId) {
  clearTimeout(attached.get(tabId));
  attached.set(
    tabId,
    setTimeout(() => {
      attached.delete(tabId);
      chrome.debugger.detach({ tabId }).catch(() => {});
    }, DETACH_AFTER_MS),
  );
}

export async function cdp(tabId, method, params = {}) {
  await attach(tabId);
  touch(tabId);
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

/** `true` when the debugger works for this tab (`false`: another debugger, a policy …). */
export async function tryCdp(tabId) {
  try {
    await attach(tabId);
    touch(tabId);
    return true;
  } catch {
    return false;
  }
}

/** For the next 20 seconds, what this tab sends is not kept: a password is in it. */
const hidden = new Map(); // tabId → until
chrome.tabs.onRemoved.addListener((id) => hidden.delete(id));
export function hideBodies(tabId) {
  hidden.set(tabId, Date.now() + 20_000);
}

/** Let go of a tab right away (the user stopped the agent). */
export function release(tabId) {
  if (!attached.has(tabId)) return;
  clearTimeout(attached.get(tabId));
  attached.delete(tabId);
  chrome.debugger.detach({ tabId }).catch(() => {});
}

export function attachedTabs() {
  return [...attached.keys()];
}

function dropWaiter(w) {
  clearTimeout(w.timer);
  const i = waiters.indexOf(w);
  if (i >= 0) waiters.splice(i, 1);
}

/** Wait for a CDP event (`null` after `ms` or after `.cancel()`). */
export function waitEvent(tabId, method, ms) {
  let w;
  const promise = new Promise((resolve) => {
    w = { tabId, method, resolve };
    w.timer = setTimeout(() => {
      dropWaiter(w);
      resolve(null);
    }, ms);
    waiters.push(w);
  });
  promise.cancel = () => {
    dropWaiter(w);
    w.resolve(null);
  };
  return promise;
}

/**
 * An action that may open a dialog: while it is open the tab hangs (and the action with it).
 * When one opens, the answer comes at once, with the dialog in place of the result.
 */
export async function guardDialog(tabId, action) {
  const wait = waitEvent(tabId, 'Page.javascriptDialogOpening', 60_000);
  const opened = wait.then((d) => d && { dialog: d });
  const done = action().then((r) => ({ result: r }));
  try {
    const first = await Promise.race([done, opened]);
    if (first?.dialog) {
      done.catch(() => {}); // continues as soon as the dialog is answered
      return { dialog: first.dialog };
    }
    return first;
  } finally {
    wait.cancel();
  }
}

export function dialogNote(d) {
  const kind = d.type === 'beforeunload' ? 'leave-page' : d.type;
  const def = d.type === 'prompt' && d.defaultPrompt ? ` (default answer ${JSON.stringify(d.defaultPrompt)})` : '';
  return `${/^[aeiou]/.test(kind) ? 'An' : 'A'} ${kind} dialog is open: ${JSON.stringify(d.message || '')}${def}. Answer it with the step {"dialog": true} (false dismisses it; text for a prompt).`;
}

/** URL without the values of its query (tokens, e-mail addresses …) and without the fragment. */
export function cleanUrl(u) {
  if (!u) return '';
  if (u.startsWith('data:')) return u.slice(0, u.indexOf(',') > 0 ? Math.min(u.indexOf(','), 40) : 40) + ',…';
  try {
    const url = new URL(u);
    const keys = [...url.searchParams.keys()];
    const q = keys.length ? '?' + [...new Set(keys)].map((k) => `${k}=…`).join('&') : '';
    return `${url.origin}${url.pathname}${q}`;
  } catch {
    return u.split(/[?#]/)[0];
  }
}

function noteRequest(tabId, id, patch) {
  let m = requests.get(tabId);
  if (!m) requests.set(tabId, (m = new Map()));
  const e = m.get(id) || { id, n: ++requestNumber, at: Date.now() };
  m.set(id, Object.assign(e, patch));
  if (m.size > REQUEST_LIMIT) m.delete(m.keys().next().value);
}

function pushLog(tabId, entry) {
  const list = logs.get(tabId) || [];
  list.push(entry);
  if (list.length > LOG_LIMIT) list.splice(0, list.length - LOG_LIMIT);
  logs.set(tabId, list);
}

// An object as the console shows it at first glance: {a: 1, list: Array(3)}.
function previewText(p) {
  if (p.subtype && !/^(array|typedarray|map|set)$/.test(p.subtype)) return p.description || p.subtype;
  const value = (x) => (x.valuePreview ? previewText(x.valuePreview) : x.type === 'string' ? JSON.stringify(x.value) : x.value ?? x.description ?? x.type);
  const list = p.subtype === 'array';
  const items = (p.entries || []).map((e) => (e.key ? `${previewText(e.key)} => ` : '') + previewText(e.value));
  if (!p.entries) for (const x of p.properties || []) items.push(list && /^\d+$/.test(x.name) ? value(x) : `${x.name}: ${value(x)}`);
  if (p.overflow) items.push('…');
  if (!p.entries && !p.properties?.length && p.type !== 'object') return p.type === 'string' ? JSON.stringify(p.description) : p.description || p.type;
  return list ? `[${items.join(', ')}]` : `${/^Object$/.test(p.description || 'Object') ? '' : `${p.description} `}{${items.join(', ')}}`;
}

function remoteText(o) {
  if (!o) return '';
  if (o.type === 'string') return o.value;
  if ('value' in o) return JSON.stringify(o.value);
  if (o.unserializableValue) return o.unserializableValue;
  if (o.preview) return previewText(o.preview);
  return o.description || o.className || o.type;
}

/** The arguments of a console call as one text; %s, %d, %o are filled in and %c (colours) is dropped. */
function logText(args, texts = args.map(remoteText)) {
  if (args[0]?.type !== 'string') return texts.join(' ');
  let i = 1;
  const first = texts[0].replace(/%([sdifoOc%])/g, (m, k) => {
    if (k === '%') return '%';
    if (i >= texts.length) return m;
    return k === 'c' ? (i++, '') : texts[i++];
  });
  return [first, ...texts.slice(i)].join(' ');
}

// Runs in the page on any value: JSON, with words for what JSON has none for (elements, errors,
// maps, circles). A page is full of huge objects, so it stops after many values.
function toText() {
  const stack = [];
  let left = 20_000;
  const convert = (v) => {
    if (v.nodeType && v.nodeName) return (v.outerHTML || v.textContent || v.nodeName).slice(0, stack.length ? 200 : 1e6);
    if (v instanceof Error) return v.stack || String(v);
    if (v instanceof RegExp) return String(v);
    if (v instanceof Map || v instanceof Set) return [...v];
    if (v === window || v instanceof Promise || v instanceof WeakMap) return Object.prototype.toString.call(v);
    if (typeof v.item === 'function' && typeof v.length === 'number') return Array.from(v);
    return v;
  };
  try {
    return JSON.stringify(this, function (k, v) {
      if (typeof v === 'bigint') return `${v}n`;
      if (typeof v === 'symbol') return String(v);
      if (!v || typeof v !== 'object') return v;
      while (stack.length && stack[stack.length - 1].out !== this) stack.pop();
      if (stack.some((s) => s.v === v)) return '(circular)';
      if (--left < 0) return '…';
      const out = convert(v);
      if (typeof out === 'object') stack.push({ v, out });
      return out;
    });
  } catch {
    return String(this);
  }
}

/** A value in the page, as text. */
export async function valueText(tabId, objectId) {
  const r = await cdp(tabId, 'Runtime.callFunctionOn', { objectId, functionDeclaration: toText.toString(), returnByValue: true });
  return r.result?.value;
}

/** Console messages of a tab (attaches, so that they are recorded from now on). */
export async function consoleLogs(tabId) {
  await attach(tabId);
  touch(tabId);
  await sleep(50); // let the replayed messages arrive
  const list = logs.get(tabId) || [];
  // Messages from before we looked come without a preview of their objects.
  await Promise.all(
    list.slice(-100).filter((e) => e.args).map(async (e) => {
      const { args } = e;
      delete e.args;
      e.text = logText(args, await Promise.all(args.map(async (o) => (bare(o) && (await valueText(tabId, o.objectId).catch(() => null))) || remoteText(o))));
    }),
  );
  return list;
}
const bare = (o) => o.type === 'object' && o.objectId && !o.preview && o.subtype !== 'error';

/** Requests of a tab since the agent first touched it. */
export async function networkRequests(tabId) {
  await attach(tabId);
  touch(tabId);
  return [...(requests.get(tabId)?.values() || [])].filter((r) => r.url);
}

/** Is data the page asked for after `since` (wall clock) still on its way? */
export function busySince(tabId, since) {
  for (const r of requests.get(tabId)?.values() || []) {
    if (r.at >= since && !r.end && !r.failed && /^(XHR|Fetch)$/.test(r.type) && Date.now() - r.at < 5000) return true;
  }
  return false;
}

/** Nothing is on its way and nothing was for half a second. */
export function networkIdle(tabId) {
  let last = 0;
  for (const r of requests.get(tabId)?.values() || []) {
    // Documents: the tab says when it has loaded, and frames of other websites never report back.
    if (/^(WebSocket|EventSource|Media|Ping|Document)$/.test(r.type)) continue;
    if (!r.done && Date.now() - r.at < 15_000) return false;
    last = Math.max(last, r.done || 0);
  }
  return Date.now() - last > 500;
}

/** What went wrong in a tab since `since` (wall clock): errors in the console, failed requests. */
export function problemsSince(tabId, since) {
  const out = [];
  for (const e of logs.get(tabId) || []) {
    // (Chrome logs failed requests too; they are in the list below.)
    if (e.level === 'error' && e.ts >= since && !/^Failed to load resource/.test(e.text)) out.push(e.text.split('\n')[0].slice(0, 200));
  }
  for (const r of requests.get(tabId)?.values() || []) {
    if (r.at < since || (!r.failed && !(r.status >= 400)) || r.failed === 'canceled') continue;
    out.push(`${r.method} ${r.failed || r.status} ${cleanUrl(r.url)} (request ${r.n})`);
  }
  return out;
}

chrome.debugger.onDetach.addListener((src) => {
  clearTimeout(attached.get(src.tabId));
  attached.delete(src.tabId);
});

chrome.debugger.onEvent.addListener((src, method, p) => {
  const tabId = src.tabId;
  for (const w of waiters.filter((w) => w.tabId === tabId && w.method === method)) {
    dropWaiter(w);
    w.resolve(p);
  }
  if (method === 'Page.javascriptDialogOpening') {
    dialogs.set(tabId, { type: p.type, message: p.message, defaultPrompt: p.defaultPrompt, url: p.url });
  } else if (method === 'Page.javascriptDialogClosed') {
    dialogs.delete(tabId);
  } else if (method === 'Network.requestWillBeSent') {
    const was = p.redirectResponse && requests.get(tabId)?.get(p.requestId);
    noteRequest(tabId, p.requestId, {
      hops: was ? [...(was.hops || []), `${p.redirectResponse.status} ${cleanUrl(was.url)}`] : undefined,
      method: p.request?.method, url: p.request?.url, type: p.type, start: p.timestamp, end: undefined, done: 0,
      sent: p.request?.headers, body: hidden.get(tabId) > Date.now() ? '(hidden: sent while signing in)' : p.request?.postData?.slice(0, 20_000), by: p.initiator?.url || p.initiator?.stack?.callFrames?.[0]?.url,
    });
  } else if (method === 'Network.responseReceived') {
    noteRequest(tabId, p.requestId, { status: p.response?.status, mime: p.response?.mimeType, type: p.type, got: p.response?.headers, cached: !!p.response?.fromDiskCache });
  } else if (method === 'Network.loadingFinished') {
    noteRequest(tabId, p.requestId, { size: p.encodedDataLength, end: p.timestamp, done: Date.now() });
  } else if (method === 'Network.loadingFailed') {
    noteRequest(tabId, p.requestId, { failed: p.canceled ? 'canceled' : p.errorText || 'failed', end: p.timestamp, done: Date.now() });
  } else if (method === 'Fetch.requestPaused') {
    answerPaused(tabId, p);
  } else if (method === 'Runtime.consoleAPICalled') {
    const where = p.stackTrace?.callFrames?.[0];
    pushLog(tabId, {
      level: p.type === 'warning' ? 'warn' : p.type === 'assert' ? 'error' : p.type,
      text: (p.type === 'assert' ? 'Assertion failed: ' : '') + logText(p.args || []),
      args: p.type !== 'assert' && p.args?.some(bare) ? p.args : undefined,
      at: where ? `${where.url}:${where.lineNumber + 1}` : '',
      ts: p.timestamp,
    });
  } else if (method === 'Runtime.exceptionThrown') {
    const d = p.exceptionDetails || {};
    pushLog(tabId, {
      level: 'error',
      text: d.exception?.description || d.text || 'Uncaught exception',
      at: d.url ? `${d.url}:${(d.lineNumber || 0) + 1}` : '',
      ts: p.timestamp,
    });
  } else if (method === 'Log.entryAdded') {
    const e = p.entry || {};
    pushLog(tabId, { level: e.level === 'warning' ? 'warn' : e.level, text: e.text, at: e.url || '', ts: e.timestamp });
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  logs.delete(tabId);
  dialogs.delete(tabId);
  requests.delete(tabId);
  setups.delete(tabId);
  clearTimeout(attached.get(tabId));
  attached.delete(tabId);
});
