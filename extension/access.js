// What agents may do on which website, and asking the user when there is no rule yet.
//
// Three levels per website: block, read (look, scroll, screenshot) and full (also click, type,
// run scripts). Websites without a rule follow the default: ask the user, read only, or
// everything. Approval happens only in the extension's own popup; nothing an agent or a web
// page does can grant it.

import { covers, levelFor, loadSettings, siteOf, updateSettings } from './settings.js';

const PENDING_TTL_MS = 15 * 60_000;

const pending = new Map(); // site → {site, need, labels: Set, since, waiters: Set}
let changed = () => {};

export function onAccessChange(fn) {
  changed = fn;
}

export function pendingRequests() {
  const now = Date.now();
  for (const [site, p] of pending) {
    if (!p.waiters.size && now - p.since > PENDING_TTL_MS) pending.delete(site);
  }
  return [...pending.values()].map((p) => ({ site: p.site, need: p.need, labels: [...p.labels], since: p.since }));
}

const WHAT = { read: 'read', full: 'click and type on' };

function refused(site, level, need) {
  if (level === 'block') {
    return new Error(`The user blocked ${site} for agents. Do not try to reach it another way; tell the user if you need it.`);
  }
  return new Error(
    `${site} is read only for agents: you can look at it (snapshot, screenshot, scroll) but not ${WHAT[need]} it. Tell the user what you wanted to do; they can change this in the T3 Browser Use popup in Chrome.`,
  );
}

function notify(p) {
  loadSettings().then((s) => {
    if (!s.notify) return;
    const who = [...p.labels][0] || 'An agent';
    chrome.notifications.create(`t3bu-ask:${p.site}`, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/128.png'),
      title: chrome.i18n.getMessage('notifyTitle', [p.site]) || `Allow ${p.site}?`,
      message: chrome.i18n.getMessage(p.need === 'full' ? 'notifyActBody' : 'notifyReadBody', [who, p.site]) || `${who} wants to use ${p.site}.`,
      priority: 1,
    });
  });
}

/**
 * Wait for the user's decision about a website (at most `waitMs`). The request stays visible in
 * the popup after that, so a later attempt finds the answer.
 */
async function ask(session, site, need, waitMs) {
  let p = pending.get(site);
  if (!p) {
    p = { site, need, labels: new Set(), since: Date.now(), waiters: new Set() };
    pending.set(site, p);
  }
  const fresh = !p.labels.size;
  if (need === 'full') p.need = 'full';
  p.labels.add(session.label || 'Agent');
  if (fresh) notify(p);
  changed();
  let waiter;
  const decision = new Promise((resolve) => {
    waiter = resolve;
    p.waiters.add(waiter);
  });
  const timer = new Promise((resolve) => setTimeout(() => resolve(null), waitMs));
  const level = await Promise.race([decision, timer]);
  p.waiters.delete(waiter);
  if (level === null) {
    throw new Error(
      `Waiting for the user: T3 Browser Use needs their approval before you can ${WHAT[need]} ${site}. Ask the user to click the T3 Browser Use icon in Chrome's toolbar and choose, then try again.`,
    );
  }
  if (level === 'ask') {
    throw new Error(`The user dismissed the request to use ${site} without deciding. Ask them before you try again.`);
  }
  if (!covers(level, need)) throw refused(site, level, need);
}

/** The user decided in the popup: remember it as a rule and let the waiting commands go on. */
export async function decide(site, level) {
  await updateSettings((s) => {
    s.sites[site] = level;
  });
  const p = pending.get(site);
  pending.delete(site);
  chrome.notifications.clear(`t3bu-ask:${site}`);
  if (p) for (const w of p.waiters) w(level);
  changed();
}

/** Forget a request without a decision (the popup's ✕). */
export function dismiss(site) {
  const p = pending.get(site);
  pending.delete(site);
  chrome.notifications.clear(`t3bu-ask:${site}`);
  if (p) for (const w of p.waiters) w('ask');
  changed();
}

/**
 * Make sure the session may `need` (read | full) on the website of `url`; asks the user when
 * the default says so. Throws an error the agent can act on.
 */
export async function requireAccess(session, url, need, timeoutMs = 30_000) {
  const site = siteOf(url);
  if (site === null) return; // not a website; the callers deal with pages Chrome protects
  const settings = await loadSettings();
  const { level, from } = levelFor(settings, site);
  if (covers(level, need)) return;
  if (from === 'rule') throw refused(site, level, need);
  await ask(session, site, need, Math.max(1000, timeoutMs - 4000));
}

/** May the website of `url` be read right now, without asking? (For listing tabs and results.) */
export function readable(settings, url) {
  const site = siteOf(url);
  if (site === null) return false;
  return covers(levelFor(settings, site).level, 'read');
}

chrome.notifications.onClicked.addListener((id) => {
  if (!id.startsWith('t3bu-ask:')) return;
  chrome.notifications.clear(id);
  // The popup is where the decision is made; open it if Chrome lets us.
  chrome.action.openPopup?.().catch(() => chrome.runtime.openOptionsPage());
});
