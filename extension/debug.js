// What the `debug` tool looks at: console, network, loading speed, where the time goes, the CSS
// of an element, stored data, and pretending (another screen, a slow network, a failing API).
// Every function returns text for the agent, as short as it can be.

import { cdp, cleanUrl, consoleLogs, NETWORK_SPEEDS, networkRequests, setUp, sleep } from './cdp.js';

const kb = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${Math.round(n || 0)} B`);
const cut = (s, max) => (s.length > max ? `${s.slice(0, max)}… (${s.length - max} more characters)` : s);
const count = (p, fallback) => Math.max(1, Number(p.last) || fallback);

const earlier = (list, last) => (list.length > last ? `(${list.length - last} earlier; last shows more)\n` : '');

export async function consoleText(tabId, p) {
  const level = p.level || 'all';
  const last = count(p, 30);
  const search = String(p.filter || '').toLowerCase();
  const list = (await consoleLogs(tabId)).filter(
    (e) => (level === 'all' || e.level === level || (level === 'warn' && e.level === 'error')) && (!search || e.text.toLowerCase().includes(search)),
  );
  // The same message many times in a row is one line.
  const lines = [];
  for (const e of list) {
    const text = `[${e.level}] ${cut(e.text, 600)}${e.at ? `  (${e.at})` : ''}`;
    const last = lines[lines.length - 1];
    if (last?.text === text) last.n++;
    else lines.push({ text, n: 1 });
  }
  if (!lines.length) return `No console messages${level !== 'all' ? ` at level ${level}` : ''} in tab ${tabId}.`;
  return earlier(lines, last) + lines.slice(-last).map((l) => l.text + (l.n > 1 ? ` ×${l.n}` : '')).join('\n');
}

export async function networkText(tabId, p) {
  let list = await networkRequests(tabId);
  if (p.filter) list = list.filter((r) => cleanUrl(r.url).toLowerCase().includes(String(p.filter).toLowerCase()));
  if (p.failed) list = list.filter((r) => r.failed || r.status >= 400);
  const last = count(p, 30);
  const before = earlier(list, last);
  list = list.slice(-last);
  if (!list.length) {
    return `No requests${p.filter || p.failed ? ' matching' : ''} recorded in tab ${tabId}. Requests are recorded from the first action on the tab; navigate to "reload" to see the page load.`;
  }
  return before + list
    .map((r) => {
      const ms = r.end && r.start ? ` ${Math.round((r.end - r.start) * 1000)} ms` : '';
      return `${r.n} ${r.method || 'GET'} ${r.failed ? `FAILED ${r.failed}` : r.status ?? 'pending'} ${cleanUrl(r.url)}  (${r.type || '?'}${r.size ? ` ${kb(r.size)}` : ''}${ms}${r.cached ? ', cache' : ''})${r.hops ? `  redirected: ${r.hops.join(' → ')}` : ''}`;
    })
    .join('\n');
}

// Signed-in sessions stay in the browser: their keys are not shown.
const SECRET = /^(cookie|set-cookie|authorization|proxy-authorization|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token)$/i;
const SECRET_KEY = /token|secret|session|passw|auth|api.?key|signature|^(key|sig|code|state|sid|pwd|jwt)$/i;
/** An address with its query, but without what looks like a key to something. */
function readableUrl(u) {
  if (!URL.canParse(u) || !/^https?:/.test(u)) return cleanUrl(u);
  const url = new URL(u);
  const q = [...url.searchParams].map(([k, v]) => `${k}=${SECRET_KEY.test(k) || v.length > 60 ? '…' : v}`).join('&');
  return `${url.origin}${url.pathname}${q ? `?${q}` : ''}`;
}
/** A request body (form, JSON or multipart) without the values of password fields. */
export function withoutPasswords(body) {
  return body
    .replace(/((?:^|&)[^=&]*(?:passw|pwd|kennwort|passcode)[^=&]*=)[^&]*/gi, '$1…')
    .replace(/("[^"]*(?:passw|pwd|kennwort|passcode)[^"]*"\s*:\s*)"(?:[^"\\]|\\.)*"/gi, '$1"…"')
    .replace(/(name="[^"]*(?:passw|pwd|kennwort|passcode)[^"]*"\r?\n\r?\n)[^\r\n]*/gi, '$1…');
}
const DULL = /^(sec-|keep-alive|transfer-encoding|accept|user-agent|upgrade-insecure|priority|referer|connection|date|server|vary|via|alt-svc|nel|report-to|x-powered-by|strict-transport|:)/i;
function headerLines(h) {
  return Object.entries(h || {})
    .filter(([k]) => !DULL.test(k))
    .map(([k, v]) => `  ${k}: ${SECRET.test(k) ? '(hidden)' : cut(String(v), 200)}`)
    .join('\n');
}

export async function requestText(tabId, p) {
  const r = (await networkRequests(tabId)).find((x) => x.n === Number(p.id));
  if (!r) throw new Error(`No request ${p.id ?? ''} in tab ${tabId}. debug what="network" lists them with their numbers.`);
  const max = Math.max(200, Number(p.max_chars) || 4000);
  const parts = [`${r.method} ${readableUrl(r.url)}`, `${r.failed ? `FAILED ${r.failed}` : `status ${r.status ?? 'pending'}`} ${r.mime || ''}${r.by ? `, started by ${cleanUrl(r.by)}` : ''}`];
  const sent = headerLines(r.sent);
  const got = headerLines(r.got);
  if (r.hops) parts.push(`redirected: ${r.hops.join(' → ')}`);
  if (sent) parts.push('request headers:', sent);
  if (r.body) parts.push('request body:', cut(withoutPasswords(r.body), max));
  if (got) parts.push('response headers:', got);
  const body = await cdp(tabId, 'Network.getResponseBody', { requestId: r.id }).catch(() => null);
  if (!body) parts.push('(response body no longer available)');
  else if (body.base64Encoded) parts.push(`(binary response, ${kb(body.body.length * 0.75)})`);
  else if (body.body) parts.push('response body:', cut(body.body, max));
  return parts.join('\n');
}

async function inPage(tabId, expression) {
  const r = await cdp(tabId, 'Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
}

const VITALS = `new Promise((done) => {
  const r = { lcp: 0, el: '', cls: 0, long: 0, block: 0, inp: 0 };
  const name = (e) => e ? e.tagName.toLowerCase() + (e.id ? '#' + e.id : e.classList[0] ? '.' + e.classList[0] : '') : '';
  const watch = (type, fn, more) => { try { new PerformanceObserver((l) => l.getEntries().forEach(fn)).observe({ type, buffered: true, ...more }); } catch {} };
  watch('largest-contentful-paint', (e) => { r.lcp = e.startTime; r.el = name(e.element); });
  watch('layout-shift', (e) => { if (!e.hadRecentInput) r.cls += e.value; });
  watch('longtask', (e) => { r.long++; r.block += Math.max(0, e.duration - 50); });
  watch('event', (e) => { if (e.interactionId) r.inp = Math.max(r.inp, e.duration); }, { durationThreshold: 16 });
  setTimeout(() => {
    const n = performance.getEntriesByType('navigation')[0] || {};
    const res = performance.getEntriesByType('resource');
    done({ ...r, fcp: performance.getEntriesByName('first-contentful-paint')[0]?.startTime || 0, ttfb: n.responseStart, dcl: n.domContentLoadedEventEnd, load: n.loadEventEnd,
      nodes: document.getElementsByTagName('*').length, heap: performance.memory?.usedJSHeapSize || 0, count: res.length + 1,
      bytes: res.reduce((s, e) => s + (e.transferSize || 0), n.transferSize || 0),
      slow: res.sort((a, b) => b.duration - a.duration).slice(0, 5).map((e) => [e.name, e.duration, e.transferSize, e.renderBlockingStatus === 'blocking']) });
  }, 250);
})`;

export async function vitalsText(tabId) {
  const v = await inPage(tabId, VITALS);
  const ms = (n) => (n ? `${Math.round(n)} ms` : '–');
  return [
    `LCP ${ms(v.lcp)}${v.el ? ` (${v.el})` : ''} · FCP ${ms(v.fcp)} · TTFB ${ms(v.ttfb)} · DOM ready ${ms(v.dcl)} · load ${ms(v.load)}`,
    `CLS ${v.cls.toFixed(3)} (sum) · slowest interaction ${ms(v.inp)} · long tasks ${v.long} (blocking ${ms(v.block)})`,
    `${v.count} requests, ${kb(v.bytes)} · ${v.nodes} DOM nodes · JS heap ${kb(v.heap)}`,
    ...(v.slow.length ? ['slowest requests:', ...v.slow.map(([u, d, b, blocking]) => `  ${Math.round(d)} ms ${b ? `${kb(b)} ` : ''}${cleanUrl(u)}${blocking ? ' (blocks rendering)' : ''}`)] : []),
  ].join('\n');
}

const FLUSH = Array.from({ length: 14 }).reduce((inner, _, i) => `(function t3bu${i}(){${inner}})();`, 'const end=performance.now()+120;for(let i=1;i%1e4||performance.now()<end;i++);');

/**
 * CPU profile while `during` runs: the functions that took the time themselves. Extensions have no
 * Profiler domain, so this reads the samples from a trace.
 */
export async function profileText(tabId, during) {
  const mark = `t3bu-${crypto.randomUUID()}`;
  const events = [];
  let complete;
  const ended = new Promise((r) => (complete = r));
  const note = (src, method, e) => {
    if (src.tabId !== tabId) return;
    if (method === 'Tracing.dataCollected') events.push(...e.value);
    if (method === 'Tracing.tracingComplete') complete();
  };
  chrome.debugger.onEvent.addListener(note);
  let start;
  try {
    await cdp(tabId, 'Tracing.start', { transferMode: 'ReportEvents', traceConfig: { recordMode: 'recordContinuously', includedCategories: ['disabled-by-default-v8.cpu_profiler', 'blink.user_timing'], excludedCategories: ['*'] } });
    start = Date.now();
    await sleep(150); // until every process records
    try {
      await during();
    } finally {
      await sleep(100);
      // The trace has every page of the browser: this mark says which process is ours.
      // Chrome hands samples on once there are 100, or 10 new functions, and drops the rest at the
      // end: on a busy computer that was everything. So a stack of new functions goes last.
      await inPage(tabId, `performance.mark('${mark}');${FLUSH}`).catch(() => {});
      await cdp(tabId, 'Tracing.end');
    }
    await Promise.race([ended, sleep(10_000)]);
  } finally {
    chrome.debugger.onEvent.removeListener(note);
  }
  const total = Date.now() - start;
  const pid = events.find((e) => e.name === mark)?.pid;
  const self = new Map();
  const nodes = new Map();
  const running = new Map(); // profile → the function of its last sample
  let busy = 0;
  const chunks = events.filter((x) => x.name === 'ProfileChunk' && x.pid === pid).sort((a, b) => a.ts - b.ts);
  for (const e of chunks) for (const n of e.args.data.cpuProfile?.nodes || []) nodes.set(`${e.id}/${n.id}`, n.callFrame);
  for (const e of chunks) {
    const { cpuProfile = {}, timeDeltas = [] } = e.args.data;
    (cpuProfile.samples || []).forEach((id, i) => {
      // A delta is the time since the sample before: it belongs to that one.
      const f = running.get(e.id);
      running.set(e.id, nodes.get(`${e.id}/${id}`));
      const ms = (timeDeltas[i] || 0) / 1000;
      if (!f || ms < 0 || /^(\((idle|root)\)|t3bu\d+)$/.test(f.functionName)) return;
      busy += ms;
      const key = f.url ? `${f.functionName || '(anonymous)'}  ${cleanUrl(f.url)}:${f.lineNumber + 1}` : f.functionName.replace('(program)', '(browser code)') || '(native)';
      self.set(key, (self.get(key) || 0) + ms);
    });
  }
  if (!self.size) return `No script ran in these ${total} ms.`;
  const top = [...self].sort((a, b) => b[1] - a[1]).slice(0, 12);
  return [`scripts took ${Math.round(busy)} of ${total} ms; by function (self):`, ...top.map(([k, ms]) => `  ${ms.toFixed(1)} ms ${Math.round((ms / busy) * 100)}%  ${k}`)].join('\n');
}

const PROPS = [
  'display', 'position', 'top', 'right', 'bottom', 'left', 'z-index', 'width', 'height', 'margin', 'padding', 'border', 'box-sizing', 'overflow', 'flex', 'flex-direction',
  'justify-content', 'align-items', 'gap', 'grid-template-columns', 'color', 'background-color', 'background-image', 'font-family', 'font-size', 'font-weight', 'line-height',
  'letter-spacing', 'text-align', 'white-space', 'opacity', 'visibility', 'transform', 'box-shadow', 'border-radius', 'cursor', 'pointer-events', 'transition', 'animation',
];
const PLAIN = /^(auto|normal|none|static|visible|0px|rgba\(0, 0, 0, 0\)|1|start|0 1 auto|row|all|0s|content-box|all 0s ease 0s|none 0s ease 0s 1 normal|0px none .*|)$/;

/** The node of an element page.js marked (also inside shadow roots). */
export async function markedNode(tabId, token) {
  const doc = await cdp(tabId, 'DOM.getDocument', { depth: 0 });
  const selector = `[data-t3bu-upload="${token}"]`;
  const { nodeId } = await cdp(tabId, 'DOM.querySelector', { nodeId: doc.root.nodeId, selector });
  if (nodeId) return nodeId;
  const found = await cdp(tabId, 'DOM.performSearch', { query: selector, includeUserAgentShadowDOM: true });
  const hits = found.resultCount ? await cdp(tabId, 'DOM.getSearchResults', { searchId: found.searchId, fromIndex: 0, toIndex: 1 }) : { nodeIds: [] };
  await cdp(tabId, 'DOM.discardSearchResults', { searchId: found.searchId }).catch(() => {});
  return hits.nodeIds[0] || null;
}

/** An element as DevTools shows it: box, computed style, the rules behind it, its listeners. */
export async function inspectText(tabId, m, props) {
  const sheets = new Map();
  const note = (src, method, e) => src.tabId === tabId && method === 'CSS.styleSheetAdded' && sheets.set(e.header.styleSheetId, e.header.sourceURL);
  chrome.debugger.onEvent.addListener(note);
  try {
    await cdp(tabId, 'DOM.enable');
    await cdp(tabId, 'CSS.enable');
    const nodeId = await markedNode(tabId, m.token);
    if (!nodeId) throw new Error('Could not reach the element (inside a frame of another website?).');
    const { computedStyle } = await cdp(tabId, 'CSS.getComputedStyleForNode', { nodeId });
    const values = new Map(computedStyle.map((c) => [c.name, c.value]));
    // Chrome lists the sides only; put them together again.
    const side = (n) => values.get(n) ?? '';
    const four = (pattern) => {
      const v = ['top', 'right', 'bottom', 'left'].map((s) => side(pattern.replace('*', s)));
      return v.every((x) => x === v[0]) ? v[0] : v.join(' ');
    };
    values.set('margin', four('margin-*')).set('padding', four('padding-*'));
    values.set('border', `${four('border-*-width')} ${side('border-top-style')} ${side('border-top-color')}`);
    const wanted = props?.length ? props.map(String) : PROPS;
    const computed = wanted.filter((n) => props?.length || n === 'display' || !PLAIN.test(values.get(n) ?? '')).map((n) => `${n}: ${cut(values.get(n) ?? '(unknown)', 120)}`);
    const matched = await cdp(tabId, 'CSS.getMatchedStylesForNode', { nodeId });
    const text = (style) => style.cssProperties.filter((c) => c.value && !c.implicit && !c.disabled && c.text !== undefined).map((c) => `${c.name}: ${c.value}`).join('; ');
    const ruleLines = (list) => list
      .filter((r) => r.rule.origin === 'regular')
      .reverse()
      .slice(0, 12)
      .map(({ rule }) => {
        const url = sheets.get(rule.styleSheetId);
        const where = `${url ? url.split(/[?#]/)[0].split('/').pop() : 'inline'}:${(rule.selectorList.selectors[0]?.range?.startLine ?? 0) + 1}`;
        const when = [...(rule.media || []).map((m) => `@media ${m.text}`), ...(rule.containerQueries || []).map((m) => `@container ${m.text}`), ...(rule.supports || []).map((m) => `@supports ${m.text}`)];
        return `  ${when.map((w) => `${w} `).join('')}${cut(rule.selectorList.text, 120)} { ${cut(text(rule.style), 400)} }  ${where}`;
      });
    const rules = ruleLines(matched.matchedCSSRules || []);
    // What else would apply with the mouse on it, pressed or focused.
    const forced = ['hover', 'active', 'focus', 'focus-visible'];
    await cdp(tabId, 'CSS.forcePseudoState', { nodeId, forcedPseudoClasses: forced });
    const all = await cdp(tabId, 'CSS.getMatchedStylesForNode', { nodeId }).finally(() => cdp(tabId, 'CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] }));
    const states = ruleLines(all.matchedCSSRules || []).filter((line) => !rules.includes(line));
    const frames = (matched.cssKeyframesRules || []).slice(0, 4).map((k) => `  @keyframes ${k.animationName.text} { ${cut(k.keyframes.map((f) => `${f.keyText.text} { ${text(f.style)} }`).join(' '), 900)} }`);
    const own = matched.inlineStyle ? text(matched.inlineStyle) : '';
    const { object } = await cdp(tabId, 'DOM.resolveNode', { nodeId });
    const { listeners } = await cdp(tabId, 'DOMDebugger.getEventListeners', { objectId: object.objectId });
    return [
      `${m.ref} ${m.tag.replace(/ data-t3bu-upload="[^"]*"/, '')}`,
      `box ${m.w}×${m.h} at ${m.x},${m.y}${m.hidden ? ' (not visible)' : ''}`,
      `computed: ${computed.join('; ')}`,
      ...(own ? [`style attribute: ${own}`] : []),
      ...(rules.length ? ['rules, strongest first:', ...rules] : []),
      ...(states.length ? ['on hover, press or focus:', ...states] : []),
      ...(frames.length ? ['animations:', ...frames] : []),
      ...(listeners.length ? [`listeners: ${[...new Set(listeners.map((l) => l.type))].join(', ')}`] : []),
    ].join('\n');
  } finally {
    chrome.debugger.onEvent.removeListener(note);
    await cdp(tabId, 'CSS.disable').catch(() => {});
    await cdp(tabId, 'DOM.disable').catch(() => {});
  }
}

/** What the website keeps in the browser: names and sizes; the values stay there. */
export async function storageText(tabId) {
  const { cookies } = await cdp(tabId, 'Network.getCookies');
  const s = await inPage(
    tabId,
    `(async () => {
      const list = (get) => { try { const a = get(); return Object.keys(a).map((k) => [k, a.getItem(k).length]); } catch { return []; } };
      return { local: list(() => localStorage), session: list(() => sessionStorage), db: (await indexedDB.databases?.().catch(() => []) || []).map((d) => d.name),
        caches: await globalThis.caches?.keys().catch(() => []) || [], workers: (await navigator.serviceWorker?.getRegistrations().catch(() => []) || []).map((w) => w.scope) };
    })()`,
  );
  const items = (list) => list.slice(0, 40).map(([k, n]) => `${cut(k, 60)} (${n})`).join(', ') + (list.length > 40 ? ` and ${list.length - 40} more` : '');
  const out = [];
  if (cookies.length) {
    out.push(`cookies (${cookies.length}): ` + cookies.slice(0, 40).map((c) => `${c.name} (${[c.httpOnly && 'httpOnly', c.secure && 'secure', c.sameSite, c.session ? 'session' : `until ${new Date(c.expires * 1000).toISOString().slice(0, 10)}`].filter(Boolean).join(', ')})`).join('; '));
  }
  if (s.local.length) out.push(`localStorage, with sizes: ${items(s.local)}`);
  if (s.session.length) out.push(`sessionStorage, with sizes: ${items(s.session)}`);
  if (s.db.length) out.push(`IndexedDB: ${s.db.join(', ')}`);
  if (s.caches.length) out.push(`Cache Storage: ${s.caches.join(', ')}`);
  if (s.workers.length) out.push(`service workers: ${s.workers.join(', ')}`);
  return out.join('\n') || 'This website stores nothing in the browser.';
}

export async function emulateText(tabId, p) {
  const keys = ['width', 'height', 'mobile', 'dark', 'reduced_motion', 'network', 'cpu'];
  const want = Object.fromEntries(keys.filter((k) => p[k] !== undefined && p[k] !== null).map((k) => [k, p[k]]));
  if (want.network && !NETWORK_SPEEDS.includes(want.network)) throw new Error(`Unknown network ${JSON.stringify(want.network)}: ${NETWORK_SPEEDS.join(', ')}.`);
  // One thing after the other adds up; without arguments all of it ends.
  const { emulate } = await setUp(tabId, (s) => (s.emulate = Object.keys(want).length ? { ...s.emulate, ...want } : {}));
  await sleep(100);
  const list = Object.entries(emulate).map(([k, v]) => `${k} ${v}`);
  return list.length ? `Emulating ${list.join(', ')} in tab ${tabId}. Call emulate without anything to end it.` : `Emulation ended in tab ${tabId}.`;
}

export async function mockText(tabId, p) {
  if (!p.url) {
    await setUp(tabId, (s) => (s.mocks = []));
    return `No mocks in tab ${tabId} any more: requests go to the network again.`;
  }
  const body = p.body === undefined ? '' : typeof p.body === 'string' ? p.body : JSON.stringify(p.body);
  const status = Number(p.status) || 200;
  if (status < 100 || status > 599) throw new Error('status must be between 100 and 599.');
  const m = { url: String(p.url), status, body, block: !!p.block, type: p.type || (/^\s*[[{]/.test(body) ? 'application/json' : 'text/plain') };
  const { mocks } = await setUp(tabId, (s) => (s.mocks = [m, ...s.mocks.filter((x) => x.url !== m.url)]));
  return `${m.block ? 'Blocking' : `Answering ${m.status} to`} ${m.url} in tab ${tabId} (${mocks.length} active). Call mock without url to end all.`;
}
