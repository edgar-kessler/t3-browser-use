// Talking to the page (page.js): runs its helpers in the right frame, finds elements in frames
// too, waits for what is not there yet, and for the page to come to rest after an action.

import { requireAccess, readable } from './access.js';
import { busySince, cdp, sleep, tryCdp } from './cdp.js';
import { loadSettings, siteOf } from './settings.js';

/** An element that is not there (yet) is looked for this long before the agent hears about it. */
const PATIENCE_MS = 2500;

// ---------------------------------------------------------------- what agents write as a target

const TAGS = 'a|article|aside|body|button|canvas|dd|details|dialog|div|dl|dt|fieldset|figure|footer|form|h[1-6]|header|html|iframe|img|input|label|legend|li|main|nav|ol|option|p|pre|section|select|span|summary|svg|table|tbody|td|textarea|tfoot|th|thead|tr|ul|video';
const CSS = new RegExp(`^(?:[#.\\[*:][\\w\\-\\[:*"=]|(?:${TAGS})(?:[#.\\[:]\\S|\\s*[>+~]\\s*\\S))`, 'i');

/**
 * `target` → ref, selector, text or a place: "b12", "#save", "css=main", "Save", "text=b12",
 * "@120,340" (CSS pixels in the window, as in a screenshot).
 */
export function aim(target) {
  const t = String(target ?? '').trim();
  if (!t) return {};
  if (t.startsWith('text=')) return { text_match: t.slice(5) };
  if (t.startsWith('css=')) return { selector: t.slice(4) };
  const at = /^@(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)$/.exec(t);
  if (at) return { at: { x: Number(at[1]), y: Number(at[2]) } };
  if (/^[a-z]{1,3}\d+$/.test(t)) return { ref: t };
  return CSS.test(t) ? { selector: t } : { text_match: t };
}

export const hasTarget = (p) => !!(p.ref || p.selector || p.text_match || p.at);

// ---------------------------------------------------------------- running helpers

// Every document gets its own letters (a, b, … z, aa, …), so that a ref of an earlier page is
// recognised. Kept over restarts of the service worker.
let docs = null;
const counted = chrome.storage.session.get('docs').then((s) => (docs ??= s.docs || 0));

function nextDoc() {
  let n = docs++;
  chrome.storage.session.set({ docs }).catch(() => {});
  let s = '';
  for (n = (n % 18_278) + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(97 + ((n - 1) % 26)) + s;
  return s;
}

class PageError extends Error {
  constructor(out) {
    super(out.error);
    this.missing = out.missing;
  }
}

/** Run a helper of page.js in one frame of the tab (0: the page itself). */
export async function page(tabId, fn, args = {}, frameId = 0) {
  await counted;
  const target = { tabId, frameIds: [frameId] };
  const ask = async () => {
    const [res] = await chrome.scripting.executeScript({
      target,
      func: (name, a) => (globalThis.__t3bu?.doc ? globalThis.__t3bu[name](a) : 'absent'),
      args: [fn, args],
    });
    return res?.result;
  };
  const call = async () => {
    const first = await ask();
    if (first !== 'absent') return first;
    await chrome.scripting.executeScript({ target, files: ['page.js'] });
    await chrome.scripting.executeScript({ target, func: (d) => void (globalThis.__t3bu.doc ||= d), args: [nextDoc()] });
    return ask();
  };
  // Chrome may put a tab in a collapsed group back to sleep at any moment, and a sleeping page
  // runs nothing. While the answer is outstanding, keep saying that the page is in use
  // (the call itself is not repeated: it would act twice).
  let wakes = 0;
  const nudge = setInterval(async () => {
    if (++wakes > 25) clearInterval(nudge);
    else if (await tryCdp(tabId)) cdp(tabId, 'Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
  }, 700);
  let timer;
  try {
    // A page that is stuck all the same (an endless script) must not hold the agent forever, and
    // one of its frames even less.
    const out = await Promise.race([call(), new Promise((r) => (timer = setTimeout(() => r('stuck'), frameId ? 6000 : 20_000)))]);
    if (out === 'stuck' && frameId) throw new Error('A frame in the page does not answer. Try again.');
    if (out === 'stuck') throw new Error('The page did not answer within 20 s (busy, or put to sleep by Chrome). Try again; navigate to "reload" if it stays that way.');
    if (!out || out === 'absent') throw new Error('The page did not answer (still loading or navigating?). Try again.');
    if (!out.ok) throw new PageError(out);
    return out;
  } finally {
    clearTimeout(timer);
    clearInterval(nudge);
  }
}

// ---------------------------------------------------------------- frames

/** Run something in one frame; null when it does not answer soon (Chrome lets frames sleep). */
const inFrame = (tabId, frameId, what) =>
  Promise.race([
    chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, injectImmediately: true, ...what }).then(([r]) => r?.result ?? true, () => null),
    sleep(2000).then(() => null),
  ]);

/**
 * The visible frames inside the page, largest first: {frameId, site, own}. `own`: the frame has
 * no website of its own (about:blank, srcdoc) or the page's, so the page's permission covers it.
 */
export async function childFrames(tabId, pageSite) {
  const all = (await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null)) || [];
  const about = () => ({ w: innerWidth, h: innerHeight, url: location.href, doc: globalThis.__t3bu?.doc || '' });
  const found = await Promise.all(
    all.filter((f) => f.frameId !== 0).slice(0, 40).map(async ({ frameId }) => ({ frameId, result: await inFrame(tabId, frameId, { func: about }) })),
  );
  const frames = found
    .filter((f) => f.result && f.result.w >= 40 && f.result.h >= 24)
    .sort((a, b) => b.result.w * b.result.h - a.result.w * a.result.h)
    .map((f) => {
      const site = siteOf(f.result.url);
      return { frameId: f.frameId, url: f.result.url, doc: f.result.doc, site, own: site === null || site === pageSite };
    });
  frames.silent = found.some((f) => !f.result); // one did not answer: it may have what we look for
  return frames;
}

/** Where a frame's top left corner is in the window. */
async function placeOf(tabId, frameId) {
  // The frames in between have to pass the question on.
  const parents = new Map(((await chrome.webNavigation.getAllFrames({ tabId })) || []).map((f) => [f.frameId, f.parentFrameId]));
  const chain = [];
  for (let id = frameId; id >= 0 && id !== undefined && chain.length < 20; id = parents.get(id)) chain.push(id);
  await Promise.all(chain.map((id) => inFrame(tabId, id, { files: ['page.js'] })));
  for (let again = true; ; again = false) {
    const token = crypto.randomUUID();
    await page(tabId, 'askPlace', { token }, frameId);
    try {
      return await page(tabId, 'placeOf', { token });
    } catch (e) {
      if (!again) throw e; // the question can get lost while the page sleeps or loads
    }
  }
}

/**
 * Run a helper on the element the agent means: in the page, else in its frames, else again a
 * moment later (nothing happened yet when an element is missing). A frame of another website
 * needs the user's permission for that website. Places come back as places in the window.
 */
export async function onTarget(tab, ctx, fn, a, need = 'full') {
  const tabId = tab.id;
  const end = Date.now() + Math.min(PATIENCE_MS, Math.max(0, ctx.timeoutMs - 2000));
  for (let tries = 1; ; tries++) {
    let problem;
    try {
      const out = await page(tabId, fn, a);
      return { ...out, frameId: 0 };
    } catch (e) {
      problem = e;
    }
    const stale = a.ref && /belongs to an earlier page/.test(problem.message);
    if (!problem.missing && !stale) throw problem;
    const frames = problem.missing === 'later' ? [] : await childFrames(tabId, ctx.site);
    const settings = frames.length ? await loadSettings() : null;
    for (const f of frames) {
      if (a.ref && !(f.doc && a.ref.startsWith(f.doc) && /^\d+$/.test(a.ref.slice(f.doc.length)))) continue;
      if (!f.own) {
        if (!a.ref && !readable(settings, f.url)) continue;
        await requireAccess(ctx.session, f.url, need, ctx.timeoutMs);
      }
      try {
        const out = await page(tabId, fn, a, f.frameId);
        if (out.x !== undefined || out.box) {
          await sleep(60); // the pages around it may still be scrolling it into view
          const at = await placeOf(tabId, f.frameId);
          const placed = (o) => ({ ...o, x: o.x * at.k + at.x, y: o.y * at.k + at.y, ...Object.fromEntries(['w', 'h', 'width', 'height'].filter((s) => s in o).map((s) => [s, o[s] * at.k])) });
          if (out.x !== undefined) Object.assign(out, placed(out));
          if (out.box) out.box = placed(out.box);
        }
        return { ...out, frameId: f.frameId };
      } catch (e) {
        if (!e.missing) throw e;
      }
    }
    // (A few tries in any case: on a busy computer one alone can take the whole time.)
    if ((stale && !frames.silent) || (Date.now() > end && tries > 4)) {
      const closed = [...new Set(frames.filter((f) => !f.own && !readable(settings, f.url)).map((f) => f.site))];
      if (closed.length && !stale) problem.message += ` (Not searched: frames of ${closed.slice(0, 4).join(', ')}, which the user has not allowed.)`;
      throw problem;
    }
    await sleep(100);
  }
}

/** The page as text, its frames included. `limit` caps the lines. */
export async function readPage(tab, ctx, p) {
  const may = (f, settings) => f.own || readable(settings, f.url);
  let s;
  try {
    s = await page(tab.id, 'snapshot', p);
  } catch (e) {
    // The area may be in a frame (a ref of a frame looks like one of an earlier page here).
    if (!p.area || /Invalid CSS/.test(e.message)) throw e;
    const settings = await loadSettings();
    for (const f of await childFrames(tab.id, ctx.site)) {
      const c = may(f, settings) && (await page(tab.id, 'snapshot', p, f.frameId).catch(() => null));
      if (c) return { text: `-- frame ${f.site || 'without address'} --\n${c.body}`, url: f.url };
    }
    throw e;
  }
  const parts = [s.head, s.body].filter(Boolean);
  if (s.frames && !p.area) {
    const settings = await loadSettings();
    const closed = new Set();
    let frames = await childFrames(tab.id, ctx.site);
    // Right after loading, a frame of another website may not know its size yet.
    for (let i = 0; i < 4 && frames.length < s.frames; i++) {
      await sleep(120);
      frames = await childFrames(tab.id, ctx.site);
    }
    const open = frames.filter((f) => may(f, settings) || void closed.add(f.site));
    const limit = Math.min(p.limit || 60, open.length > 4 ? 20 : 60);
    const started = Date.now();
    const readFrame = (f) => page(tab.id, 'snapshot', { ...p, limit }, f.frameId);
    // A frame may load its page just now: then it answers the second time.
    const again = (f) => (Date.now() - started < 3000 ? sleep(200).then(() => readFrame(f)) : null);
    const read = await Promise.all(open.slice(0, 20).map((f) => readFrame(f).catch(() => again(f)).catch(() => null)));
    for (const [i, c] of read.entries()) {
      const f = open[i];
      if (!c) parts.push(`(frame ${f.site || 'without address'} did not answer)`);
      else if (c.count) parts.push(`-- frame ${f.site || 'without address'} --\n${c.body}`);
    }
    if (open.length > 20) parts.push(`(${open.length - 20} smaller frames not read; snapshot with area finds what is in them)`);
    if (closed.size) parts.push(`(frames not read, the user has not allowed them: ${[...closed].slice(0, 5).join(', ')})`);
  }
  return { text: parts.join('\n'), url: s.url };
}

// ---------------------------------------------------------------- loading and coming to rest

/** Wait until the tab shows its page: loaded, or usable for a while (late images do not count). */
export async function waitLoad(tabId, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs;
  await sleep(60);
  let usable = 0;
  for (;;) {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t) throw new Error('The tab was closed.');
    if (t.status === 'complete' || Date.now() > end) return t;
    if (!t.pendingUrl) {
      const [r] = await Promise.race([
        chrome.scripting.executeScript({ target: { tabId }, injectImmediately: true, func: () => document.readyState }).catch(() => []),
        sleep(1000).then(() => []),
      ]);
      if (r?.result === 'interactive') {
        usable ||= Date.now();
        if (Date.now() - usable > 1500) return t;
      } else usable = 0;
    }
    await sleep(60);
  }
}

/** After an action: if it led to another page, wait for that. */
export async function arrive(tabId) {
  await sleep(40);
  const t = await chrome.tabs.get(tabId).catch(() => null);
  if (t?.status === 'loading') await waitLoad(tabId, 15_000);
}

/** After an action, before reading: the page has loaded, answered and stopped changing. */
export async function settle(tabId, since) {
  await arrive(tabId);
  await page(tabId, 'quiet').catch(() => {});
  const end = Date.now() + 1500;
  if (!busySince(tabId, since)) return;
  while (busySince(tabId, since) && Date.now() < end) await sleep(40);
  await page(tabId, 'quiet').catch(() => {});
}
