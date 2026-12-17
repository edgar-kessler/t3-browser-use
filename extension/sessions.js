// Sessions: one per chat. Each has its own tabs (in a tab group named after the chat), its own
// selected tab and its own pause switch, so several agents can use the browser at once without
// getting in each other's way, and without touching the tab the user is looking at.

import { loadSettings } from './settings.js';

const sessions = new Map(); // id → session
let agentWindowId = null; // workspace "window": the one window all agents share
let loaded = null;
let saveTimer = null;
let changed = () => {};

export function onSessionsChange(fn) {
  changed = fn;
}

function load() {
  loaded ??= chrome.storage.session.get(['sessions', 'agentWindowId']).then((s) => {
    for (const raw of s.sessions || []) {
      sessions.set(raw.id, { ...raw, tabs: new Set(raw.tabs || []) });
    }
    agentWindowId = s.agentWindowId ?? null;
  });
  return loaded;
}

function save() {
  changed();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    chrome.storage.session
      .set({ sessions: [...sessions.values()].map((s) => ({ ...s, tabs: [...s.tabs] })), agentWindowId })
      .catch(() => {});
  }, 150);
}

function groupTitle(session) {
  const label = session.label || 'Agent';
  return label.length > 28 ? label.slice(0, 27) + '…' : label;
}

/** The session a command belongs to (created on first use); keeps its name up to date. */
export async function touchSession(info) {
  await load();
  const id = String(info?.id || 'default');
  let s = sessions.get(id);
  if (!s) {
    s = { id, label: '', tabs: new Set(), selected: null, groupId: null, paused: false, lastSeen: 0, lastAction: '', lastSite: '' };
    sessions.set(id, s);
  }
  const label = String(info?.label || '').trim() || s.label || 'Agent';
  if (label !== s.label) {
    s.label = label;
    if (s.groupId !== null) chrome.tabGroups.update(s.groupId, { title: groupTitle(s) }).catch(() => {});
  }
  s.lastSeen = Date.now();
  // Forget sessions that are long gone.
  for (const [key, other] of sessions) {
    if (other !== s && !other.tabs.size && Date.now() - other.lastSeen > 6 * 3600_000) sessions.delete(key);
  }
  save();
  return s;
}

export async function listSessions() {
  await load();
  return [...sessions.values()];
}

export async function getSession(id) {
  await load();
  return sessions.get(id) || null;
}

/** The session that opened this tab, if any. */
export function ownerOf(tabId) {
  for (const s of sessions.values()) if (s.tabs.has(tabId)) return s;
  return null;
}

export function noteAction(session, action, site) {
  session.lastAction = action;
  if (site) session.lastSite = site;
  session.lastSeen = Date.now();
  save();
}

export function setSelected(session, tabId) {
  session.selected = tabId;
  save();
}

export async function setPaused(id, paused) {
  await load();
  const s = sessions.get(id);
  if (!s) return;
  s.paused = paused;
  save();
}

/** The normal window the user used last (not incognito), or `null`. */
async function userWindow() {
  const w = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
  if (w && w.type === 'normal' && !w.incognito) return w.id;
  const all = await chrome.windows.getAll({ windowTypes: ['normal'] }).catch(() => []);
  return all.find((x) => !x.incognito)?.id ?? null;
}

async function windowExists(id) {
  if (id === null) return false;
  return !!(await chrome.windows.get(id).catch(() => null));
}

/**
 * Open a tab for the session without taking the focus: in the session's tab group, which lives
 * in the user's window (collapsed) or in the agents' own window, depending on the settings.
 */
export async function openTab(session, url) {
  await load();
  const { workspace } = await loadSettings();
  let windowId = null;
  if (session.groupId !== null) {
    const g = await chrome.tabGroups.get(session.groupId).catch(() => null);
    if (g) windowId = g.windowId;
    else session.groupId = null;
  }
  if (windowId === null) {
    if (workspace === 'window') {
      if (await windowExists(agentWindowId)) windowId = agentWindowId;
    } else {
      windowId = await userWindow();
    }
  }
  let tab;
  if (windowId === null) {
    // No window to use (or the agents' window does not exist yet): a new one, not focused.
    // Never minimized: Chrome brings a window to the front when it leaves that state.
    const win = await chrome.windows.create({ url, focused: false });
    tab = win.tabs[0];
    if (workspace === 'window') agentWindowId = win.id;
  } else {
    tab = await chrome.tabs.create({ windowId, url, active: false });
  }
  try {
    if (session.groupId !== null) {
      await chrome.tabs.group({ tabIds: [tab.id], groupId: session.groupId });
    } else {
      session.groupId = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } });
      await chrome.tabGroups.update(session.groupId, { title: groupTitle(session), color: 'blue', collapsed: workspace !== 'window' });
    }
  } catch {
    /* tab groups are a nicety; the tab works without one */
  }
  if (workspace === 'window' && tab.windowId === agentWindowId) {
    // In their own window the agents show what they are doing. This does not focus the window.
    await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
  }
  // The agent comes back to its tabs: Chrome must not throw them away to save memory.
  chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => {});
  session.tabs.add(tab.id);
  session.selected = tab.id;
  save();
  return tab;
}

// The tab in front per window and the one before it, to put that back when a page the agent works
// on opens a new tab.
const front = new Map(); // windowId → [tabId, the one before]
chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  const now = front.get(windowId)?.[0];
  if (now !== tabId) front.set(windowId, [tabId, now]);
});
chrome.tabs.query({ active: true }).then((tabs) => tabs.forEach((t) => front.has(t.windowId) || front.set(t.windowId, [t.id])));

/** Tabs that pages of an agent opened by themselves (a link with target=_blank, window.open). */
const popups = new Map(); // session id → [tabId]
export function takePopups(session) {
  const list = popups.get(session.id) || [];
  popups.delete(session.id);
  return list;
}

// (tabs.onCreated names the tab in front as the opener, not the one whose page did it.)
chrome.webNavigation.onCreatedNavigationTarget.addListener(async ({ sourceTabId, tabId }) => {
  await load();
  const session = ownerOf(sourceTabId) || [...sessions.values()].find((s) => s.selected === sourceTabId);
  // Some pages open it a moment after the click: in the agent's own tab that is still its doing.
  const now = !!session && atWork.has(session.id);
  if (!session || session.tabs.has(tabId) || !(now || (session.tabs.has(sourceTabId) && Date.now() - session.lastSeen < 10_000))) return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return;
  const before = front.get(tab.windowId)?.find((id) => id !== tab.id);
  // The user keeps looking at what they were looking at, unless that is the agent's page.
  if (tab.active && before !== undefined && before !== sourceTabId) {
    chrome.tabs.update(before, { active: true }).catch(() => {});
  }
  session.tabs.add(tab.id);
  if (now && session.selected === sourceTabId) session.selected = tab.id;
  popups.set(session.id, [...(popups.get(session.id) || []), tab.id]);
  if (session.groupId !== null) chrome.tabs.group({ tabIds: [tab.id], groupId: session.groupId }).catch(() => {});
  chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => {});
  save();
});

/** Sessions with a command running: only then a new tab is the agent's doing, not the user's. */
const atWork = new Map(); // session id → commands running
export function working(session, n) {
  const left = (atWork.get(session.id) || 0) + n;
  if (left > 0) atWork.set(session.id, left);
  else atWork.delete(session.id);
}

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await load();
  let hit = false;
  for (const s of sessions.values()) {
    if (s.tabs.delete(tabId)) hit = true;
    if (s.selected === tabId) {
      s.selected = null;
      hit = true;
    }
  }
  if (hit) save();
});

chrome.tabGroups.onRemoved.addListener(async (group) => {
  await load();
  for (const s of sessions.values()) if (s.groupId === group.id) s.groupId = null;
  save();
});

chrome.windows.onRemoved.addListener(async (windowId) => {
  await load();
  if (windowId === agentWindowId) {
    agentWindowId = null;
    save();
  }
});
