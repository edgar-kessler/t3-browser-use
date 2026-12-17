// The commands agents send. Each one names its session (one per chat), acts on that session's
// selected tab, checks what the user allows on the tab's website, and never takes the focus
// (only show_tab does, and only because the user asked to see the page).
//
// Pages are read through chrome.scripting (pages.js, page.js); clicks, keys, screenshots, evaluate
// and the console go through chrome.debugger (CDP), so they are real. `act` runs many commands in
// one call.

import { readable, requireAccess } from './access.js';
import { busySince, cdp, cleanUrl, dialogNote, dialogs, guardDialog, networkIdle, problemsSince, sleep, tryCdp, valueText, waitEvent } from './cdp.js';
import { consoleText, emulateText, inspectText, markedNode, mockText, networkText, profileText, requestText, storageText, vitalsText } from './debug.js';
import { alive, done, idle, indicate, step, veil } from './indicator.js';
import { pressKey } from './keys.js';
import { login } from './login.js';
import { aim, arrive, childFrames, hasTarget, onTarget, page, readPage, settle, waitLoad } from './pages.js';
import { getSession, noteAction, openTab, ownerOf, setSelected, takePopups, touchSession, working } from './sessions.js';
import { covers, levelFor, loadSettings, parseSite, siteOf } from './settings.js';

const VERSION = chrome.runtime.getManifest().version;

const PAUSED =
  'The user paused T3 Browser Use for this chat (Stop in the browser). Do not use the browser tools until the user tells you to continue; they resume it in the T3 Browser Use popup in Chrome.';
const PAUSED_ALL =
  'The user paused T3 Browser Use for all agents. Do not use the browser tools until the user tells you to continue; they resume it in the T3 Browser Use popup in Chrome.';

// ---------------------------------------------------------------- tabs

const urlOf = (tab) => tab.url || tab.pendingUrl || '';

async function getTab(p, session) {
  if (p.tab !== undefined && p.tab !== null) {
    try {
      return await chrome.tabs.get(Number(p.tab));
    } catch {
      throw new Error(`No tab with id ${p.tab}. Call tabs.`);
    }
  }
  if (session.selected !== null) {
    const t = await chrome.tabs.get(session.selected).catch(() => null);
    if (t) return t;
  }
  throw new Error('No tab selected. Use open to start in a background tab of your own, or tabs (and its select) to work in a tab the user has open.');
}

function checkScriptable(tab) {
  const url = urlOf(tab);
  if (/^(chrome|edge|brave|about|devtools|chrome-extension|view-source):/i.test(url) || /^https:\/\/chromewebstore\.google\.com/i.test(url)) {
    throw new Error(`Chrome does not let extensions control ${url.split('?')[0]}. Open a normal web page.`);
  }
}

/**
 * May the session do this (`need`: read | full) in the tab? Asks the user when the website
 * has no rule and the default says to ask. `ownNeed` applies to tabs the session opened itself.
 */
async function allow(tab, ctx, need, ownNeed = need) {
  const own = ctx.session.tabs.has(tab.id);
  const url = urlOf(tab);
  ctx.tabId = tab.id;
  ctx.site = siteOf(url);
  if (ctx.site === null) {
    // Blank and error pages of the agent's own tabs are fine; other such pages are the user's.
    if (own) return;
    throw new Error('This tab is not a website. Agents can only work in tabs on websites, or in tabs they opened themselves.');
  }
  const level = own ? ownNeed : need;
  if (level) await requireAccess(ctx.session, url, level, ctx.timeoutMs);
}

// What the pill on the page says while a command runs.
const ACTIONS = {
  click: 'actClick', type: 'actType', fill_form: 'actType', press_key: 'actKey', select_option: 'actSelect',
  hover: 'actHover', drag: 'actDrag', upload_file: 'actUpload', download: 'actDownload', login: 'actLogin', evaluate: 'actScript', scroll: 'actScroll',
  snapshot: 'actRead', console_logs: 'actRead', network_requests: 'actRead', screenshot: 'actLook',
  wait_for: 'actWait', navigate: 'actLoad', open: 'actLoad', debug: 'actRead',
};
const actionText = (method) => (ACTIONS[method] ? chrome.i18n.getMessage(ACTIONS[method]) : '') || '';

/**
 * Make a background tab answer. Chrome puts tabs it thinks nobody needs to sleep: it freezes
 * the pages of a collapsed tab group (their scripts stop, so they would never answer us) and
 * discards tabs when memory is short. Attaching the debugger makes the page count as visible
 * and focused; a discarded tab is loaded again.
 */
async function wake(tab) {
  if (dialogs.has(tab.id)) throw new Error(dialogNote(dialogs.get(tab.id))); // the page stands still
  if (tab.discarded || tab.status === 'unloaded') {
    await chrome.tabs.reload(tab.id);
    tab = await waitLoad(tab.id, 20_000);
  }
  if (!tab.active && (await tryCdp(tab.id))) {
    await cdp(tab.id, 'Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
  }
  return tab;
}

/** The tab a page command acts on: checked, allowed, awake, and marked for the user to see. */
async function use(p, ctx, need) {
  let tab = await getTab(p, ctx.session);
  checkScriptable(tab);
  await allow(tab, ctx, need);
  tab = await wake(tab);
  // Not waited for: `point` waits, where the pill could be in the way of a click.
  indicate(tab.id, ctx.session, { busy: need === 'full', action: ctx.action }).catch(() => {});
  return tab;
}

/**
 * Send the agent's pointer to where it acts (`cursor` {x, y}, `click`, `box` around a field).
 * When the tab is the one shown in its window, somebody may be watching: let the pointer arrive
 * before the click lands. Background tabs do not wait.
 */
async function point(tab, ctx, opts) {
  const shown = indicate(tab.id, ctx.session, { busy: true, action: ctx.action, ...opts });
  // Only a click has to know that the pill is out of its way.
  if (!tab.active && !opts.click) return void shown.catch(() => {});
  const travel = await shown;
  if (travel && tab.active) await sleep(Math.min(travel, 600));
}

// Where the pointer rests on a field: towards its right end, off the text that is being typed.
const centre = (box) => ({ x: box.x + box.w - Math.min(box.w / 4, 44), y: box.y + Math.min(box.h / 2, 30) });

/** Title and URL of a tab, unless its website may not be read (a redirect can lead anywhere). */
function describe(tab, settings) {
  const url = urlOf(tab);
  const site = siteOf(url);
  if (site !== null && !readable(settings, url)) return `${site} (not allowed yet: the user has to approve this website)`;
  return `${tab.title || '(no title)'} — ${url}`;
}

// ---------------------------------------------------------------- answers

const keyFallback = (tabId, frameId = 0) => (d) => page(tabId, 'keyFallback', d, frameId);

/** Text that contains page content: the server frames it as untrusted. */
function out(text, extra = {}) {
  return { text, untrusted: true, ...extra };
}

/** Our own text without page content. */
function plain(text) {
  return { text };
}

/** The lines a snapshot after an action has at most: enough to see what happened. */
const GLANCE = 60;

/** What the page shows now, after an action or on opening it (`delta`: only what changed). */
async function look(tabId, ctx, delta) {
  if (dialogs.has(tabId)) return dialogNote(dialogs.get(tabId));
  await settle(tabId, ctx.since);
  // The action may have led to another website; read it only if that one is allowed too.
  const t = await chrome.tabs.get(tabId).catch(() => null);
  if (!t) return 'The tab was closed.';
  if (siteOf(urlOf(t)) !== ctx.site && !readable(await loadSettings(), urlOf(t))) {
    return `The tab is now on ${siteOf(urlOf(t)) ?? 'a page that is not a website'}, which is not allowed yet. A snapshot there will ask the user.`;
  }
  ctx.site = siteOf(urlOf(t));
  try {
    return (await readPage(t, ctx, { delta, limit: GLANCE })).text;
  } catch (e) {
    return `(snapshot failed: ${e.message})`;
  }
}

/** Tabs the page opened by itself since the last look: the agent's now, and the newest is selected. */
async function newTabs(session) {
  const settings = await loadSettings();
  const out = [];
  for (const id of takePopups(session)) {
    const t = await waitLoad(id, 10_000).catch(() => null);
    if (t) out.push(`The page opened tab ${id}${session.selected === id ? ' (now selected)' : ''}: ${describe(t, settings)}`);
  }
  return out;
}

async function withSnapshot(tabId, p, text, ctx, own = false) {
  // Inside `act` the end of the steps does all this once.
  if (ctx.batch) return own ? plain(text) : out(text);
  if (dialogs.has(tabId)) return out(`${text}\n${dialogNote(dialogs.get(tabId))}`);
  await arrive(tabId);
  const opened = await newTabs(ctx.session);
  const parts = [text, ...opened];
  if (p.snapshot) parts.push('', await look(opened.length ? ctx.session.selected : tabId, ctx, true));
  return own && parts.length === 1 ? plain(text) : out(parts.join('\n'));
}

const checkUrl = (url, tool) => {
  if (!/^(https?|file):/i.test(url || '')) throw new Error(`${tool} needs an http(s) or file URL.`);
};

/** The answer of `open` and `navigate`: where the tab is now, and with `snapshot` what is there. */
async function loaded(t, p, ctx, text) {
  const settings = await loadSettings();
  const may = readable(settings, urlOf(t));
  if (may) indicate(t.id, ctx.session, { action: '' }).catch(() => {});
  const still = t.status === 'complete' ? '' : ' (images or scripts still loading)';
  // The snapshot starts with title and address.
  if (!p.snapshot || ctx.batch || !may) return out(`${text}: ${describe(t, settings)}${still}`);
  ctx.site = siteOf(urlOf(t));
  if (!dialogs.has(t.id)) await wake(t);
  return out(`${text}${still}:\n${await look(t.id, ctx, false)}`);
}

async function mouseClick(tabId, at, { button = 'left', double = false } = {}) {
  const buttons = { left: 1, right: 2, middle: 4 }[button] || 1;
  return guardDialog(tabId, async () => {
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y });
    for (const clickCount of double ? [1, 2] : [1]) {
      await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: at.x, y: at.y, button, buttons, clickCount });
      await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: at.x, y: at.y, button, buttons: 0, clickCount });
    }
  });
}

/** Where to point: an element, or a place in the window ("@120,340"). */
async function pointAt(tab, ctx, p, need = 'full') {
  if (p.at) return { ...p.at, desc: `the point ${p.at.x},${p.at.y}`, ref: '', covered: null };
  return onTarget(tab, ctx, 'point', p, need);
}
const named = (r) => (r.ref ? `${r.desc} [${r.ref}]` : r.desc);

/** Give one field its value: text, the option of a select, or true/false for a checkbox. */
async function fillOne(tab, ctx, f) {
  const value = String(f.value ?? f.option ?? '');
  const t = await onTarget(tab, ctx, 'focusField', { ...f, value });
  if (t.kind === 'select' || t.kind === 'set') {
    await point(tab, ctx, { cursor: centre(t.box), box: t.box });
    return { ...t, now: t.now ?? t.chosen };
  }
  if (t.kind === 'same') return t;
  if (t.kind === 'check') {
    if (!(await tryCdp(tab.id))) await page(tab.id, 'clickFallback', { ...f, ref: t.ref }, t.frameId);
    else {
      await point(tab, ctx, { cursor: { x: t.x, y: t.y }, click: true });
      await mouseClick(tab.id, t);
    }
    for (let i = 0; i < 8; i++) {
      const now = await page(tab.id, 'isOn', { ref: t.ref }, t.frameId).catch(() => null);
      if (!now || now.on === t.want) return t; // (gone: the click led somewhere else)
      await sleep(50);
    }
    throw new Error(`${t.desc} did not change when clicked${t.covered ? `: ${t.covered} covers it` : ''}.`);
  }
  await point(tab, ctx, { cursor: centre(t.box), box: t.box });
  if (await tryCdp(tab.id)) {
    if (value) await cdp(tab.id, 'Input.insertText', { text: value });
    else if (!f.append && !t.empty) await pressKey(tab.id, 'Delete', keyFallback(tab.id, t.frameId));
  } else {
    await page(tab.id, 'setValue', { value, append: !!f.append }, t.frameId);
  }
  return t;
}

/** `fields`: {"First name": "Ada", "#city": "Köln"} or [{target, value}, …]. */
function fieldList(fields) {
  if (Array.isArray(fields)) return fields.map(aimed);
  return Object.entries(fields && typeof fields === 'object' ? fields : {}).map(([target, value]) => ({ ...aim(target), value }));
}

// ---------------------------------------------------------------- many steps in one call

// How a step is written: the verb with what it acts on ({"click": "b12"}), further arguments next
// to it ({"type": "b4", "value": "Ada", "submit": true}). Verb → command, name of its main argument.
const VERBS = {
  click: ['click', 'target'], type: ['type', 'target'], fill: ['fill_form', 'fields'], press: ['press_key', 'key'],
  select: ['select_option', 'target'], hover: ['hover', 'target'], scroll: ['scroll', 'target'], drag: ['drag', 'target'],
  upload: ['upload_file', 'target'], download: ['download', 'target'], login: ['login', 'account'], wait: ['wait_for', 'target'], dialog: ['handle_dialog', 'accept'], navigate: ['navigate', 'url'],
  open: ['open', 'url'], snapshot: ['snapshot', 'area'], screenshot: ['screenshot', 'target'], evaluate: ['evaluate', 'script'], debug: ['debug', 'what'],
};
const READS = /^(snapshot|screenshot|evaluate|debug|download)$/;

export function parseStep(step) {
  if (!step || typeof step !== 'object' || Array.isArray(step)) throw new Error(`A step is an object like {"click": "b12"}, not ${JSON.stringify(step)}.`);
  const verb = Object.keys(step).find((k) => Object.hasOwn(VERBS, k));
  if (!verb) throw new Error(`No verb in ${JSON.stringify(step).slice(0, 120)}. Verbs: ${Object.keys(VERBS).join(', ')}.`);
  const { [verb]: main, optional, ...rest } = step;
  const [method, key] = VERBS[verb];
  const args = { ...rest };
  if (main && typeof main === 'object' && !Array.isArray(main) && verb !== 'fill') Object.assign(args, main);
  else if (verb === 'dialog') args.accept = main !== false;
  else if (main !== true && main !== null && main !== '') args[key] = main;
  if (verb === 'scroll' && /^(up|down|top|bottom)$/.test(args.target)) {
    args.to = args.target;
    delete args.target;
  }
  if (verb === 'navigate' && /^(back|forward|reload)$/.test(args.url)) {
    args.to = args.url;
    delete args.url;
  }
  if (verb === 'download' && /^https?:\/\//i.test(args.target)) {
    args.url = args.target;
    delete args.target;
  }
  if (verb === 'wait') {
    if (typeof args.target === 'number') args.ms = args.target;
    else if (args.target === 'idle') args.idle = true;
    else if (args.target) {
      const a = aim(args.target);
      if (a.selector) args.selector = a.selector;
      else args.text = a.text_match ?? String(args.target);
    }
    delete args.target;
  }
  return { verb, method, args, optional: !!optional, main };
}

const fileSize = (n) => (n > 0 ? (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`) : '');

// ---------------------------------------------------------------- commands

const commands = {
  async tabs(p, ctx) {
    if (p.site) {
      const site = parseSite(p.site);
      if (!site) throw new Error(`Not a website: ${JSON.stringify(p.site)}. Give a host like "github.com".`);
      await requireAccess(ctx.session, site === 'file://' ? 'file:///' : `https://${site}/`, 'read', ctx.timeoutMs);
    }
    const settings = await loadSettings();
    const mine = [];
    const shared = [];
    let hidden = 0;
    for (const t of await chrome.tabs.query({})) {
      if (ctx.session.tabs.has(t.id)) mine.push(t);
      else if (t.incognito) continue;
      else if (readable(settings, urlOf(t))) shared.push(t);
      else if (siteOf(urlOf(t)) !== null) hidden++;
    }
    const sel = ctx.session.selected;
    const row = (t, flags) => {
      const f = [t.id === sel ? 'SELECTED' : '', ...flags].filter(Boolean).join(', ');
      return `${t.id === sel ? '*' : ' '} ${t.id}  ${f ? `[${f}] ` : ''}${describe(t, settings)}`;
    };
    const lines = [];
    lines.push(mine.length ? 'Your tabs (opened by you, in the background):' : 'You have no tabs of your own yet. Use open to start one in the background.');
    for (const t of mine) lines.push(row(t, []));
    if (shared.length) {
      lines.push('', "The user's tabs on websites you may use:");
      for (const t of shared) {
        const { level } = levelFor(settings, siteOf(urlOf(t)));
        const other = ownerOf(t.id);
        lines.push(row(t, [t.active ? 'in front' : '', covers(level, 'full') ? '' : 'read only', other ? `opened by agent "${other.label}"` : '']));
      }
    }
    if (hidden) {
      lines.push('', `${hidden} more tab${hidden === 1 ? ' is' : 's are'} on websites the user has not allowed. To work on one, call tabs with site="<host>": that asks the user.`);
    }
    if (sel === null && (mine.length || shared.length)) lines.push('', '(no tab selected: tabs with select, or open)');
    return out(lines.join('\n'));
  },

  async select_tab(p, ctx) {
    const tab = await getTab({ tab: p.tab }, ctx.session);
    await allow(tab, ctx, 'read', null);
    setSelected(ctx.session, tab.id);
    return out(`Selected tab ${tab.id}: ${describe(tab, await loadSettings())}`);
  },

  async show_tab(p, ctx) {
    const tab = await getTab(p, ctx.session);
    await allow(tab, ctx, 'read', null);
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    return out(`Brought tab ${tab.id} to the front: ${describe(tab, await loadSettings())}`);
  },

  async open(p, ctx) {
    checkUrl(p.url, 'open');
    await requireAccess(ctx.session, p.url, 'read', ctx.timeoutMs);
    const tab = await openTab(ctx.session, p.url);
    ctx.tabId = tab.id;
    ctx.site = siteOf(p.url);
    return loaded(await waitLoad(tab.id, Math.min(ctx.timeoutMs - 2000, 40_000)), p, ctx, `Opened tab ${tab.id} in the background`);
  },

  async navigate(p, ctx) {
    const tab = await getTab(p, ctx.session);
    // Sending one of the user's own tabs somewhere else changes what they see: full access.
    await allow(tab, ctx, 'full', null);
    if (p.url) {
      checkUrl(p.url, 'navigate');
      await requireAccess(ctx.session, p.url, 'read', ctx.timeoutMs);
      await chrome.tabs.update(tab.id, { url: p.url });
    } else if (p.to === 'back' || p.to === 'forward') {
      const back = p.to === 'back';
      await (back ? chrome.tabs.goBack(tab.id) : chrome.tabs.goForward(tab.id)).catch(() => {
        throw new Error(`There is no ${back ? 'earlier' : 'later'} page in this tab.`);
      });
    }
    else if (p.to === 'reload') await chrome.tabs.reload(tab.id);
    else throw new Error('Give url or to (back, forward, reload).');
    return loaded(await waitLoad(tab.id, Math.min(ctx.timeoutMs - 2000, 40_000)), p, ctx, `Tab ${tab.id}`);
  },

  async snapshot(p, ctx) {
    const tab = await use(p, ctx, 'read');
    return out((await readPage(tab, ctx, p)).text);
  },

  async click(p, ctx) {
    const tab = await use(p, ctx, 'full');
    if (!hasTarget(p)) throw new Error('click needs a target.');
    let note = '';
    let r;
    if (await tryCdp(tab.id)) {
      r = await pointAt(tab, ctx, { ...p, press: true });
      if (r.covered) note = ` Note: the click point was covered by ${r.covered}.`;
      await point(tab, ctx, { cursor: { x: r.x, y: r.y }, click: true });
      await mouseClick(tab.id, r, p);
    } else {
      r = await onTarget(tab, ctx, 'clickFallback', p);
      note = ' Note: debugger unavailable, used a synthetic click.';
    }
    return withSnapshot(tab.id, p, `Clicked ${named(r)}.${note}`, ctx);
  },

  async type(p, ctx) {
    const tab = await use(p, ctx, 'full');
    const f = await fillOne(tab, ctx, p);
    f.now ??= f.kind ? null : (await page(tab.id, 'fieldValue', {}, f.frameId)).value;
    let text = `Typed into ${named(f)}` + (f.now === null ? '' : `: ${JSON.stringify(f.now.length > 100 ? f.now.slice(0, 100) + '…' : f.now)}`);
    if (p.submit) {
      await guardDialog(tab.id, () => pressKey(tab.id, 'Enter', keyFallback(tab.id, f.frameId)));
      text += ', pressed Enter';
    }
    return withSnapshot(tab.id, p, text + '.', ctx);
  },

  async press_key(p, ctx) {
    const tab = await use(p, ctx, 'full');
    await guardDialog(tab.id, () => pressKey(tab.id, p.key, keyFallback(tab.id)));
    // Where the focus went is all that Tab changes.
    const on = /(^|\+)tab$/i.test(p.key) ? await page(tab.id, 'focused').catch(() => null) : null;
    return withSnapshot(tab.id, p, `Pressed ${p.key}${on ? `, the focus is now on ${on.desc}` : ''}.`, ctx, !on);
  },

  async scroll(p, ctx) {
    const tab = await use(p, ctx, 'read');
    const r = hasTarget(p) ? await onTarget(tab, ctx, 'scroll', p, 'read') : await page(tab.id, 'scroll', p);
    return withSnapshot(tab.id, p, r.text, ctx, !hasTarget(p));
  },

  async hover(p, ctx) {
    const tab = await use(p, ctx, 'read');
    if (!hasTarget(p)) throw new Error('hover needs a target.');
    let r;
    if (await tryCdp(tab.id)) {
      r = await pointAt(tab, ctx, p, 'read');
      await point(tab, ctx, { cursor: { x: r.x, y: r.y } });
      await cdp(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: r.x, y: r.y });
    } else {
      r = await onTarget(tab, ctx, 'hoverFallback', p, 'read');
    }
    await sleep(150);
    return withSnapshot(tab.id, p, `Hovering ${named(r)}.`, ctx);
  },

  async select_option(p, ctx) {
    const tab = await use(p, ctx, 'full');
    const r = await onTarget(tab, ctx, 'selectOption', { ...p, option: p.option ?? p.value });
    await point(tab, ctx, { cursor: centre(r.box), box: r.box });
    return withSnapshot(tab.id, p, `Selected ${JSON.stringify(r.chosen)} in ${named(r)}.`, ctx);
  },

  async wait_for(p, ctx) {
    if (p.ms) {
      const ms = Math.min(Number(p.ms) || 0, 30_000, ctx.timeoutMs - 1000);
      await sleep(Math.max(0, ms));
      return plain(`Waited ${ms} ms.`);
    }
    if (!p.selector && !p.text && !p.url && !p.idle) throw new Error('wait needs text, selector, url or idle.');
    const tab = await wake(await getTab(p, ctx.session));
    await allow(tab, ctx, 'read');
    if (p.idle) await tryCdp(tab.id); // from here on requests are seen
    const limit = Math.min(Number(p.timeout_ms) || 10_000, 60_000, Math.max(1000, ctx.timeoutMs - 1500));
    const start = Date.now();
    let lastErr = '';
    while (Date.now() - start <= limit) {
      const t = await chrome.tabs.get(tab.id).catch(() => null);
      if (!t) throw new Error('The tab was closed.');
      const settings = await loadSettings();
      let met = !p.url || urlOf(t).includes(p.url);
      if (met && p.idle) met = t.status === 'complete' && networkIdle(tab.id);
      if (met && (p.selector || p.text)) {
        try {
          checkScriptable(t);
          // The tab may have moved on to a website that is not allowed.
          if (!readable(settings, urlOf(t))) throw new Error(`the tab is on ${siteOf(urlOf(t))}, which is not allowed yet`);
          const c = await page(tab.id, 'check', p);
          met = c.met;
          if (p.state === 'hidden' ? met && c.frames : !met && c.frames) {
            const hidden = p.state === 'hidden'; // then in no frame may it be left
            for (const f of await childFrames(tab.id, siteOf(urlOf(t)))) {
              if (!f.own && !readable(settings, f.url)) continue;
              const there = (await page(tab.id, 'check', p, f.frameId).catch(() => null))?.met ?? hidden;
              met = hidden ? met && there : met || there;
            }
          }
        } catch (e) {
          lastErr = e.message;
          if (/Invalid CSS selector|does not let extensions/.test(lastErr)) throw e;
          met = false; // still loading
        }
      }
      if (met) return out(`There after ${Date.now() - start} ms${p.url ? `: ${describe(t, settings)}` : '.'}`);
      await sleep(80);
    }
    const what = [p.selector && `selector ${JSON.stringify(p.selector)}`, p.text && `text ${JSON.stringify(p.text)}`, p.url && `an address with ${JSON.stringify(p.url)}`, p.idle && 'the network to rest']
      .filter(Boolean)
      .join(' and ');
    throw new Error(`Timed out after ${limit} ms waiting for ${what}${p.selector || p.text ? ` to be ${p.state === 'hidden' ? 'hidden' : 'visible'}` : ''}.${lastErr ? ' Last error: ' + lastErr : ''}`);
  },

  async screenshot(p, ctx) {
    let tab = await getTab(p, ctx.session);
    checkScriptable(tab);
    await allow(tab, ctx, 'read');
    tab = await wake(tab);
    // Our own indicator does not belong in the picture.
    await veil(tab.id, true);
    try {
      if (/\.pdf$/i.test(p.path || '')) {
        const { data } = await cdp(tab.id, 'Page.printToPDF', { printBackground: true });
        return { image: data, mimeType: 'application/pdf', text: 'The page as PDF.', untrusted: true };
      }
      const m = await page(tab.id, 'metrics');
      const part = Math.min(1, Math.max(0.1, Number(p.scale) || 1));
      const scale = part / Math.max(1, m.dpr); // picture in CSS pixels: smaller, and coordinates match
      const format = /\.png$/i.test(p.path || '') ? 'png' : /\.jpe?g$/i.test(p.path || '') ? 'jpeg' : 'webp';
      let clip;
      let what = 'viewport';
      let note = '';
      if (hasTarget(p)) {
        const r = await onTarget(tab, ctx, 'rect', p, 'read');
        const now = await page(tab.id, 'metrics'); // finding it has scrolled the page
        clip = { x: r.x + now.scrollX, y: r.y + now.scrollY, width: Math.max(1, r.width), height: Math.max(1, Math.min(r.height, 8000)), scale };
        what = r.desc;
        if (r.height > 8000) note = ` (cut at 8000 of ${Math.round(r.height)} px)`;
      } else if (p.full_page) {
        const lm = await cdp(tab.id, 'Page.getLayoutMetrics');
        const size = lm.cssContentSize || lm.contentSize;
        const height = Math.min(size.height, 8000);
        if (size.height > 8000) note = ` (cut at 8000 of ${Math.round(size.height)} px)`;
        clip = { x: 0, y: 0, width: size.width, height, scale };
        what = 'full page';
      } else {
        clip = { x: m.scrollX, y: m.scrollY, width: m.width, height: m.height, scale };
      }
      const shoot = (ms) =>
        Promise.race([
          cdp(tab.id, 'Page.captureScreenshot', { format, ...(format === 'png' ? {} : { quality: 82 }), clip, captureBeyondViewport: !!p.full_page || hasTarget(p) }),
          sleep(ms).then(() => null),
        ]);
      // Chrome draws background tabs on request, without bringing them to the front.
      let shot = await shoot(6000);
      if (!shot && !tab.active) {
        // Nothing came (a busy computer, or Chrome let the page rest): say once more that this
        // page counts as looked at, and ask again with more patience.
        await cdp(tab.id, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
        await cdp(tab.id, 'Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
        shot = await shoot(12_000);
      }
      if (!shot && ctx.session.tabs.has(tab.id) && !tab.active) {
        // It did not this time. In a window the user is not using, the agent's own tab may come
        // to the front of that window (the window itself stays where it is).
        const win = await chrome.windows.get(tab.windowId).catch(() => null);
        if (win && !win.focused) {
          await chrome.tabs.update(tab.id, { active: true });
          await sleep(250);
          shot = await shoot(8000);
        }
      }
      if (!shot) {
        throw new Error('Chrome did not draw this background tab in time. Use snapshot to read the page; if the user wants to look at it, tabs with show brings it to the front.');
      }
      return {
        image: shot.data,
        mimeType: `image/${format}`,
        text: `Screenshot of ${what}: ${Math.round(clip.width)}×${Math.round(clip.height)} px${part < 1 ? `, scaled to ${part} (divide by it for "@x,y")` : ''}${note}.`,
        untrusted: true,
      };
    } finally {
      veil(tab.id, false);
    }
  },

  async evaluate(p, ctx) {
    const tab = await use(p, ctx, 'full');
    // A lone expression is meant as its value: nobody has to think of `return`.
    const lone = `(async () => (\n${String(p.script).replace(/[\s;]+$/, '')}\n))()`;
    const { exceptionDetails: body } = await cdp(tab.id, 'Runtime.compileScript', { expression: lone, sourceURL: '', persistScript: false });
    const limit = Math.max(1000, ctx.timeoutMs - 3000);
    const g = await Promise.race([
      guardDialog(tab.id, () => cdp(tab.id, 'Runtime.evaluate', { expression: body ? `(async () => {\n${p.script}\n})()` : lone, awaitPromise: true, userGesture: true })),
      sleep(limit).then(() => null),
    ]);
    if (!g) throw new Error(`The script did not finish within ${Math.round(limit / 1000)} s (a promise that never resolves?). It may still be running.`);
    if (g.dialog) return plain(`The script opened a dialog. ${dialogNote(g.dialog)}`);
    const r = g.result;
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(d.exception?.description || d.text || 'Exception in evaluate');
    }
    const v = r.result;
    let text = v.type === 'undefined' ? 'undefined' : v.type === 'object' && v.objectId ? await valueText(tab.id, v.objectId) : 'value' in v ? JSON.stringify(v.value) : v.unserializableValue || v.description;
    const max = Math.max(200, Number(p.max_chars) || 12_000);
    if (text && text.length > max) text = text.slice(0, max) + `\n… (${text.length - max} more characters; return less, or raise max_chars)`;
    return out(text ?? 'undefined');
  },

  async console_logs(p, ctx) {
    const tab = await use(p, ctx, 'read');
    return out(await consoleText(tab.id, p));
  },

  async network_requests(p, ctx) {
    const tab = await use(p, ctx, 'read');
    return out(await networkText(tab.id, p));
  },

  async debug(p, ctx) {
    const what = p.what;
    if (what === 'downloads') return commands.downloads(p, ctx);
    // Changing how the page behaves, running steps and seeing what was sent needs full access.
    const full = what === 'emulate' || what === 'mock' || what === 'request' || ((what === 'vitals' || what === 'profile') && (p.reload || p.steps));
    const kinds = ['console', 'network', 'request', 'vitals', 'profile', 'inspect', 'storage', 'emulate', 'mock', 'downloads'];
    if (!kinds.includes(what)) throw new Error(`debug needs what: ${kinds.join(', ')} or status.`);
    const tab = await use(p, ctx, full ? 'full' : 'read');
    if (!(await tryCdp(tab.id))) throw new Error('debug needs the debugger (another debugger is attached to this tab?).');
    const reload = async () => {
      await cdp(tab.id, 'Page.reload');
      const t = await waitLoad(tab.id, 25_000);
      await sleep(600); // late shifts and long tasks count too
      await allow(t, ctx, 'read');
    };
    if (what === 'console') return out(await consoleText(tab.id, p));
    if (what === 'network') return out(await networkText(tab.id, p));
    if (what === 'request') return out(await requestText(tab.id, p));
    if (what === 'storage') return out(await storageText(tab.id));
    if (what === 'emulate') return plain(await emulateText(tab.id, p));
    if (what === 'mock') return plain(await mockText(tab.id, p));
    if (what === 'vitals') {
      if (p.reload) await reload();
      return out(await vitalsText(tab.id));
    }
    if (what === 'profile') {
      let did = '';
      const text = await profileText(tab.id, async () => {
        if (p.steps) did = (await runSteps({ tab: p.tab, steps: p.steps }, ctx)).text + '\n';
        else if (p.reload) await reload();
        else await sleep(Math.min(Math.max(100, Number(p.ms) || 2000), 20_000));
      });
      return out(did + text);
    }
    if (!hasTarget(p)) throw new Error('inspect needs a target.');
    const m = await onTarget(tab, ctx, 'mark', p, 'read');
    try {
      return out(await inspectText(tab.id, m, p.props));
    } finally {
      page(tab.id, 'unmarkFile', { token: m.token }, m.frameId).catch(() => {});
    }
  },

  async drag(p, ctx) {
    const tab = await use(p, ctx, 'full');
    const to = p.to ? aim(p.to) : { ref: p.to_ref, selector: p.to_selector, text_match: p.to_text_match };
    if (!hasTarget(p) || !hasTarget(to)) throw new Error('drag needs a target and `to`, the target to drop it on.');
    if (!(await tryCdp(tab.id))) throw new Error('drag needs the debugger (another debugger is attached to this tab?).');
    // Bring the target into view first, then the source: only as far as needed, so both are visible.
    await pointAt(tab, ctx, { ...to, keep: true });
    const a = await pointAt(tab, ctx, { ...p, keep: true });
    const b = await pointAt(tab, ctx, { ...to, keep: true });
    // Chrome intercepts HTML5 dragging (draggable); otherwise mouse events do (lists, sliders).
    await cdp(tab.id, 'Input.setInterceptDrags', { enabled: true }).catch(() => {});
    const intercepted = waitEvent(tab.id, 'Input.dragIntercepted', 1500);
    const mouse = (type, x, y, extra = {}) => cdp(tab.id, 'Input.dispatchMouseEvent', { type, x, y, button: 'left', ...extra });
    let html5 = null;
    try {
      await point(tab, ctx, { cursor: { x: a.x, y: a.y } });
      await mouse('mouseMoved', a.x, a.y, { buttons: 0 });
      await mouse('mousePressed', a.x, a.y, { buttons: 1, clickCount: 1 });
      indicate(tab.id, ctx.session, { busy: true, action: ctx.action, cursor: { x: b.x, y: b.y }, hold: true }).catch(() => {});
      const steps = 8;
      for (let i = 1; i <= steps; i++) {
        const x = a.x + ((b.x - a.x) * i) / steps;
        const y = a.y + ((b.y - a.y) * i) / steps;
        await mouse('mouseMoved', x, y, { buttons: 1 });
        await sleep(16);
      }
      html5 = await Promise.race([intercepted, sleep(120).then(() => null)]);
      if (html5?.data) {
        for (const type of ['dragEnter', 'dragOver', 'drop']) {
          await cdp(tab.id, 'Input.dispatchDragEvent', { type, x: b.x, y: b.y, data: html5.data });
        }
      }
      await mouse('mouseReleased', b.x, b.y, { buttons: 0, clickCount: 1 });
    } finally {
      await cdp(tab.id, 'Input.setInterceptDrags', { enabled: false }).catch(() => {});
    }
    return withSnapshot(tab.id, p, `Dragged ${named(a)} onto ${named(b)}${html5?.data ? ' (HTML5 drag and drop)' : ''}.`, ctx);
  },

  async fill_form(p, ctx) {
    const tab = await use(p, ctx, 'full');
    const fields = fieldList(p.fields);
    if (!fields.length) throw new Error('fill needs fields.');
    const done = [];
    for (const [i, f] of fields.entries()) {
      try {
        if (!hasTarget(f)) throw new Error('no target');
        const r = await fillOne(tab, ctx, f);
        done.push(named(r) + (/^(select|set)$/.test(r.kind) ? ` = ${JSON.stringify(r.now)}` : ''));
      } catch (e) {
        const head = done.length ? `Filled ${done.length} of ${fields.length}: ${done.join('; ')}.\n` : '';
        throw new Error(`${head}Field ${i + 1} failed: ${e.message}`);
      }
    }
    return withSnapshot(tab.id, p, `Filled ${done.length} field(s): ${done.join('; ')}.`, ctx);
  },

  async upload_file(p, ctx) {
    const tab = await use(p, ctx, 'full');
    const files = Array.isArray(p.files) ? p.files : [];
    if (!files.length) throw new Error('upload got no files.');
    const names = files.map((f) => f.name).join(', ');
    const method = p.method || 'auto';
    if (method === 'drop') {
      if (!hasTarget(p)) throw new Error('method drop needs the drop zone as target.');
      const r = await onTarget(tab, ctx, 'dropFiles', { ...p, files });
      return withSnapshot(tab.id, p, `Dropped ${names} onto ${r.desc} [${r.ref}]${r.taken ? '' : ' (the page did not handle the drop: check with snapshot)'}.`, ctx);
    }
    if (method === 'paste') {
      const r = hasTarget(p) ? await onTarget(tab, ctx, 'pasteFiles', { ...p, files }) : await page(tab.id, 'pasteFiles', { files });
      return withSnapshot(tab.id, p, `Pasted ${names} into ${r.desc} [${r.ref}]${r.taken ? '' : ' (the page did not handle the paste: check with snapshot)'}.`, ctx);
    }
    if (!(await tryCdp(tab.id))) throw new Error('upload needs the debugger; try method drop or paste.');
    const paths = files.map((f) => f.path);
    const t = hasTarget(p) ? await onTarget(tab, ctx, 'fileTarget', p) : await page(tab.id, 'fileTarget', p);
    if (t.kind === 'input') {
      try {
        if (paths.length > 1 && !t.multiple) throw new Error(`${t.desc} takes one file, got ${paths.length}.`);
        const nodeId = await markedNode(tab.id, t.token);
        // shortcut: the debugger session covers this website's frames only; attach to the frame's own target if people need file fields there.
        if (!nodeId) throw new Error('Could not reach the file field (in a frame of another website?). Method drop or paste may work.');
        await cdp(tab.id, 'DOM.setFileInputFiles', { files: paths, nodeId });
      } finally {
        await page(tab.id, 'unmarkFile', { token: t.token }, t.frameId || 0).catch(() => {});
      }
      return withSnapshot(tab.id, p, `Set ${names} on ${t.desc}.`, ctx);
    }
    // A button. Mostly its click handler calls click() on a hidden file field: catch that call
    // and give the files to that field. (Chrome opens no file chooser in a background tab, so
    // waiting for the chooser alone would not do.) A chooser that does open is answered as well.
    const HOOK = `(() => {
      if (window.__t3buFiles) return;
      const proto = HTMLInputElement.prototype;
      const orig = { click: proto.click, showPicker: proto.showPicker };
      const grab = (name) => function (...args) {
        if (this.type === 'file' && window.__t3buFiles) { window.__t3buFiles.input = this; return undefined; }
        return orig[name].apply(this, args);
      };
      window.__t3buFiles = { input: null, restore() { proto.click = orig.click; proto.showPicker = orig.showPicker; delete window.__t3buFiles; } };
      proto.click = grab('click');
      proto.showPicker = grab('showPicker');
    })()`;
    await cdp(tab.id, 'Page.setInterceptFileChooserDialog', { enabled: true });
    await cdp(tab.id, 'Runtime.evaluate', { expression: HOOK });
    try {
      const chooser = waitEvent(tab.id, 'Page.fileChooserOpened', Math.min(8000, ctx.timeoutMs - 2000));
      await point(tab, ctx, { cursor: { x: t.x, y: t.y }, click: true });
      await cdp(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: t.x, y: t.y });
      await cdp(tab.id, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: t.x, y: t.y, button: 'left', buttons: 1, clickCount: 1 });
      await cdp(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: t.x, y: t.y, button: 'left', buttons: 0, clickCount: 1 });
      // The field the page reached for, if it did (give its handler a moment to run).
      let field = null;
      for (let i = 0; i < 12 && !field; i++) {
        const got = await cdp(tab.id, 'Runtime.evaluate', { expression: 'window.__t3buFiles?.input || null' });
        if (got.result?.objectId) field = got.result;
        else await sleep(60);
      }
      if (field) {
        chooser.cancel();
        const multiple = await cdp(tab.id, 'Runtime.callFunctionOn', { objectId: field.objectId, functionDeclaration: 'function () { return this.multiple; }', returnByValue: true });
        if (paths.length > 1 && !multiple.result?.value) throw new Error(`The file field behind ${t.desc} takes one file, got ${paths.length}.`);
        await cdp(tab.id, 'DOM.setFileInputFiles', { files: paths, objectId: field.objectId });
      } else {
        const ev = await chooser;
        if (!ev) throw new Error(`Clicking ${t.desc} [${t.ref}] opened no file chooser. Is it a drop zone (method drop) or is the file field elsewhere?`);
        if (paths.length > 1 && ev.mode === 'selectSingle') throw new Error(`The file chooser of ${t.desc} takes one file, got ${paths.length}.`);
        await cdp(tab.id, 'DOM.setFileInputFiles', { files: paths, backendNodeId: ev.backendNodeId });
      }
    } finally {
      await cdp(tab.id, 'Runtime.evaluate', { expression: 'window.__t3buFiles?.restore()' }).catch(() => {});
      await cdp(tab.id, 'Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
    }
    return withSnapshot(tab.id, p, `Chose ${names} in the file chooser of ${t.desc} [${t.ref}].`, ctx);
  },

  async handle_dialog(p, ctx) {
    const tab = await getTab(p, ctx.session);
    await allow(tab, ctx, 'full');
    const d = dialogs.get(tab.id);
    if (!(await tryCdp(tab.id))) throw new Error('dialog needs the debugger.');
    const accept = p.accept !== false;
    try {
      await cdp(tab.id, 'Page.handleJavaScriptDialog', { accept, ...(p.text !== undefined ? { promptText: String(p.text) } : {}) });
    } catch (e) {
      dialogs.delete(tab.id); // answered by somebody else
      if (!d || /no dialog/i.test(e.message)) throw new Error('No dialog is open in this tab.');
      throw e;
    }
    dialogs.delete(tab.id);
    const what = d ? `${d.type} ${JSON.stringify(d.message || '')}` : 'the dialog';
    return plain(`${accept ? 'Accepted' : 'Dismissed'} ${what}${p.text !== undefined ? ` with ${JSON.stringify(String(p.text))}` : ''}.`);
  },

  /** Sign in with an account the user has saved in Chrome. */
  async login(p, ctx) {
    const tab = await use(p, ctx, 'full');
    if (!(await tryCdp(tab.id))) throw new Error('login needs the debugger.');
    const r = await login(tab, {
      account: typeof p.account === 'string' ? p.account.trim() : '',
      timeoutMs: ctx.timeoutMs,
      click: async (ref) => {
        const at = await onTarget(tab, ctx, 'point', { ref });
        await point(tab, ctx, { cursor: { x: at.x, y: at.y }, click: true });
        await mouseClick(tab.id, at);
      },
      choosing: () => indicate(tab.id, ctx.session, { busy: false, action: chrome.i18n.getMessage('actChoose') }).catch(() => {}),
    });
    if (r.waiting) throw new Error(r.text);
    return withSnapshot(tab.id, p, r.text, ctx);
  },

  /** Save a file through the user's Chrome, signed in as they are, and say where it is. */
  async download(p, ctx) {
    let { url } = p;
    let tab = null;
    let from = null;
    if (!url) {
      if (!hasTarget(p)) throw new Error('download needs a link, button or picture as target, or a URL.');
      tab = await use(p, ctx, 'full');
      from = await onTarget(tab, ctx, 'fileSource', p);
      url = from.url;
    } else if (!/^https?:\/\//i.test(url)) throw new Error('download takes http and https addresses.');
    if (url && !url.startsWith('data:')) await requireAccess(ctx.session, url, 'full', ctx.timeoutMs);
    const end = Date.now() + ctx.timeoutMs - 3000;
    let id;
    if (url) id = await chrome.downloads.download({ url, saveAs: false });
    else {
      let made = null;
      // The page may start it late (it makes the file first). Only a file of this website counts.
      const seen = (d) => { if ([d.referrer, d.url, d.finalUrl].some((u) => u && siteOf(u.replace(/^blob:/, '')) === ctx.site) || d.url.startsWith('data:')) made ??= d.id; };
      chrome.downloads.onCreated.addListener(seen);
      try {
        await commands.click({ ...p, snapshot: false }, ctx);
        for (const stop = Math.min(end, Date.now() + 10_000); made === null && Date.now() < stop; ) await sleep(100);
      } finally {
        chrome.downloads.onCreated.removeListener(seen);
      }
      if (made === null) throw new Error(`Clicked ${from.desc} [${from.ref}], but no download started within 10 seconds.`);
      id = made;
    }
    for (;;) {
      const [d] = await chrome.downloads.search({ id });
      if (!d) throw new Error('The download is gone from the list of Chrome.');
      // It may have been sent on to another website. Blocked stays blocked.
      const site = siteOf(d.finalUrl || d.url);
      if (site !== null && levelFor(await loadSettings(), site).level === 'block') {
        await chrome.downloads.cancel(id).catch(() => {});
        await chrome.downloads.removeFile(id).catch(() => {});
        throw new Error(`The file comes from ${site}, which the user has blocked.`);
      }
      if (!/^(safe|accepted|allowlistedByPolicy|deepScannedSafe)$/.test(d.danger)) return plain(`Chrome holds ${d.filename} back (${d.danger}). The user has to keep or discard it in Chrome's downloads.`);
      if (d.state === 'interrupted') throw new Error(`The download failed (${d.error || 'interrupted'}): ${cleanUrl(d.finalUrl || d.url)}`);
      if (d.state === 'complete') return plain(`Downloaded ${d.filename} (${fileSize(d.fileSize || d.totalBytes) || 'empty'}${d.mime ? `, ${d.mime}` : ''}).${d.mime === 'text/html' ? ' This is a web page: if you wanted a file, click the button on the page that makes it.' : ''}`);
      if (Date.now() > end) return plain(`Still downloading ${d.filename || cleanUrl(url)}: ${fileSize(d.bytesReceived) || '0 KB'} of ${fileSize(d.totalBytes) || '?'}. See debug downloads.`);
      await sleep(150);
    }
  },

  async downloads(p) {
    const settings = await loadSettings();
    const since = Date.now() - 6 * 3600_000;
    const all = (await chrome.downloads.search({ orderBy: ['-startTime'], limit: 100 })).filter((d) => Date.parse(d.startTime) >= since);
    // Only downloads from websites the agent may read.
    const list = all.filter((d) => readable(settings, d.referrer || d.finalUrl || d.url)).slice(0, Math.max(1, Number(p.last) || 10));
    const skipped = all.length - all.filter((d) => readable(settings, d.referrer || d.finalUrl || d.url)).length;
    const tail = skipped ? `\n(${skipped} more from websites that are not allowed)` : '';
    if (!list.length) return plain(`No downloads in the last 6 hours.${tail}`);
    return plain(
      list
        .map((d) => {
          const state = d.state === 'in_progress' ? `downloading ${fileSize(d.bytesReceived)} of ${fileSize(d.totalBytes) || '?'}` : d.state === 'interrupted' ? `failed (${d.error || 'interrupted'})` : 'done';
          return `${d.filename || '(no file yet)'}  [${state}${d.state === 'complete' ? ', ' + fileSize(d.fileSize || d.totalBytes) : ''}] from ${cleanUrl(d.finalUrl || d.url)}  ${new Date(d.startTime).toLocaleTimeString()}`;
        })
        .join('\n') + tail,
    );
  },

  async close_tab(p, ctx) {
    const tab = await getTab(p, ctx.session);
    // Its own tabs the agent may always close; the user's only with full access to the website.
    await allow(tab, ctx, 'full', null);
    const settings = await loadSettings();
    let text = `Closed tab ${tab.id}: ${describe(tab, settings)}`;
    if (ctx.session.selected === tab.id) {
      const next = [...ctx.session.tabs].filter((id) => id !== tab.id).pop() ?? null;
      const t = next === null ? null : await chrome.tabs.get(next).catch(() => null);
      setSelected(ctx.session, t ? next : null);
      if (t) text += `\nNow selected: tab ${next}: ${describe(t, settings)}`;
    }
    await chrome.tabs.remove(tab.id);
    ctx.tabId = null;
    return out(text);
  },
};

const NUMBERS = ['tab', 'limit', 'max_chars', 'last', 'ms', 'timeout_ms', 'width', 'height', 'cpu', 'status', 'id', 'scale'];
const TEXTS = ['area', 'search', 'filter', 'url', 'selector', 'text', 'script'];
const CHOICES = { mode: ['interactive', 'text'], level: ['all', 'log', 'info', 'debug', 'warn', 'error'], state: ['visible', 'hidden'], button: ['left', 'right', 'middle'] };

/** Say what is wrong with an argument, instead of an answer that only looks right. */
function checkArgs(p) {
  for (const [k, v] of Object.entries(p)) {
    if (v === undefined || v === null) continue;
    if (NUMBERS.includes(k) && (typeof v === 'boolean' || v === '' || !Number.isFinite(Number(v)))) throw new Error(`${k} must be a number, not ${JSON.stringify(v)}.`);
    if (NUMBERS.includes(k)) p[k] = Number(v);
    if (TEXTS.includes(k) && typeof v === 'object') throw new Error(`${k} must be text, not ${JSON.stringify(v).slice(0, 80)}.`);
    if (TEXTS.includes(k)) p[k] = String(v);
    if (Object.hasOwn(CHOICES, k) && !CHOICES[k].includes(v)) throw new Error(`${k} must be one of ${CHOICES[k].join(', ')}, not ${JSON.stringify(v)}.`);
  }
  return p;
}

/** `target` as agents write it → ref, selector, text_match or at. */
function aimed({ target, ...p }) {
  return target === undefined ? p : { ...p, ...aim(target) };
}

async function checkRunning(session) {
  if ((await loadSettings()).paused) throw new Error(PAUSED_ALL);
  if (session.paused) throw new Error(PAUSED);
}

/** Run the steps in order; stops at the first failure (unless the step is `optional`). */
async function runSteps(p, ctx) {
  const steps = Array.isArray(p.steps) ? p.steps : [];
  if (!steps.length) throw new Error('act needs steps, e.g. [{"click": "b12"}].');
  if (steps.length > 50) throw new Error('At most 50 steps in one call.');
  const end = Date.now() + ctx.timeoutMs - 4000;
  const lines = [];
  const images = [];
  let failed = false;
  let tabId = null;
  let last = '';
  const say = (i, text) => lines.push(steps.length > 1 ? `${i + 1}. ${text}` : text);
  for (const [i, raw] of steps.entries()) {
    let step = null;
    try {
      step = parseStep(raw);
      if (i > 0) await checkRunning(ctx.session); // the user may press Stop between two steps
      if (Date.now() > end) throw new Error('not run, the time for one call is used up. Send the remaining steps again.');
      if (tabId !== null && dialogs.has(tabId) && step.verb !== 'dialog') throw new Error(dialogNote(dialogs.get(tabId)));
      ctx.timeoutMs = end - Date.now() + 2000;
      ctx.action = actionText(step.method);
      ctx.batch = true;
      const r = await commands[step.method](checkArgs({ tab: p.tab, ...aimed(step.args) }), ctx);
      if (r.image) images.push({ data: r.image, mimeType: r.mimeType });
      if (r.images) images.push(...r.images);
      say(i, r.text);
      last = step.method;
      if (ctx.tabId !== null && i < steps.length - 1 && !dialogs.has(ctx.tabId)) await arrive(ctx.tabId).catch(() => {});
      for (const t of await newTabs(ctx.session)) lines.push(t);
    } catch (e) {
      if (step?.optional && !/paused T3 Browser Use/.test(e.message)) {
        say(i, `Skipped (optional): ${e.message}`);
        continue;
      }
      const rest = steps.length - i - 1;
      say(i, `${step ? step.verb : 'Step'} failed: ${e.message}${rest ? `\nNot run: the ${rest} step${rest === 1 ? '' : 's'} after it.` : ''}`);
      failed = true;
      break;
    } finally {
      tabId = ctx.tabId;
      ctx.batch = false;
    }
  }
  return { text: lines.join('\n'), images, failed, last };
}

commands.act = async function act(p, ctx) {
  const started = Date.now();
  ctx.since = started;
  const r = await runSteps(p, ctx);
  const parts = [r.text];
  const tabId = p.tab ?? ctx.session.selected;
  const allowed = ctx.tabId !== null; // some step got as far as an allowed tab
  const reading = READS.test(r.last) && !r.failed;
  const note = tabId !== null && dialogs.has(Number(tabId)) ? dialogNote(dialogs.get(Number(tabId))) : '';
  if (note) parts.push(...(r.text.includes(note) ? [] : [note]));
  else if (tabId !== null && allowed && p.snapshot !== false && !reading && !ctx.session.paused) parts.push(await look(Number(tabId), ctx, true));
  else if (ctx.tabId !== null && !reading) {
    // Nobody looks at the page, but a request of the last step may still fail.
    await sleep(60);
    for (const end = Date.now() + 1500; busySince(ctx.tabId, started) && Date.now() < end; ) await sleep(40);
  }
  if (ctx.tabId !== null) {
    const bad = problemsSince(ctx.tabId, started);
    if (bad.length) parts.push(`Errors during this: ${bad.slice(0, 4).join(' | ')}${bad.length > 4 ? ` and ${bad.length - 4} more` : ''}`);
  }
  return out(parts.join('\n'), { images: r.images, failed: r.failed });
};

/** Run one command from an agent. */
export async function run(method, params, timeoutMs) {
  const { _session, ...p } = params || {};
  // News about the agent's chat, not a command: it is still running, or it is done.
  if (method === 'session_alive' || method === 'session_done') {
    const known = typeof _session?.id === 'string' ? await getSession(_session.id) : null;
    if (known) await (method === 'session_done' ? done(known) : alive(known));
    return { text: 'ok' };
  }
  const session = await touchSession(_session);
  await checkRunning(session);
  const fn = Object.hasOwn(commands, method) ? commands[method] : null;
  if (!fn) throw new Error(`Unknown command ${method} (extension ${VERSION}; update the extension?)`);
  const ctx = { session, timeoutMs, tabId: null, site: null, action: actionText(method), since: Date.now(), batch: false };
  step(session, 1);
  working(session, 1);
  try {
    return await fn(checkArgs(aimed(p)), ctx);
  } finally {
    step(session, -1);
    working(session, -1);
    noteAction(session, method, ctx.site);
    if (ctx.tabId !== null) idle(ctx.tabId);
  }
}
