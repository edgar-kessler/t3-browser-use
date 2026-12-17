// Shows on the page that an agent is working there (overlay.js draws it): a frame, the agent's
// pointer, what it is doing. It gets out of the way while the agent clicks or takes a screenshot.

import { loadSettings } from './settings.js';

const TTL_MS = 6000;

const later = (ms) => new Promise((r) => setTimeout(() => r(null), ms));

// The indicator is decoration: it must never hold up a command. A page that does not answer
// quickly (busy, or put to sleep by Chrome) simply shows nothing.
async function send(tabId, msg) {
  try {
    return await Promise.race([chrome.tabs.sendMessage(tabId, { t3bu: 'overlay', ...msg }, { frameId: 0 }), later(1200)]);
  } catch {
    return null;
  }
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
  const msg = {
    op: 'show',
    ttl: TTL_MS,
    sessionId: session.id,
    label: session.label || 'Agent',
    text: { stop: chrome.i18n.getMessage('overlayStop') || 'Stop' },
    ...opts,
    busy: !!opts.busy,
  };
  let reply = await send(tabId, msg);
  if (!reply) {
    // Not there yet (new page): put it in and try once more.
    try {
      const done = await Promise.race([chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['overlay.js'] }), later(1500)]);
      if (!done) return 0;
    } catch {
      return 0; // a page Chrome protects
    }
    reply = await send(tabId, msg);
  }
  return reply?.travel || 0;
}

/** The action is over: the pill may be clicked again (its Stop button). */
export function idle(tabId) {
  return send(tabId, { op: 'idle' });
}

/** Take the indicator off the page for a moment (screenshots) or for good (the agent was stopped). */
export function hide(tabId, instant = false) {
  return send(tabId, { op: 'hide', instant });
}
