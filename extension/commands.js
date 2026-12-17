// The commands agents send. Each one names its session (one per chat), acts on that session's
// selected tab, checks what the user allows on the tab's website, and never takes the focus
// (only show_tab does, and only because the user asked to see the page).
//
// Pages are read through chrome.scripting (page.js); clicks, keys, screenshots, evaluate and
// the console go through chrome.debugger (CDP), so they are real.

import { readable, requireAccess } from './access.js';
import { cdp, cleanUrl, consoleLogs, dialogNote, dialogs, guardDialog, networkRequests, sleep, tryCdp, waitEvent } from './cdp.js';
import { alive, done, idle, indicate, step, veil } from './indicator.js';
import { pressKey } from './keys.js';
import { getSession, noteAction, openTab, ownerOf, setSelected, touchSession } from './sessions.js';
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
  throw new Error('No tab selected. Use open to start in a background tab of your own, or tabs and select_tab to work in a tab the user has open.');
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
  hover: 'actHover', drag: 'actDrag', upload_file: 'actUpload', evaluate: 'actScript', scroll: 'actScroll',
  snapshot: 'actRead', console_logs: 'actRead', network_requests: 'actRead', screenshot: 'actLook',
  wait_for: 'actWait', navigate: 'actLoad', open: 'actLoad',
};
const actionText = (method) => (ACTIONS[method] ? chrome.i18n.getMessage(ACTIONS[method]) : '') || '';

/**
 * Make a background tab answer. Chrome puts tabs it thinks nobody needs to sleep: it freezes
 * the pages of a collapsed tab group (their scripts stop, so they would never answer us) and
 * discards tabs when memory is short. Attaching the debugger makes the page count as visible
 * and focused; a discarded tab is loaded again.
 */
async function wake(tab) {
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
  await indicate(tab.id, ctx.session, { busy: need === 'full', action: ctx.action });
  return tab;
}

/**
 * Send the agent's pointer to where it acts (`cursor` {x, y}, `click`, `box` around a field).
 * When the tab is the one shown in its window, somebody may be watching: let the pointer arrive
 * before the click lands. Background tabs do not wait.
 */
async function point(tab, ctx, opts) {
  const travel = await indicate(tab.id, ctx.session, { busy: true, action: ctx.action, ...opts });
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

async function waitLoad(tabId, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs;
  await sleep(150);
  while (Date.now() < end) {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t) throw new Error('The tab was closed.');
    if (t.status === 'complete') return t;
    await sleep(120);
  }
  return chrome.tabs.get(tabId);
}

// ---------------------------------------------------------------- page (page.js)

async function page(tabId, fn, args = {}) {
  const target = { tabId, frameIds: [0] };
  const call = async () => {
    const [probe] = await chrome.scripting.executeScript({ target, func: () => !!globalThis.__t3bu });
    if (!probe?.result) await chrome.scripting.executeScript({ target, files: ['page.js'] });
    return chrome.scripting.executeScript({
      target,
      func: (name, a) => globalThis.__t3bu[name](a),
      args: [fn, args],
    });
  };
  // Chrome may put a tab in a collapsed group back to sleep at any moment, and a sleeping page
  // runs nothing. While the answer is outstanding, say every few seconds that the page is in use
  // (the call itself is not repeated: it would act twice).
  let done = false;
  const pending = call();
  pending.then(
    () => (done = true),
    () => (done = true),
  );
  (async () => {
    for (let i = 0; i < 6 && !done; i++) {
      await sleep(3000);
      if (!done && (await tryCdp(tabId))) await cdp(tabId, 'Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
    }
  })().catch(() => {});
  // A page that is stuck all the same (an endless script) must not hold the agent forever.
  const answer = await Promise.race([pending, sleep(20_000).then(() => 'stuck')]);
  if (answer === 'stuck') throw new Error('The page did not answer within 20 s (busy, or put to sleep by Chrome). Try again; navigate with to: "reload" if it stays that way.');
  const [res] = answer;
  const out = res?.result;
  if (!out) throw new Error('The page did not answer (still loading or navigating?). Try again.');
  if (!out.ok) throw new Error(out.error);
  return out;
}

const keyFallback = (tabId) => (d) => page(tabId, 'keyFallback', d);

// ---------------------------------------------------------------- answers

/** Text that contains page content: the server frames it as untrusted. */
function out(text, extra = {}) {
  return { text, untrusted: true, ...extra };
}

/** Our own text without page content. */
function plain(text) {
  return { text };
}

async function settle(tabId) {
  await sleep(150);
  const t = await chrome.tabs.get(tabId).catch(() => null);
  if (t?.status === 'loading') await waitLoad(tabId, 15_000);
}

async function withSnapshot(tabId, p, text, ctx, own = false) {
  if (dialogs.has(tabId)) return plain(`${text}\n${dialogNote(dialogs.get(tabId))}`);
  if (!p.snapshot) return own ? plain(text) : out(text);
  await settle(tabId);
  // The action may have led to another website; read it only if that one is allowed too.
  const t = await chrome.tabs.get(tabId).catch(() => null);
  if (t && siteOf(urlOf(t)) !== ctx.site && !readable(await loadSettings(), urlOf(t))) {
    return out(`${text}\n\nThe tab is now on ${siteOf(urlOf(t)) ?? 'a page that is not a website'}, which is not allowed yet. A snapshot there will ask the user.`);
  }
  try {
    const s = await page(tabId, 'snapshot', { delta: true });
    return out(`${text}\n\n${s.text}`, { url: s.url });
  } catch (e) {
    return out(`${text}\n\n(snapshot failed: ${e.message})`);
  }
}

function hasTarget(p) {
  return !!(p.ref || p.selector || p.text_match);
}

const checkUrl = (url, tool) => {
  if (!/^(https?|file):/i.test(url || '')) throw new Error(`${tool} needs an http(s) or file URL.`);
};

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
    if (sel === null && (mine.length || shared.length)) lines.push('', '(no tab selected: select_tab or open)');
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
    const t = await waitLoad(tab.id, Math.min(ctx.timeoutMs - 2000, 40_000));
    const settings = await loadSettings();
    if (readable(settings, urlOf(t))) indicate(t.id, ctx.session, { action: '' }).catch(() => {});
    return out(`Opened tab ${t.id} in the background: ${describe(t, settings)}${t.status !== 'complete' ? ' (still loading)' : ''}`);
  },

  async navigate(p, ctx) {
    const tab = await getTab(p, ctx.session);
    // Sending one of the user's own tabs somewhere else changes what they see: full access.
    await allow(tab, ctx, 'full', null);
    if (p.url) {
      checkUrl(p.url, 'navigate');
      await requireAccess(ctx.session, p.url, 'read', ctx.timeoutMs);
      await chrome.tabs.update(tab.id, { url: p.url });
    } else if (p.to === 'back') await chrome.tabs.goBack(tab.id);
    else if (p.to === 'forward') await chrome.tabs.goForward(tab.id);
    else if (p.to === 'reload') await chrome.tabs.reload(tab.id);
    else throw new Error('Give url or to (back, forward, reload).');
    const t = await waitLoad(tab.id, Math.min(ctx.timeoutMs - 2000, 40_000));
    const settings = await loadSettings();
    if (readable(settings, urlOf(t))) indicate(t.id, ctx.session, { action: '' }).catch(() => {});
    return out(`Tab ${t.id}: ${describe(t, settings)}${t.status !== 'complete' ? ' (still loading)' : ''}`);
  },

  async snapshot(p, ctx) {
    const tab = await use(p, ctx, 'read');
    const s = await page(tab.id, 'snapshot', p);
    return out(s.text, { url: s.url });
  },

  async click(p, ctx) {
    const tab = await use(p, ctx, 'full');
    if (!hasTarget(p)) throw new Error('click needs ref, selector or text_match.');
    let note = '';
    let desc;
    if (await tryCdp(tab.id)) {
      const pt = await page(tab.id, 'point', p);
      desc = `${pt.desc} [${pt.ref}]`;
      if (pt.covered) note = `\nNote: the click point was covered by ${pt.covered}.`;
      const button = p.button || 'left';
      const buttons = { left: 1, right: 2, middle: 4 }[button] || 1;
      await point(tab, ctx, { cursor: { x: pt.x, y: pt.y }, click: true });
      await guardDialog(tab.id, async () => {
        await cdp(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
        for (const clickCount of p.double ? [1, 2] : [1]) {
          await cdp(tab.id, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button, buttons, clickCount });
          await cdp(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button, buttons: 0, clickCount });
        }
      });
    } else {
      const r = await page(tab.id, 'clickFallback', p);
      desc = `${r.desc} [${r.ref}]`;
      note = '\nNote: debugger unavailable, used a synthetic click.';
    }
    return withSnapshot(tab.id, p, `Clicked ${desc}.${note}`, ctx);
  },

  async type(p, ctx) {
    const tab = await use(p, ctx, 'full');
    const f = await page(tab.id, 'focusField', p);
    await point(tab, ctx, { cursor: centre(f.box), box: f.box });
    const value = String(p.value ?? '');
    if (await tryCdp(tab.id)) {
      if (value) await cdp(tab.id, 'Input.insertText', { text: value });
      else if (!p.append && !f.empty) await pressKey(tab.id, 'Delete', keyFallback(tab.id));
    } else {
      await page(tab.id, 'setValue', { value, append: !!p.append });
    }
    const v = await page(tab.id, 'fieldValue');
    let text = `Typed into ${f.desc} [${f.ref}]` + (v.value !== null ? `; value now ${JSON.stringify(v.value)}` : '');
    if (p.submit) {
      await guardDialog(tab.id, () => pressKey(tab.id, 'Enter', keyFallback(tab.id)));
      text += '; pressed Enter';
    }
    return withSnapshot(tab.id, p, text + '.', ctx);
  },

  async press_key(p, ctx) {
    const tab = await use(p, ctx, 'full');
    await guardDialog(tab.id, () => pressKey(tab.id, p.key, keyFallback(tab.id)));
    return withSnapshot(tab.id, p, `Pressed ${p.key}.`, ctx, true);
  },

  async scroll(p, ctx) {
    const tab = await use(p, ctx, 'read');
    const r = await page(tab.id, 'scroll', p);
    return withSnapshot(tab.id, p, r.text, ctx, !hasTarget(p));
  },

  async hover(p, ctx) {
    const tab = await use(p, ctx, 'read');
    if (!hasTarget(p)) throw new Error('hover needs ref, selector or text_match.');
    let desc;
    if (await tryCdp(tab.id)) {
      const pt = await page(tab.id, 'point', p);
      desc = `${pt.desc} [${pt.ref}]`;
      await point(tab, ctx, { cursor: { x: pt.x, y: pt.y } });
      await cdp(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
    } else {
      const r = await page(tab.id, 'hoverFallback', p);
      desc = `${r.desc} [${r.ref}]`;
    }
    await sleep(200);
    return withSnapshot(tab.id, p, `Hovering ${desc}.`, ctx);
  },

  async select_option(p, ctx) {
    const tab = await use(p, ctx, 'full');
    const r = await page(tab.id, 'selectOption', p);
    await point(tab, ctx, { cursor: centre(r.box), box: r.box });
    return withSnapshot(tab.id, p, `Selected ${JSON.stringify(r.chosen)} in ${r.desc} [${r.ref}].`, ctx);
  },

  async wait_for(p, ctx) {
    if (!p.selector && !p.text && !p.url) throw new Error('wait_for needs selector, text or url.');
    const tab = await wake(await getTab(p, ctx.session));
    await allow(tab, ctx, 'read');
    const limit = Math.min(Number(p.timeout_ms) || 10_000, 60_000);
    const start = Date.now();
    let lastErr = '';
    while (Date.now() - start <= limit) {
      const t = await chrome.tabs.get(tab.id).catch(() => null);
      if (!t) throw new Error('The tab was closed.');
      const settings = await loadSettings();
      let met = !p.url || urlOf(t).includes(p.url);
      if (met && (p.selector || p.text)) {
        try {
          checkScriptable(t);
          // The tab may have moved on to a website that is not allowed.
          if (!readable(settings, urlOf(t))) throw new Error(`the tab is on ${siteOf(urlOf(t))}, which is not allowed yet`);
          met = (await page(tab.id, 'check', p)).met;
        } catch (e) {
          lastErr = e.message;
          if (/Invalid CSS selector|does not let extensions/.test(lastErr)) throw e;
          met = false; // still loading
        }
      }
      if (met) return out(`Condition met after ${Date.now() - start} ms. Tab ${t.id}: ${describe(t, settings)}`);
      await sleep(200);
    }
    const what = [p.selector && `selector ${JSON.stringify(p.selector)}`, p.text && `text ${JSON.stringify(p.text)}`, p.url && `url containing ${JSON.stringify(p.url)}`]
      .filter(Boolean)
      .join(' and ');
    throw new Error(`Timed out after ${limit} ms waiting for ${what} to be ${p.state === 'hidden' ? 'hidden' : 'visible'}.${lastErr ? ' Last error: ' + lastErr : ''}`);
  },

  async screenshot(p, ctx) {
    let tab = await getTab(p, ctx.session);
    checkScriptable(tab);
    await allow(tab, ctx, 'read');
    tab = await wake(tab);
    // Our own indicator does not belong in the picture.
    await veil(tab.id, true);
    try {
      const m = await page(tab.id, 'metrics');
      const scale = m.dpr > 1 ? 1 / m.dpr : 1; // picture in CSS pixels: smaller, and coordinates match
      let clip;
      let what = 'viewport';
      let note = '';
      if (hasTarget(p)) {
        const r = await page(tab.id, 'rect', p);
        clip = { x: r.x, y: r.y, width: Math.max(1, r.width), height: Math.max(1, Math.min(r.height, 8000)), scale };
        what = r.desc;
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
          cdp(tab.id, 'Page.captureScreenshot', { format: 'png', clip, captureBeyondViewport: !!p.full_page || hasTarget(p) }),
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
        throw new Error('Chrome did not draw this background tab in time. Use snapshot to read the page; if the user wants to look at it, show_tab brings it to the front.');
      }
      return {
        image: shot.data,
        mimeType: 'image/png',
        text: `Screenshot of ${what}: ${Math.round(clip.width)}×${Math.round(clip.height)} CSS px${note}, tab ${tab.id}.`,
        untrusted: true,
      };
    } finally {
      veil(tab.id, false);
    }
  },

  async evaluate(p, ctx) {
    const tab = await use(p, ctx, 'full');
    const g = await guardDialog(tab.id, () =>
      cdp(tab.id, 'Runtime.evaluate', {
        expression: `(async () => {\n${p.script}\n})()`,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
        replMode: false,
      }),
    );
    if (g.dialog) return plain(`The script opened a dialog. ${dialogNote(g.dialog)}`);
    const r = g.result;
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(d.exception?.description || d.text || 'Exception in evaluate');
    }
    const v = r.result;
    let text = v.type === 'undefined' ? 'undefined' : 'value' in v ? JSON.stringify(v.value, null, 2) : v.unserializableValue || v.description;
    if (text && text.length > 50_000) text = text.slice(0, 50_000) + `\n… (${text.length - 50_000} more characters)`;
    return out(text ?? 'undefined');
  },

  async console_logs(p, ctx) {
    const tab = await use(p, ctx, 'read');
    const level = p.level || 'all';
    const list = (await consoleLogs(tab.id)).filter((e) => level === 'all' || e.level === level || (level === 'warn' && e.level === 'error'));
    const last = list.slice(-Math.max(1, Number(p.last) || 50));
    if (!last.length) return out(`No console messages${level !== 'all' ? ` at level ${level}` : ''} in tab ${tab.id}.`);
    return out(last.map((e) => `[${e.level}] ${e.text}${e.at ? `  (${e.at})` : ''}`).join('\n'));
  },

  async drag(p, ctx) {
    const tab = await use(p, ctx, 'full');
    if (!hasTarget(p)) throw new Error('drag needs the source as ref, selector or text_match.');
    const to = { ref: p.to_ref, selector: p.to_selector, text_match: p.to_text_match };
    if (!hasTarget(to)) throw new Error('drag needs the target as to_ref, to_selector or to_text_match.');
    if (!(await tryCdp(tab.id))) throw new Error('drag needs the debugger (another debugger is attached to this tab?).');
    // Bring the target into view first, then the source: only as far as needed, so both are visible.
    await page(tab.id, 'point', { ...to, keep: true });
    const a = await page(tab.id, 'point', { ...p, keep: true });
    const b = await page(tab.id, 'point', { ...to, keep: true });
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
    return withSnapshot(tab.id, p, `Dragged ${a.desc} [${a.ref}] onto ${b.desc} [${b.ref}]${html5?.data ? ' (HTML5 drag and drop)' : ''}.`, ctx);
  },

  async fill_form(p, ctx) {
    const tab = await use(p, ctx, 'full');
    const fields = Array.isArray(p.fields) ? p.fields : [];
    if (!fields.length) throw new Error('fill_form needs fields.');
    const cdpOk = await tryCdp(tab.id);
    const done = [];
    for (const [i, f] of fields.entries()) {
      try {
        if (!hasTarget(f)) throw new Error('needs ref, selector or text_match');
        if (f.option !== undefined && f.option !== null) {
          const r = await page(tab.id, 'selectOption', f);
          await point(tab, ctx, { cursor: centre(r.box), box: r.box });
          done.push(`${r.desc} [${r.ref}] = ${JSON.stringify(r.chosen)}`);
          continue;
        }
        const value = String(f.value ?? '');
        const t = await page(tab.id, 'focusField', f);
        await point(tab, ctx, { cursor: centre(t.box), box: t.box });
        if (cdpOk) {
          if (value) await cdp(tab.id, 'Input.insertText', { text: value });
          else if (!t.empty) await pressKey(tab.id, 'Delete', keyFallback(tab.id));
        } else {
          await page(tab.id, 'setValue', { value });
        }
        done.push(`${t.desc} [${t.ref}]`);
      } catch (e) {
        const head = done.length ? `Filled ${done.length} of ${fields.length}: ${done.join('; ')}.\n` : '';
        throw new Error(`${head}Field ${i + 1} failed: ${e.message}`);
      }
    }
    return withSnapshot(tab.id, p, `Filled ${done.length} field(s): ${done.join('; ')}. Not submitted.`, ctx);
  },

  async upload_file(p, ctx) {
    const tab = await use(p, ctx, 'full');
    const files = Array.isArray(p.files) ? p.files : [];
    if (!files.length) throw new Error('upload_file got no files.');
    const names = files.map((f) => f.name).join(', ');
    const method = p.method || 'auto';
    if (method === 'drop') {
      if (!hasTarget(p)) throw new Error('method drop needs the drop zone as ref, selector or text_match.');
      const r = await page(tab.id, 'dropFiles', { ...p, files });
      return withSnapshot(tab.id, p, `Dropped ${names} onto ${r.desc} [${r.ref}]${r.taken ? '' : ' (the page did not handle the drop: check with snapshot)'}.`, ctx);
    }
    if (method === 'paste') {
      const r = await page(tab.id, 'pasteFiles', { ...p, files });
      return withSnapshot(tab.id, p, `Pasted ${names} into ${r.desc} [${r.ref}]${r.taken ? '' : ' (the page did not handle the paste: check with snapshot)'}.`, ctx);
    }
    if (!(await tryCdp(tab.id))) throw new Error('upload_file needs the debugger; try method drop or paste.');
    const paths = files.map((f) => f.path);
    const t = await page(tab.id, 'fileTarget', p);
    if (t.kind === 'input') {
      try {
        if (paths.length > 1 && !t.multiple) throw new Error(`${t.desc} takes one file, got ${paths.length}.`);
        const doc = await cdp(tab.id, 'DOM.getDocument', { depth: 0 });
        const sel = `[data-t3bu-upload="${t.token}"]`;
        let { nodeId } = await cdp(tab.id, 'DOM.querySelector', { nodeId: doc.root.nodeId, selector: sel });
        if (!nodeId) {
          // Inside a shadow root: through the search, which looks in there too.
          const found = await cdp(tab.id, 'DOM.performSearch', { query: sel, includeUserAgentShadowDOM: true });
          const hits = found.resultCount ? await cdp(tab.id, 'DOM.getSearchResults', { searchId: found.searchId, fromIndex: 0, toIndex: 1 }) : { nodeIds: [] };
          await cdp(tab.id, 'DOM.discardSearchResults', { searchId: found.searchId }).catch(() => {});
          nodeId = hits.nodeIds[0];
        }
        if (!nodeId) throw new Error('Could not reach the file field.');
        await cdp(tab.id, 'DOM.setFileInputFiles', { files: paths, nodeId });
      } finally {
        await page(tab.id, 'unmarkFile', { token: t.token }).catch(() => {});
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
    if (!(await tryCdp(tab.id))) throw new Error('handle_dialog needs the debugger.');
    const accept = p.accept !== false;
    try {
      await cdp(tab.id, 'Page.handleJavaScriptDialog', { accept, ...(p.text !== undefined ? { promptText: String(p.text) } : {}) });
    } catch (e) {
      if (!d) throw new Error('No dialog is open in this tab.');
      throw e;
    }
    dialogs.delete(tab.id);
    const what = d ? `${d.type} ${JSON.stringify(d.message || '')}` : 'the dialog';
    return plain(`${accept ? 'Accepted' : 'Dismissed'} ${what}${p.text !== undefined ? ` with ${JSON.stringify(String(p.text))}` : ''}.`);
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
    const size = (n) => (n > 0 ? (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`) : '');
    return plain(
      list
        .map((d) => {
          const state = d.state === 'in_progress' ? `downloading ${size(d.bytesReceived)} of ${size(d.totalBytes) || '?'}` : d.state === 'interrupted' ? `failed (${d.error || 'interrupted'})` : 'done';
          return `${d.filename || '(no file yet)'}  [${state}${d.state === 'complete' ? ', ' + size(d.fileSize || d.totalBytes) : ''}] from ${cleanUrl(d.finalUrl || d.url)}  ${new Date(d.startTime).toLocaleTimeString()}`;
        })
        .join('\n') + tail,
    );
  },

  async network_requests(p, ctx) {
    const tab = await use(p, ctx, 'read');
    let list = await networkRequests(tab.id);
    if (p.filter) list = list.filter((r) => r.url.toLowerCase().includes(String(p.filter).toLowerCase()));
    if (p.failed) list = list.filter((r) => r.failed || r.status >= 400);
    list = list.slice(-Math.max(1, Number(p.last) || 50));
    if (!list.length) {
      return plain(`No requests${p.filter || p.failed ? ' matching' : ''} recorded in tab ${tab.id}. Requests are recorded from the first action on the tab; reload (navigate to: reload) to see the page load.`);
    }
    const kb = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(0, Math.round(n / 1024))} KB`);
    return out(
      list
        .map((r) => {
          const status = r.failed ? `FAILED ${r.failed}` : r.status ?? 'pending';
          const ms = r.end && r.start ? ` ${Math.round((r.end - r.start) * 1000)} ms` : '';
          const size = r.size ? ` ${kb(r.size)}` : '';
          return `${r.method || 'GET'} ${status} ${cleanUrl(r.url)}  (${r.type || '?'}${size}${ms}${r.cached ? ', cache' : ''})`;
        })
        .join('\n'),
    );
  },

  async close_tab(p, ctx) {
    const tab = await getTab(p, ctx.session);
    // Its own tabs the agent may always close; the user's only with full access to the website.
    await allow(tab, ctx, 'full', null);
    const text = `Closed tab ${tab.id}: ${describe(tab, await loadSettings())}`;
    await chrome.tabs.remove(tab.id);
    if (ctx.session.selected === tab.id) setSelected(ctx.session, null);
    ctx.tabId = null;
    return out(text);
  },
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
  const settings = await loadSettings();
  if (settings.paused) throw new Error(PAUSED_ALL);
  if (session.paused) throw new Error(PAUSED);
  const fn = commands[method];
  if (!fn) throw new Error(`Unknown command ${method} (extension ${VERSION}; update the extension?)`);
  const ctx = { session, timeoutMs, tabId: null, site: null, action: actionText(method) };
  step(session, 1);
  try {
    return await fn(p, ctx);
  } finally {
    step(session, -1);
    noteAction(session, method, ctx.site);
    if (ctx.tabId !== null) idle(ctx.tabId);
  }
}
