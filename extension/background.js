// T3 Browser Use: service worker.
//
// Agents on this computer send commands through the native messaging program (links.js);
// commands.js runs them in background tabs, per chat (sessions.js), within what the user allows
// per website (access.js). This file wires the parts together and answers the popup and the
// options page.

import { decide, dismiss, onAccessChange, pendingRequests } from './access.js';
import { release } from './cdp.js';
import { run } from './commands.js';
import { halt, hide, holdLeft } from './indicator.js';
import { linkStatus, reconnect, restartManual, setAutoUpdate, startLinks } from './links.js';
import { getSession, listSessions, onSessionsChange, setPaused } from './sessions.js';
import { DEFAULT_MODES, LEVELS, levelFor, loadSettings, parseSite, siteOf, updateSettings } from './settings.js';

const t = (key, subs) => chrome.i18n.getMessage(key, subs) || key;

// ---------------------------------------------------------------- toolbar icon

let badgeTimer = null;

async function refreshBadge() {
  const settings = await loadSettings();
  const link = linkStatus();
  const asking = pendingRequests().length;
  let text = '';
  let color = '#71717a';
  let title = t('titleReady');
  if (asking) {
    text = String(asking);
    color = '#f59e0b';
    title = t('titleAsking');
  } else if (settings.paused) {
    text = 'II';
    title = t('titlePaused');
  } else if (link.connected) {
    title = t('titleConnected');
  } else if (['no_host', 'forbidden', 'bad_token', 'error'].includes(link.state)) {
    text = '!';
    color = '#ef4444';
    title = t('titleSetup');
  }
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color });
  chrome.action.setBadgeTextColor?.({ color: '#ffffff' });
  chrome.action.setTitle({ title: `T3 Browser Use: ${title}` });
}

/** Something the popup shows changed: tell it, and bring the toolbar icon up to date. */
function changed() {
  // Soon, and not later because more keeps changing: a busy agent must not hold the popup back.
  if (badgeTimer) return;
  badgeTimer = setTimeout(() => {
    badgeTimer = null;
    refreshBadge();
    chrome.runtime.sendMessage({ type: 'changed' }).catch(() => {});
  }, 30);
}

// ---------------------------------------------------------------- popup and options

async function uiState() {
  const settings = await loadSettings();
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  const site = tab ? siteOf(tab.url || tab.pendingUrl || '') : null;
  const sessions = (await listSessions())
    .filter((s) => s.tabs.size || Date.now() - s.lastSeen < 30 * 60_000)
    .sort((a, b) => b.lastSeen - a.lastSeen)
    .map((s) => ({ id: s.id, label: s.label, paused: s.paused, tabs: s.tabs.size, lastSeen: s.lastSeen, lastAction: s.lastAction, lastSite: s.lastSite }));
  return {
    link: linkStatus(),
    settings,
    pending: pendingRequests(),
    sessions,
    activeSite: site && site !== 'file://' ? { site, ...levelFor(settings, site) } : null,
  };
}

/** The user stopped a chat's agent: it gets no further, and lets go of its tabs at once. */
async function stopSession(id, paused) {
  await setPaused(id, paused);
  if (!paused) return;
  const s = await getSession(id);
  if (s) halt(s);
  for (const tabId of s?.tabs || []) {
    release(tabId);
    hide(tabId);
  }
}

const actions = {
  'ui-state': () => uiState(),
  reconnect: () => reconnect(true),
  decide: (m) => LEVELS.includes(m.level) && decide(m.site, m.level),
  dismiss: (m) => dismiss(m.site),
  'set-default': (m) =>
    DEFAULT_MODES.includes(m.value) &&
    updateSettings((s) => {
      s.defaultAccess = m.value;
    }),
  'set-site': (m) => {
    const site = parseSite(m.site);
    if (!site) return { error: 'bad_site' };
    return updateSettings((s) => {
      if (LEVELS.includes(m.level)) s.sites[site] = m.level;
      else delete s.sites[site];
    }).then(() => ({ site }));
  },
  'set-option': (m) =>
    updateSettings((s) => {
      if (m.key === 'workspace') s.workspace = m.value === 'window' ? 'window' : 'group';
      if (m.key === 'indicator') s.indicator = !!m.value;
      if (m.key === 'notify') s.notify = !!m.value;
    }),
  'set-auto-update': (m) => setAutoUpdate(!!m.value),
  'set-manual': (m) =>
    updateSettings((s) => {
      s.manual = { enabled: !!m.enabled, port: Number(m.port) || s.manual.port, token: String(m.token || '').trim() };
    }).then(() => restartManual()),
  pause: (m) => stopSession(m.sessionId, !!m.paused),
  'pause-all': (m) =>
    updateSettings((s) => {
      s.paused = !!m.paused;
    }),
  // The user wants to see what an agent is doing: this one may come to the front.
  'show-session': async (m) => {
    const s = await getSession(m.sessionId);
    const tabId = s?.selected ?? [...(s?.tabs || [])][0];
    if (tabId === undefined || tabId === null) return;
    const tab = await chrome.tabs.update(tabId, { active: true }).catch(() => null);
    if (tab) await chrome.windows.update(tab.windowId, { focused: true });
  },
  'close-session': async (m) => {
    const s = await getSession(m.sessionId);
    if (s?.tabs.size) await chrome.tabs.remove([...s.tabs]).catch(() => {});
  },
};

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !msg?.type) return false;
  // The Stop button of the indicator on a page.
  if (msg.type === 'overlay-stop') {
    if (sender.tab && typeof msg.sessionId === 'string') stopSession(msg.sessionId, true).then(changed);
    return false;
  }
  // An indicator without news for long asks whether its agent is still at work.
  if (msg.type === 'overlay-ttl') {
    reply({ left: sender.tab ? holdLeft(sender.tab.id) : 0 });
    return false;
  }
  // Everything else decides what agents may do: only the extension's own pages may ask.
  const own = sender.url?.startsWith(chrome.runtime.getURL(''));
  const action = actions[msg.type];
  if (!own || !action) return false;
  Promise.resolve(action(msg))
    .then((result) => {
      if (msg.type !== 'ui-state') changed();
      reply(result ?? { ok: true });
    })
    .catch((e) => reply({ error: String(e?.message || e) }));
  return true;
});

// ---------------------------------------------------------------- start

onAccessChange(changed);
onSessionsChange(changed);
chrome.storage.onChanged.addListener((changes, area) => area === 'local' && changes.settings && changed());

chrome.alarms.onAlarm.addListener((a) => a.name === 'reconnect' && reconnect());
chrome.alarms.get('reconnect', (a) => a || chrome.alarms.create('reconnect', { periodInMinutes: 0.5 }));
chrome.runtime.onStartup.addListener(() => reconnect());
chrome.runtime.onInstalled.addListener(() => reconnect());

startLinks(run, changed);
refreshBadge();
