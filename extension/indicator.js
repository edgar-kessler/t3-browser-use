// Shows that an agent is working (overlay.js draws it on the page): a frame, the agent's pointer,
// what it is doing. It stays from the agent's first step to its last, also while the agent
// thinks and from one page to the next. When the agent is done the page turns green for a
// moment, and so does the chat's tab group in the tab strip, until the agent starts again.

import { attachedTabs, cdp } from './cdp.js';
import { loadSettings } from './settings.js';

// Without news from the agent for this long, it counts as done. Agents inside T3 Code report in
// while their chat is running (and when it ends); others are simply quiet at the end.
const HOLD_MS = 45_000;

/** Agents at work: session id → { until, timer, pending (commands running), colour (of the tab group) }. */
const work = new Map();
/** Pages with the indicator: tab id → { sessionId, label, action, cursor (the pointer's last place) }. */
const shown = new Map();

const later = (ms) => new Promise((r) => setTimeout(() => r(null), ms));
const text = () => ({
  stop: chrome.i18n.getMessage('overlayStop') || 'Stop',
  done: chrome.i18n.getMessage('overlayDone') || 'Done',
});

// The indicator is decoration: it must never hold up a command. A page that does not answer
// quickly (busy, or put to sleep by Chrome) simply shows nothing.
async function send(tabId, msg) {
  try {
    return await Promise.race([chrome.tabs.sendMessage(tabId, { t3bu: 'overlay', ...msg }, { frameId: 0 }), later(1200)]);
  } catch {
    return null;
  }
}

async function put(tabId, msg, early = false) {
  let reply = await send(tabId, msg);
  if (!reply) {
    // Not there yet (new page): put it in and try once more.
    try {
      const done = await Promise.race([
        chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['overlay.js'], injectImmediately: early }),
        later(1500),
      ]);
      if (!done) return null;
    } catch {
      return null; // a page Chrome protects
    }
    reply = await send(tabId, msg);
  }
  return reply;
}

function workOf(session) {
  let w = work.get(session.id);
  if (!w) work.set(session.id, (w = { until: 0, timer: null, pending: 0, colour: '' }));
  return w;
}

/** The chat's tab group says the same as its pages: blue at work, green when done. */
function colour(session, w, value) {
  if (w.colour === value || session.groupId === null || session.groupId === undefined) return;
  w.colour = value;
  chrome.tabGroups.update(session.groupId, { color: value }).catch(() => {});
}

function hold(session, w) {
  clearTimeout(w.timer);
  w.until = Date.now() + HOLD_MS;
  w.timer = setTimeout(() => {
    if (w.pending > 0) hold(session, w); // a long command (waiting for something) is work too
    else done(session);
  }, HOLD_MS);
}

/** A command of this agent starts (`n` 1) or ends (`n` -1): it is at work. */
export function step(session, n) {
  const w = workOf(session);
  w.pending = Math.max(0, w.pending + n);
  colour(session, w, 'blue');
  hold(session, w);
}

/**
 * Show the indicator in a tab. Options:
 * - `busy`: the agent is about to click or type, so the pill must not catch the mouse
 * - `action`: a few words on what the agent is doing ("Clicking")
 * - `cursor` {x, y}: send the agent's pointer there; `click`: and show a click
 * - `hold`: the pointer keeps the mouse button down on its way (dragging)
 * - `box` {x, y, w, h}: highlight this field
 * Returns how long the pointer travels (ms), 0 when there is nothing to wait for.
 */
export async function indicate(tabId, session, opts = {}) {
  const { indicator } = await loadSettings();
  if (!indicator) return 0;
  const before = shown.get(tabId);
  shown.set(tabId, {
    sessionId: session.id,
    label: session.label || 'Agent',
    action: opts.action ?? before?.action ?? '',
    cursor: opts.cursor || before?.cursor || null,
  });
  const reply = await put(tabId, {
    op: 'show',
    ttl: HOLD_MS,
    sessionId: session.id,
    label: session.label || 'Agent',
    text: text(),
    from: before?.cursor || undefined,
    ...opts,
    busy: !!opts.busy,
  });
  return reply?.travel || 0;
}

/** The step is over: the pill may be clicked again (its Stop button) and says the agent thinks. */
export function idle(tabId) {
  const action = chrome.i18n.getMessage('actThink') || 'Thinking';
  const state = shown.get(tabId);
  if (state) state.action = action;
  return send(tabId, { op: 'idle', action });
}

/** Out of the picture while a screenshot is taken (`on`), and back without a flicker. */
export function veil(tabId, on) {
  return send(tabId, { op: 'veil', on });
}

/** Take the indicator off a page (the agent was stopped there). */
export function hide(tabId) {
  shown.delete(tabId);
  return send(tabId, { op: 'hide' });
}

/** The user stopped this agent: nothing is at work, and nothing was finished either. */
export function halt(session) {
  const w = work.get(session.id);
  if (!w) return;
  clearTimeout(w.timer);
  w.until = 0;
}

/** How long the indicator of this tab still has (ms; 0: its agent is not at work). */
export function holdLeft(tabId) {
  const w = work.get(shown.get(tabId)?.sessionId);
  return w ? Math.max(0, w.until - Date.now()) : 0;
}

function tabsOf(session) {
  const ids = new Set(session.tabs || []);
  for (const [tabId, s] of shown) if (s.sessionId === session.id) ids.add(tabId);
  return [...ids];
}

/** The agent's chat is still running: its pages keep the indicator. */
export function alive(session) {
  const w = workOf(session);
  colour(session, w, 'blue');
  hold(session, w);
  return Promise.all(tabsOf(session).map((tabId) => send(tabId, { op: 'alive', ttl: HOLD_MS })));
}

/** The agent is done: its pages and its tab group say so, and the pages let go. */
export function done(session) {
  const w = workOf(session);
  clearTimeout(w.timer);
  w.until = 0;
  colour(session, w, 'green');
  const awake = attachedTabs();
  return Promise.all(
    tabsOf(session).map(async (tabId) => {
      if (!shown.has(tabId)) return null;
      // Chrome puts the pages of a collapsed tab group to sleep: wake this one, or it would
      // only hear the news when somebody looks at it.
      if (awake.includes(tabId)) await cdp(tabId, 'Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
      return send(tabId, { op: 'done', text: text() });
    }),
  );
}

// A page that loads in a tab the agent works in gets the indicator right away, with the pointer
// where it was: for whoever watches, the agent never left.
chrome.tabs.onUpdated.addListener((tabId, change) => {
  const state = shown.get(tabId);
  if (!state || (change.status !== 'loading' && change.status !== 'complete')) return;
  const left = holdLeft(tabId);
  if (left <= 0) return; // the agent is done or went quiet long ago
  loadSettings().then(({ indicator }) => {
    if (!indicator || shown.get(tabId) !== state) return;
    const msg = { op: 'show', ttl: left, sessionId: state.sessionId, label: state.label, text: text(), action: state.action, from: state.cursor || undefined, busy: false };
    put(tabId, msg, true);
  });
});
chrome.tabs.onRemoved.addListener((tabId) => shown.delete(tabId));
