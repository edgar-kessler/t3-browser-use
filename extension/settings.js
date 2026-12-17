// Settings, and the rules that say what agents may do on which website.
// Shared by the service worker, the popup and the options page.

export const DEFAULT_PORT = 47911;

/** What agents may do on a website. */
export const LEVELS = ['block', 'read', 'full'];

/** For websites without a rule of their own. `ask`: the user decides per website. */
export const DEFAULT_MODES = ['ask', 'read', 'full'];

const DEFAULTS = {
  defaultAccess: 'ask',
  // Development servers on this computer work out of the box.
  sites: { localhost: 'full', '127.0.0.1': 'full' },
  // Where agents open their tabs: `group` (a tab group in the window you use) or `window` (a window of their own).
  workspace: 'group',
  indicator: true,
  notify: true,
  paused: false,
  manual: { enabled: false, port: DEFAULT_PORT, token: '' },
};

function normalize(raw) {
  const s = { ...DEFAULTS, ...(raw || {}) };
  if (!DEFAULT_MODES.includes(s.defaultAccess)) s.defaultAccess = DEFAULTS.defaultAccess;
  if (s.workspace !== 'window') s.workspace = 'group';
  const sites = {};
  for (const [host, level] of Object.entries(raw?.sites ?? DEFAULTS.sites)) {
    if (LEVELS.includes(level) && typeof host === 'string' && host) sites[host] = level;
  }
  s.sites = sites;
  s.manual = { ...DEFAULTS.manual, ...(raw?.manual || {}) };
  s.manual.port = Number(s.manual.port) || DEFAULT_PORT;
  s.indicator = s.indicator !== false;
  s.notify = s.notify !== false;
  s.paused = !!s.paused;
  return s;
}

export async function loadSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return normalize(settings);
}

let chain = Promise.resolve();

/** Change the settings: `change` gets the current ones and edits them in place. */
export function updateSettings(change) {
  const next = chain.then(async () => {
    const s = await loadSettings();
    await change(s);
    await chrome.storage.local.set({ settings: normalize(s) });
    return s;
  });
  chain = next.catch(() => {});
  return next;
}

/**
 * The website of a URL, as the rules name it: the host without `www.`, `file://` for local
 * files, `null` for pages that are not websites (chrome://, about:, extension pages).
 */
export function siteOf(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol === 'http:' || u.protocol === 'https:') return u.hostname.toLowerCase().replace(/^www\./, '');
  if (u.protocol === 'file:') return 'file://';
  return null;
}

/** What a person typed into the rules ("https://GitHub.com/x", "*.github.com") → "github.com". */
export function parseSite(input) {
  let t = String(input || '').trim().toLowerCase();
  if (!t) return null;
  if (t === 'file://' || t.startsWith('file:')) return 'file://';
  t = t.replace(/^\*\./, '');
  if (!/^[a-z][a-z0-9+.-]*:\/\//.test(t)) t = 'https://' + t;
  const site = siteOf(t);
  return site && /^[a-z0-9.-]+$|^\[[0-9a-f:]+\]$/.test(site) ? site : null;
}

/**
 * The level for a website: its own rule, else the rule of a parent domain ("github.com" covers
 * "gist.github.com"), else the default. `from` says which.
 */
export function levelFor(settings, site) {
  let h = site;
  while (h) {
    const level = settings.sites[h];
    if (level) return { level, from: 'rule', rule: h };
    const dot = h.indexOf('.');
    if (dot < 0) break;
    h = h.slice(dot + 1);
  }
  return { level: settings.defaultAccess, from: 'default' };
}

const RANK = { block: 0, ask: 0, read: 1, full: 2 };

/** Does `level` cover what is `need`ed (`read` or `full`)? */
export function covers(level, need) {
  return RANK[level] >= RANK[need];
}
