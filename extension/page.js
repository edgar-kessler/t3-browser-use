// T3 Browser Use: helpers inside the page (the extension's isolated world).
// Injected on demand by pages.js and kept per document: refs are stable for as long as the
// document lives ("<doc><number>", e.g. "b12"; pages.js gives every document its own letters).
// Every function returns {ok: true, ...} or {ok: false, error} and never throws. `missing: true`
// with an error: nothing was done, and trying again in a moment may find the element ('later': it is
// there, but not ready).
(() => {
  if (globalThis.__t3bu) return;

  const ids = new WeakMap(); // element → number
  const els = new Map(); // number → WeakRef(element)
  const prev = new Map(); // scope → lines of the last snapshot
  let next = 1;

  const INTERACTIVE = [
    'a[href]', 'button', 'input:not([type=hidden])', 'select', 'textarea', 'summary', 'details',
    '[role=button]', '[role=link]', '[role=checkbox]', '[role=radio]', '[role=switch]', '[role=tab]',
    '[role=menuitem]', '[role=menuitemcheckbox]', '[role=menuitemradio]', '[role=option]',
    '[role=combobox]', '[role=textbox]', '[role=searchbox]', '[role=slider]', '[role=spinbutton]',
    '[role=treeitem]', '[role=gridcell]', '[contenteditable=""]', '[contenteditable=true]',
    '[tabindex]:not([tabindex="-1"])', '[onclick]', '[draggable=true]',
  ].join(',');

  function refOf(el) {
    let n = ids.get(el);
    if (!n) {
      n = next++;
      ids.set(el, n);
      els.set(n, new WeakRef(el));
    }
    return `${api.doc}${n}`;
  }

  /** Is the element drawn? `opacity`: a fully transparent one does not count. */
  function rendered(el, opacity) {
    if (!el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 1 && r.height < 1) return false;
    if (el.checkVisibility) return el.checkVisibility({ checkOpacity: opacity, checkVisibilityCSS: true });
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && (!opacity || s.opacity !== '0');
  }

  const STAND_IN = /^(checkbox|radio|file)$/;

  // What stands on screen for an element (`null`: nothing). Pages like to hide a checkbox, a radio
  // button or a file field (transparent on top of their own drawing, one pixel big, or not drawn
  // at all) and show its label instead. Such a field is still what the user operates.
  function face(el) {
    if (el.tagName !== 'INPUT' || !STAND_IN.test(el.type)) return rendered(el, true) ? el : null;
    const r = el.getBoundingClientRect();
    if (rendered(el, false) && r.width >= 8 && r.height >= 8) return el; // there, if perhaps transparent
    for (const l of el.labels || []) if (rendered(l, true)) return l;
    return rendered(el, true) ? el : null;
  }

  const visible = (el) => !!face(el);

  const clean = (s, max = 80) => {
    const t = String(s ?? '').replace(/\s+/g, ' ').trim();
    return t.length > max ? t.slice(0, max - 1) + '…' : t;
  };
  const quote = (s) => JSON.stringify(s);

  // The shadow root of an element, also a closed one (extensions may look inside).
  function shadow(el) {
    if (el.shadowRoot) return el.shadowRoot;
    if (!el.tagName.includes('-')) return null;
    try {
      return chrome.dom.openOrClosedShadowRoot(el);
    } catch {
      return null;
    }
  }

  // All elements in document order, also inside shadow roots. Our own indicator (overlay.js) is
  // not part of the page.
  function all(root) {
    const out = [];
    const walk = (node) => {
      for (let c = node.firstElementChild; c; c = c.nextElementSibling) {
        if (c.hasAttribute('data-t3bu-overlay')) continue;
        out.push(c);
        const inner = shadow(c);
        if (inner) walk(inner);
        walk(c);
      }
    };
    if (root.nodeType === 1) out.push(root);
    if (root.nodeType === 1 && shadow(root)) walk(shadow(root));
    walk(root);
    return out;
  }

  function role(el) {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit.split(' ')[0];
    const tag = el.tagName.toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'select') return el.multiple ? 'listbox' : 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'details') return 'group';
    if (/^h[1-6]$/.test(tag)) return 'heading';
    if (tag === 'iframe' || tag === 'frame') return 'frame';
    if (tag === 'input') {
      const t = (el.type || 'text').toLowerCase();
      return (
        { checkbox: 'checkbox', radio: 'radio', range: 'slider', number: 'spinbutton', search: 'searchbox',
          button: 'button', submit: 'button', reset: 'button', image: 'button', file: 'file' }[t] || 'textbox'
      );
    }
    if (el.isContentEditable) return 'textbox';
    return el.matches(INTERACTIVE) || hands.has(el) ? 'clickable' : tag;
  }

  // Plain elements that the page shows as clickable: the mouse becomes a hand there. Only the
  // outermost one counts, and it needs something to recognise it by.
  const hands = new WeakSet();
  function hand(el) {
    if (getComputedStyle(el).cursor !== 'pointer' || el === document.body || (el.tagName === 'LABEL' && el.control)) return false;
    const up = el.parentElement || el.getRootNode().host;
    if (!up || getComputedStyle(up).cursor === 'pointer' || !(name(el) || el.querySelector('svg, img'))) return false;
    hands.add(el);
    return true;
  }

  function name(el) {
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const t = by.split(/\s+/).map((id) => document.getElementById(id)?.innerText || '').join(' ');
      if (clean(t)) return clean(t);
    }
    const aria = el.getAttribute('aria-label');
    if (aria && clean(aria)) return clean(aria);
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      // Text of the labels without the fields inside (otherwise the options of a <select> end up in the name).
      const lab = el.labels && [...el.labels].map(labelText).join(' ');
      if (clean(lab)) return clean(lab);
      if (['submit', 'button', 'reset'].includes(el.type) && el.value) return clean(el.value);
      if (el.placeholder) return clean(el.placeholder);
      if (el.title) return clean(el.title);
      return clean(el.name || '');
    }
    if (tag === 'img') return clean(el.alt || el.title);
    const text = clean(el.innerText);
    if (text) return text;
    const img = el.querySelector?.('img[alt], svg[aria-label], [aria-label]');
    if (img) return clean(img.getAttribute('alt') || img.getAttribute('aria-label'));
    return clean(el.title || el.getAttribute('data-tooltip') || '');
  }

  function labelText(label) {
    const copy = label.cloneNode(true);
    copy.querySelectorAll('input, select, textarea, button').forEach((c) => c.remove());
    return copy.textContent;
  }

  function describe(el) {
    return `${role(el)} ${quote(name(el))}`;
  }

  function line(el, urls) {
    const r = role(el);
    const parts = [`${refOf(el)} ${r}`];
    const n = name(el);
    if (n) parts.push(quote(n));
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea') {
      const t = (el.type || '').toLowerCase();
      if (t === 'checkbox' || t === 'radio') {
        if (el.checked) parts.push('checked');
      } else if (t === 'password') {
        if (el.value) parts.push('value=•••');
      } else if (!['submit', 'button', 'reset', 'image'].includes(t) && el.value) {
        parts.push(`value=${quote(clean(el.value, 60))}`);
      }
      if (el.placeholder && el.placeholder !== n) parts.push(`placeholder=${quote(clean(el.placeholder, 40))}`);
      if (t && !['text', 'textarea', 'checkbox', 'radio', 'submit', 'button', 'search'].includes(t)) parts.push(`type=${t}`);
      if (el.required) parts.push('required');
      if (el.readOnly) parts.push('readonly');
    } else if (tag === 'select') {
      const sel = [...el.selectedOptions].map((o) => clean(o.label, 40));
      if (sel.length) parts.push(`= ${quote(sel.join(', '))}`);
      parts.push(`(${el.options.length} options)`);
    } else if (el.isContentEditable && el.innerText.trim() && !n.startsWith(clean(el.innerText).slice(0, 20))) {
      parts.push(`value=${quote(clean(el.innerText, 60))}`);
    }
    if ((urls || !n) && tag === 'a') {
      const href = el.getAttribute('href') || '';
      if (href && !href.startsWith('javascript:')) {
        let h = href;
        try {
          const u = new URL(href, location.href);
          h = u.origin === location.origin ? u.pathname + u.search + u.hash : u.href;
        } catch {}
        parts.push(`→ ${clean(h, 60)}`);
      }
    }
    const aria = (a) => el.getAttribute(a);
    if (el.disabled || aria('aria-disabled') === 'true') parts.push('disabled');
    if (aria('aria-checked') === 'true') parts.push('checked');
    if (aria('aria-pressed') === 'true') parts.push('pressed');
    if (aria('aria-selected') === 'true') parts.push('selected');
    if (aria('aria-expanded') === 'true') parts.push('expanded');
    if (aria('aria-expanded') === 'false') parts.push('collapsed');
    if (aria('aria-current') && aria('aria-current') !== 'false') parts.push('current');
    if (aria('draggable') === 'true') parts.push('draggable');
    if (tag === 'details') parts.push(el.open ? 'open' : 'closed');
    if (deepActive() === el) parts.push('focused');
    return parts.join(' ');
  }

  function deepActive() {
    let a = document.activeElement;
    while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
    return a;
  }

  function scopeRoot(area) {
    if (!area) return { root: document.body || document.documentElement };
    if (/^[a-z]{1,3}\d+$/.test(area)) {
      const { el, error } = byRef(area);
      return error ? { error } : { root: el };
    }
    area = area.replace(/^css=/, '');
    let root;
    try {
      root = document.querySelector(area);
    } catch (e) {
      return { error: `Invalid CSS selector ${quote(area)}: ${e.message}` };
    }
    if (!root) return { error: `No element matches area ${quote(area)}.`, missing: true };
    return { root };
  }

  const refOfLine = (l) => /^([a-z]+\d+) /.exec(l)?.[1];
  const bare = (l) => l.replace(/ focused$/, ''); // where the focus is, is not a change of the page

  // What changed since the last snapshot of the same scope: `+` new, `~` the same element in a new
  // state, and the refs that are gone in one line.
  function diff(key, lines, delta) {
    const before = prev.get(key);
    prev.set(key, lines);
    if (!delta || !before) return { lines };
    const was = new Set(before.map(bare));
    const now = new Set(lines.map(bare));
    const wasRefs = new Set(before.map(refOfLine).filter(Boolean));
    const nowRefs = new Set(lines.map(refOfLine).filter(Boolean));
    const out = [];
    const gone = [];
    for (const l of before) {
      if (now.has(bare(l))) continue;
      const ref = refOfLine(l);
      if (!ref) out.push(`- ${l}`);
      else if (!nowRefs.has(ref)) gone.push(ref);
    }
    if (gone.length) out.unshift(`- gone: ${gone.slice(0, 12).join(' ')}${gone.length > 12 ? ` and ${gone.length - 12} more` : ''}`);
    for (const l of lines) if (!was.has(bare(l))) out.push(`${wasRefs.has(refOfLine(l)) ? '~' : '+'} ${l}`);
    return { lines: out, changes: true };
  }

  const header = () => `${clean(document.title, 120)} — ${location.href}`;
  let lastHeader = '';

  const WHOLE = 'interactive|||';

  // What an action says ("Saved", an error) is mostly plain text: that counts as a change too.
  const textLines = () => [...new Set((document.body?.innerText || '').split('\n').map((l) => clean(l, 160)).filter(Boolean))];
  let lastText = null;
  function newText(shown) {
    const was = lastText;
    const now = textLines();
    lastText = new Set(now);
    return was ? now.filter((l) => !was.has(l) && !shown.includes(clean(l, 80).slice(0, 78))) : [];
  }

  // Back to a page Chrome had kept: the agent has seen another one in between.
  addEventListener('pageshow', (e) => {
    if (!e.persisted) return;
    prev.clear();
    lastText = null;
    lastHeader = '';
  });

  /** One line per interactive element and heading below `root`. */
  function interactiveLines(root, search, urls) {
    const lines = [];
    let link = null; // the last link: cards often link picture, title and price to the same page
    for (const el of all(root)) {
      const tag = el.tagName.toLowerCase();
      const heading = /^h[1-6]$/.test(tag) || el.getAttribute('role') === 'heading';
      if (!heading && !el.matches(INTERACTIVE) && !hand(el)) continue;
      if (!visible(el)) continue;
      let l;
      if (heading) {
        const level = Number(tag[1]) || Number(el.getAttribute('aria-level')) || 2;
        const t = clean(el.innerText, 120);
        if (!t) continue;
        l = `${'#'.repeat(level)} ${t}`;
      } else {
        const r = role(el);
        const n = name(el);
        // A wrapper that only repeats the one thing inside it.
        if (r === 'clickable' && [...el.querySelectorAll(INTERACTIVE)].some((c) => visible(c) && name(c) === n)) continue;
        l = line(el, urls);
        if (tag === 'a' && el.href) {
          const same = link && link.href === el.href;
          if (same && (!n || n === link.name)) continue;
          if (same && !link.name && lines[link.at] === link.line) lines.splice(link.at, 1);
          link = { href: el.href, name: n, at: lines.length, line: l };
        }
      }
      if (search && !l.toLowerCase().includes(search)) continue;
      lines.push(l);
    }
    return lines;
  }

  function snapshot(a) {
    const mode = a.mode === 'text' ? 'text' : 'interactive';
    const { root, error, missing } = scopeRoot(a.area);
    if (error) return { ok: false, error, missing };
    const search = (a.search || '').toLowerCase();
    const key = `${mode}|${a.area || ''}|${search}|${a.urls ? 'urls' : ''}`;
    let lines;
    if (mode === 'text') {
      lines = (root.innerText || '')
        .split('\n')
        .map((l) => l.replace(/\s+/g, ' ').trim())
        .filter((l) => l && (!search || l.toLowerCase().includes(search)));
    } else {
      lines = interactiveLines(root, search, !!a.urls);
    }
    // Whatever part of the page was asked for, remember the whole of it as well: the delta
    // after the next action then shows what that action changed, not the page all over again.
    if (key !== WHOLE) prev.set(WHOLE, interactiveLines(document.body || document.documentElement, '', false));
    const d = diff(key, lines, !!a.delta);
    const fresh = newText(d.lines.join('\n'));
    const said = d.changes && key === WHOLE ? fresh : [];
    let body;
    if (d.changes && !d.lines.length && said.length) body = '';
    else if (d.changes && !d.lines.length) body = 'No changes.';
    else if (mode === 'text') {
      const max = Math.max(200, Number(a.max_chars) || 6000);
      body = d.lines.join('\n') || (search ? `Nothing matches ${quote(a.search)}.` : 'No text.');
      if (body.length > max) body = body.slice(0, max) + `\n… (${body.length - max} more characters; narrow with area or search)`;
    } else {
      const limit = Math.max(1, Number(a.limit) || 200);
      body = d.lines.slice(0, limit).join('\n');
      if (d.lines.length > limit) body += `\n… (${d.lines.length - limit} more lines; snapshot with area, search or limit shows them)`;
      if (!d.lines.length) body = search ? `Nothing matches ${quote(a.search)}.` : 'No interactive elements.';
    }
    if (said.length) {
      body += `${body ? '\n' : ''}${said.slice(0, 12).map((l) => `+ text ${quote(l)}`).join('\n')}`;
      if (said.length > 12) body += `\n… (${said.length - 12} more new lines of text; snapshot with mode "text" shows them)`;
    }
    const head = header();
    const same = d.changes && head === lastHeader;
    lastHeader = head;
    return {
      ok: true, head: same ? '' : head, body, url: location.href, count: d.lines.length + said.length, changes: !!d.changes,
      frames: [...document.querySelectorAll('iframe, frame')].filter((f) => f.clientWidth >= 40 && f.clientHeight >= 24 && rendered(f, true)).length,
    };
  }

  /** Resolves when the page has not changed for a moment (at most `max` ms). */
  function quiet(a) {
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        clearTimeout(cap);
        seen.disconnect();
        resolve({ ok: true });
      };
      let timer = setTimeout(finish, 60);
      const cap = setTimeout(finish, a.max || 500);
      const seen = new MutationObserver(() => {
        clearTimeout(timer);
        timer = setTimeout(finish, 60);
      });
      seen.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    });
  }

  // ---------------------------------------------------------------- frames

  // Where a frame sits in the window. Frames of other websites cannot see their parent, so each
  // one asks it ("where am I?") and the parent adds its own place, up to the top. `k`: a frame may
  // be drawn larger or smaller than it thinks (transform, zoom).
  const places = new Map(); // token → {x, y, k} (top frame only)
  addEventListener('message', (e) => {
    const d = e.data;
    if (!d || typeof d.t3buPlace !== 'string' || ![d.x, d.y, d.k, d.w].every(Number.isFinite)) return;
    e.stopImmediatePropagation();
    const el = all(document.documentElement).find((f) => /^I?FRAME$/.test(f.tagName) && f.contentWindow === e.source);
    if (!el) return;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    const [left, right, above] = [s.paddingLeft, s.paddingRight, s.paddingTop].map(parseFloat);
    const drawn = r.width / (el.offsetWidth || r.width);
    let k = ((el.clientWidth - left - right) * drawn) / d.w;
    if (Math.abs(k - 1) < 0.01) k = 1; // rounding
    const at = { x: r.left + (el.clientLeft + left) * drawn + d.x * k, y: r.top + (el.clientTop + above) * drawn + d.y * k, k: d.k * k };
    if (window === top) places.set(d.t3buPlace, at);
    else parent.postMessage({ t3buPlace: d.t3buPlace, ...at, w: innerWidth }, '*');
  }, true);

  function askPlace(a) {
    parent.postMessage({ t3buPlace: a.token, x: 0, y: 0, k: 1, w: innerWidth }, '*');
    return { ok: true };
  }

  async function placeOf(a) {
    for (const end = Date.now() + 3000; !places.has(a.token) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 15));
    const at = places.get(a.token);
    places.delete(a.token);
    return at ? { ok: true, ...at } : { ok: false, error: 'Could not find out where the frame is on the page.' };
  }

  // ---------------------------------------------------------------- targets

  function byRef(ref) {
    const m = /^([a-z]+)(\d+)$/.exec(String(ref).trim());
    if (!m) return { error: `Invalid ref ${quote(ref)}: refs look like "${api.doc}12".` };
    if (m[1] !== api.doc) return { error: `Ref ${ref} belongs to an earlier page (navigated or reloaded). Take a new snapshot. (Meant as text? Write text=${ref}.)` };
    const el = els.get(Number(m[2]))?.deref();
    if (!el || !el.isConnected) return { error: `Ref ${ref} is no longer in the page. Take a new snapshot.` };
    return { el };
  }

  function candidates(list) {
    return list.slice(0, 6).map((el) => `${refOf(el)} ${describe(el)}`).join('; ');
  }

  const given = (a) => a.ref || a.selector || a.text_match || a.at;

  function find(a) {
    if (a.ref) return byRef(a.ref);
    if (a.at) {
      let el = document.elementFromPoint(a.at.x, a.at.y);
      for (let inner; (inner = el && shadow(el)?.elementFromPoint(a.at.x, a.at.y)) && inner !== el; ) el = inner;
      return el ? { el } : { error: `Nothing is at ${a.at.x},${a.at.y} (the window is ${innerWidth}×${innerHeight}).` };
    }
    if (a.selector) {
      let list;
      try {
        list = [...document.querySelectorAll(a.selector)];
        if (!list.length) list = all(document.documentElement).filter((el) => el.matches(a.selector)); // in shadow roots
      } catch (e) {
        return { error: `Invalid CSS selector ${quote(a.selector)}: ${e.message}` };
      }
      const vis = list.filter(visible);
      if (!vis.length && list.length && a.hidden) return { el: list[0] };
      if (!vis.length) return { error: list.length ? `${quote(a.selector)} matches ${list.length} element(s), none visible.` : `No element matches ${quote(a.selector)}.`, missing: true };
      if (vis.length > 1) return { error: `${quote(a.selector)} matches ${vis.length} visible elements: ${candidates(vis)}. Use a ref or a more specific selector.` };
      return { el: vis[0] };
    }
    if (a.text_match) {
      const want = clean(a.text_match, 500).toLowerCase();
      const inter = all(document.body || document.documentElement).filter((el) => el.matches(INTERACTIVE) && visible(el));
      let hits = inter.filter((el) => name(el).toLowerCase() === want);
      if (!hits.length) hits = inter.filter((el) => name(el).toLowerCase().includes(want));
      if (!hits.length) {
        // Any visible element with exactly this text: the innermost one.
        const exact = all(document.body).filter((el) => visible(el) && clean(el.innerText, 500).toLowerCase() === want);
        hits = exact.filter((el) => !exact.some((o) => o !== el && el.contains(o)));
      }
      if (!hits.length) return { error: `No visible element with text ${quote(a.text_match)}.`, missing: true };
      if (hits.length > 1) return { error: `${hits.length} elements match ${quote(a.text_match)}: ${candidates(hits)}. Use a ref.` };
      return { el: hits[0] };
    }
    return { error: 'Give a target: a ref, visible text or a CSS selector.' };
  }

  function withTarget(a, fn) {
    const { el, error, missing } = find(a);
    if (error) return { ok: false, error, missing };
    return fn(el);
  }

  // Where an element is in the viewport (for the agent's pointer and the highlight around a field).
  function boxOf(el) {
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  }

  // Centre of the element in the viewport (for real mouse events through CDP).
  // `a.keep`: scroll only as far as needed to see it (dragging: source and target both in view).
  function point(a) {
    return withTarget(a, (el) => {
      if (a.press && (el.disabled || el.getAttribute('aria-disabled') === 'true')) return { ok: false, missing: 'later', error: `${describe(el)} is disabled.` };
      // A hidden checkbox is clicked where the user would: on its label, near the start (a
      // label's middle may be a link).
      const on = face(el) || el;
      on.scrollIntoView(a.keep ? { block: 'nearest', inline: 'nearest', behavior: 'instant' } : { block: 'center', inline: 'center', behavior: 'instant' });
      const r = on.getBoundingClientRect();
      const [dx, dy] = on === el ? [r.width / 2, r.height / 2] : [Math.min(r.width / 2, 10), Math.min(r.height / 2, 12)];
      const x = Math.min(Math.max(r.left + dx, 1), innerWidth - 1);
      const y = Math.min(Math.max(r.top + dy, 1), innerHeight - 1);
      let covered = null;
      let hit = document.elementFromPoint(x, y);
      while (hit && shadow(hit)) {
        const inner = shadow(hit).elementFromPoint(x, y);
        if (!inner || inner === hit) break;
        hit = inner;
      }
      if (hit && hit !== on && !on.contains(hit) && !hit.contains(on)) covered = describe(hit);
      return { ok: true, x, y, ref: refOf(el), desc: describe(el), covered };
    });
  }

  function clickFallback(a) {
    return withTarget(a, (el) => {
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      const opts = { bubbles: true, cancelable: true, composed: true, view: window };
      for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) el.dispatchEvent(new MouseEvent(t, opts));
      el.click();
      if (a.double) el.dispatchEvent(new MouseEvent('dblclick', opts));
      return { ok: true, ref: refOf(el), desc: describe(el) };
    });
  }

  function hoverFallback(a) {
    return withTarget(a, (el) => {
      const opts = { bubbles: true, composed: true, view: window };
      for (const t of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'mousemove']) el.dispatchEvent(new MouseEvent(t, opts));
      return { ok: true, ref: refOf(el), desc: describe(el) };
    });
  }

  function isField(el) {
    const tag = el.tagName.toLowerCase();
    return tag === 'textarea' || (tag === 'input' && !['checkbox', 'radio', 'submit', 'button', 'reset', 'file', 'image', 'range', 'color'].includes(el.type));
  }

  // Fields with a picker take no typing: they get their value directly.
  const LIKE = { date: '2026-12-31', time: '14:30', month: '2026-12', week: '2026-W52', 'datetime-local': '2026-12-31T14:30', color: '#2f55e0', range: '50' };
  function pick(el, value) {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    const before = el.value;
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    el.focus();
    set.call(el, value);
    const wrong = el.type === 'color' ? el.value !== value.toLowerCase() : el.type === 'range' ? !Number.isFinite(parseFloat(value)) : value && !el.value;
    if (wrong) {
      set.call(el, before);
      return { ok: false, error: `${describe(el)} does not take ${quote(value)}. It wants a value like ${LIKE[el.type]}.` };
    }
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, kind: 'set', ref: refOf(el), desc: describe(el), now: el.value, box: boxOf(el) };
  }

  /** Is a checkbox or switch on? */
  function isOn(a) {
    return withTarget(a, (el) => ({ ok: true, on: el.checked ?? el.getAttribute('aria-checked') === 'true' }));
  }

  /** What has the focus now (after Tab). */
  function focused() {
    const el = deepActive();
    return { ok: true, desc: el && el !== document.body ? `${describe(el)} [${refOf(el)}]` : 'nothing' };
  }

  // Focus the field and select its content (replace), or put the cursor at the end (append).
  function focusField(a) {
    let el;
    if (given(a)) {
      const f = find(a);
      if (f.error) return { ok: false, error: f.error, missing: f.missing };
      el = f.el;
      // Choices take a value too: an option by its label, a checkbox true or false.
      if (el.tagName === 'SELECT' || (el.tagName === 'LABEL' && el.control?.tagName === 'SELECT')) {
        return { ...selectOption({ ...a, option: a.value }), kind: 'select' };
      }
      const box = /^(checkbox|radio)$/.test(el.type) || /^(checkbox|radio|switch|menuitemcheckbox)$/.test(el.getAttribute('role') || '');
      if (box) {
        const on = el.checked ?? el.getAttribute('aria-checked') === 'true';
        const want = !/^(false|off|no|0|)$/i.test(String(a.value ?? ''));
        return on === want ? { ok: true, kind: 'same', ref: refOf(el), desc: describe(el), box: boxOf(face(el) || el) } : { ...point(a), kind: 'check', want };
      }
      // A label or wrapper: take the field inside.
      if (!isField(el) && !el.isContentEditable) {
        const inner = el.querySelector?.('input, textarea, [contenteditable=""], [contenteditable=true]');
        if (inner) el = inner;
      }
      if (el.disabled || el.readOnly) return { ok: false, missing: 'later', error: `${describe(el)} is disabled or read-only.` };
      if (el.tagName === 'INPUT' && Object.hasOwn(LIKE, el.type)) return pick(el, String(a.value ?? ''));
    } else {
      el = deepActive();
      if (!el || el === document.body) return { ok: false, error: 'No element is focused. Give a target: a ref, visible text or a CSS selector.' };
    }
    if (!isField(el) && !el.isContentEditable) return { ok: false, error: `${describe(el)} is not a text field.${/^(combobox|listbox)$/.test(role(el)) ? ' Click it and then click the option.' : ''}` };
    if (el.disabled || el.readOnly) return { ok: false, error: `${describe(el)} is disabled or read-only.` };
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    el.focus();
    if (isField(el)) {
      try {
        if (a.append) el.setSelectionRange(el.value.length, el.value.length);
        else el.select();
      } catch {
        // email/number: no selection API
        if (!a.append) el.select?.();
      }
    } else {
      const sel = getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      if (a.append) range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    return { ok: true, ref: refOf(el), desc: describe(el), empty: isField(el) ? !el.value : !el.innerText.trim(), box: boxOf(el) };
  }

  // Without the debugger: set the value directly (React and friends notice through the native setter).
  function setValue(a) {
    const el = deepActive();
    if (!el) return { ok: false, error: 'No focused field.' };
    if (isField(el)) {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, a.append ? el.value + a.value : a.value);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: a.value, inputType: 'insertText' }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      document.execCommand('insertText', false, a.value);
    }
    return { ok: true };
  }

  function fieldValue() {
    const el = deepActive();
    if (!el) return { ok: true, value: null };
    if (isField(el)) return { ok: true, value: el.type === 'password' ? '•••' : el.value, desc: describe(el) };
    if (el.isContentEditable) return { ok: true, value: clean(el.innerText, 200), desc: describe(el) };
    return { ok: true, value: null };
  }

  function submitFallback() {
    const el = deepActive();
    const opts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true };
    el?.dispatchEvent(new KeyboardEvent('keydown', opts));
    el?.dispatchEvent(new KeyboardEvent('keyup', opts));
    if (el?.form) el.form.requestSubmit ? el.form.requestSubmit() : el.form.submit();
    return { ok: true };
  }

  function keyFallback(a) {
    const el = deepActive() || document.body;
    const opts = { key: a.key, code: a.code, keyCode: a.keyCode, which: a.keyCode, bubbles: true, cancelable: true, composed: true,
      altKey: !!(a.modifiers & 1), ctrlKey: !!(a.modifiers & 2), metaKey: !!(a.modifiers & 4), shiftKey: !!(a.modifiers & 8) };
    el.dispatchEvent(new KeyboardEvent('keydown', opts));
    if (a.text && isField(el)) document.execCommand('insertText', false, a.text);
    el.dispatchEvent(new KeyboardEvent('keyup', opts));
    return { ok: true };
  }

  function selectOption(a) {
    return withTarget(a, (el) => {
      if (el.tagName !== 'SELECT') {
        const inner = el.querySelector?.('select');
        if (!inner) return { ok: false, error: `${describe(el)} is not a native <select>. Click it and then click the option.` };
        el = inner;
      }
      const want = clean(a.option, 500).toLowerCase();
      const opts = [...el.options];
      const hit =
        opts.find((o) => clean(o.label, 500).toLowerCase() === want) ||
        opts.find((o) => o.value === a.option) ||
        opts.find((o) => clean(o.label, 500).toLowerCase().includes(want));
      if (!hit) return { ok: false, missing: true, error: `No option ${quote(a.option)}. Options: ${opts.slice(0, 15).map((o) => quote(clean(o.label, 40))).join(', ')}` };
      if (hit.disabled) return { ok: false, error: `Option ${quote(hit.label)} is disabled.` };
      el.focus();
      if (el.multiple) hit.selected = true;
      else el.value = hit.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, ref: refOf(el), desc: describe(el), chosen: clean(hit.label, 80), box: boxOf(el) };
    });
  }

  function scrollable(el) {
    const s = getComputedStyle(el);
    return /(auto|scroll|overlay)/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 4;
  }

  function scroll(a) {
    if (given(a)) {
      return withTarget(a, (el) => {
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        return { ok: true, text: `Scrolled ${describe(el)} into view.` };
      });
    }
    const to = a.to || 'down';
    let se = document.scrollingElement || document.documentElement;
    // Pages that do not scroll themselves (app layouts): take the largest scrollable area.
    if (se.scrollHeight <= innerHeight + 4) {
      const best = all(document.body)
        .filter((el) => scrollable(el) && visible(el))
        .sort((x, y) => y.clientHeight * y.clientWidth - x.clientHeight * x.clientWidth)[0];
      if (best) se = best;
    }
    const page = se === document.scrollingElement || se === document.documentElement ? innerHeight : se.clientHeight;
    const top = { up: se.scrollTop - page * 0.8, down: se.scrollTop + page * 0.8, top: 0, bottom: se.scrollHeight }[to];
    if (top === undefined) return { ok: false, error: `Unknown direction ${quote(to)} – up, down, top or bottom.` };
    se.scrollTo({ top, behavior: 'instant' });
    const max = Math.max(0, Math.round(se.scrollHeight - page));
    return { ok: true, text: `Scrolled ${to}: now at ${Math.round(se.scrollTop)} of ${max}px.` };
  }

  function check(a) {
    const want = a.state === 'hidden' ? false : true;
    const frames = !!document.querySelector('iframe, frame');
    if (a.selector) {
      let list;
      try {
        list = [...document.querySelectorAll(a.selector)];
      } catch (e) {
        return { ok: false, error: `Invalid CSS selector ${quote(a.selector)}: ${e.message}` };
      }
      if (list.some(visible) !== want) return { ok: true, met: false, frames };
    }
    if (a.text) {
      const t = clean(a.text, 500).toLowerCase();
      const body = (document.body?.innerText || '').replace(/\s+/g, ' ').toLowerCase();
      if (body.includes(t) !== want) return { ok: true, met: false, frames };
    }
    return { ok: true, met: true, frames };
  }

  // Rectangle in the viewport (CSS pixels) for a screenshot of one element.
  function rect(a) {
    return withTarget(a, (el) => {
      const on = face(el) || el;
      on.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = on.getBoundingClientRect();
      return { ok: true, x: r.left, y: r.top, width: r.width, height: r.height, desc: describe(el) };
    });
  }

  // ---------------------------------------------------------- files (upload_file)

  const fileInputs = () => all(document.body || document.documentElement).filter((el) => el.matches?.('input[type=file]'));

  function markFile(el) {
    const token = Math.random().toString(36).slice(2, 10);
    el.setAttribute('data-t3bu-upload', token);
    return token;
  }

  // Where the files go: a file field (set directly) or a button whose file chooser is answered.
  // Without a target, the page's only file field (often invisible behind a button).
  function fileTarget(a) {
    if (!given(a)) {
      const list = fileInputs();
      if (list.length === 1) return { ok: true, kind: 'input', token: markFile(list[0]), desc: describe(list[0]), multiple: list[0].multiple };
      if (!list.length) return { ok: false, error: 'The page has no file field. Give the upload button or drop zone as target (method drop for drop zones).' };
      return { ok: false, error: `The page has ${list.length} file fields: ${candidates(list)}. Give a target.` };
    }
    const f = find(a);
    if (f.error) {
      // File fields are mostly invisible: by selector, take invisible ones too.
      if (a.selector) {
        try {
          const list = [...document.querySelectorAll(a.selector)].filter((el) => el.matches('input[type=file]'));
          if (list.length === 1) return { ok: true, kind: 'input', token: markFile(list[0]), desc: describe(list[0]), multiple: list[0].multiple };
        } catch {}
      }
      return { ok: false, error: f.error, missing: f.missing };
    }
    let el = f.el;
    if (el.matches('input[type=file]')) return { ok: true, kind: 'input', token: markFile(el), desc: describe(el), multiple: el.multiple };
    const label = el.closest('label');
    const inner = el.querySelector?.('input[type=file]') || label?.control || (label && label.querySelector('input[type=file]'));
    if (inner && inner.matches('input[type=file]')) return { ok: true, kind: 'input', token: markFile(inner), desc: describe(el), multiple: inner.multiple };
    const pt = point(a);
    return { ...pt, kind: 'button' };
  }

  // The fields of a sign-in form: name, password and the button that sends it. `auto`: Chrome filled
  // it in or is showing an account in it. The password itself is never returned.
  const WHO = /user|e-?mail|login|account|konto|benutzer|kennung|identifier/i;
  const GO = /^(log ?in|sign ?in|anmelden|einloggen|continue|next|weiter|submit|senden)\b/i;
  function loginFields() {
    const fields = all(document.documentElement).filter((el) => el.tagName === 'INPUT' && !el.disabled && !el.readOnly && visible(el));
    const pass = fields.find((el) => el.type === 'password' && el.autocomplete !== 'new-password');
    const texts = fields.filter((el) => /^(text|email|tel)$/.test(el.type) && (!pass || el.form === pass.form));
    const says = (el) => WHO.test([el.name, el.id, el.autocomplete, el.placeholder, name(el)].join(' '));
    const user = texts.find((el) => /username/.test(el.autocomplete)) || (pass ? texts.filter((el) => el.compareDocumentPosition(pass) & Node.DOCUMENT_POSITION_FOLLOWING).pop() : texts.find((el) => el.type === 'email' || says(el)));
    const one = pass || user;
    const buttons = all(one?.form || document.documentElement).filter((el) => el.matches('button, input[type=submit], [role=button]') && !el.disabled && visible(el));
    const go = one && ((one.form && buttons.find((el) => el.type === 'submit' && el.form === one.form && (GO.test(name(el)) || buttons.length === 1))) || buttons.find((el) => GO.test(name(el))));
    const auto = (el) => el.matches(':autofill');
    return { ok: true, user: user && { ref: refOf(user), value: user.value, auto: auto(user), key: { name: user.name, type: user.type, autocomplete: user.autocomplete } }, pass: pass && { ref: refOf(pass), filled: !!pass.value, auto: auto(pass) }, go: go ? refOf(go) : '' };
  }

  // Mark an element, so that the debugger can find it (CSS rules, listeners).
  function mark(a) {
    return withTarget({ ...a, hidden: true }, (el) => {
      const r = el.getBoundingClientRect();
      const tag = el.cloneNode(false).outerHTML.replace(/<\/[^>]+>$/, '');
      return { ok: true, token: markFile(el), ref: refOf(el), desc: describe(el), tag: clean(tag, 300), hidden: !visible(el), x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
    });
  }

  // What a link leads to or a picture shows, when it has an address; else the click decides.
  function fileSource(a) {
    return withTarget(a, (el) => {
      const media = el.matches('img, video, audio');
      const link = el.closest('a[href]');
      const url = media ? el.currentSrc || el.src : link && !/^\s*(#|javascript:)/i.test(link.getAttribute('href')) ? link.href : '';
      return { ok: true, url: (media ? /^(https?|data):/i : /^https?:/i).test(url) ? url : '', ref: refOf(el), desc: describe(el) };
    });
  }

  function unmarkFile(a) {
    all(document.documentElement).find((el) => el.getAttribute('data-t3bu-upload') === a.token)?.removeAttribute('data-t3bu-upload');
    return { ok: true };
  }

  function toFiles(list) {
    const dt = new DataTransfer();
    for (const f of list || []) {
      const bin = atob(f.data);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      dt.items.add(new File([bytes], f.name, { type: f.mime }));
    }
    return dt;
  }

  // Drop files onto an element, as if dragged from the file manager.
  function dropFiles(a) {
    return withTarget(a, (el) => {
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      const dt = toFiles(a.files);
      const opts = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, dataTransfer: dt };
      el.dispatchEvent(new DragEvent('dragenter', opts));
      el.dispatchEvent(new DragEvent('dragover', opts));
      const taken = !el.dispatchEvent(new DragEvent('drop', opts));
      return { ok: true, ref: refOf(el), desc: describe(el), taken };
    });
  }

  // Paste files as with ⌘V: into the target or into the focused element.
  function pasteFiles(a) {
    let el;
    if (given(a)) {
      const f = find(a);
      if (f.error) return { ok: false, error: f.error };
      el = f.el;
      el.focus?.();
    } else {
      el = deepActive() || document.body;
    }
    const dt = toFiles(a.files);
    const taken = !el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true, clipboardData: dt }));
    return { ok: true, ref: refOf(el), desc: describe(el), taken };
  }

  function metrics() {
    return { ok: true, dpr: devicePixelRatio, width: innerWidth, height: innerHeight, scrollX, scrollY };
  }

  const size = () => ({ ok: true, w: innerWidth, h: innerHeight, url: location.href });

  const api = { doc: '', snapshot, quiet, size, askPlace, placeOf, mark, isOn, focused, point, clickFallback, hoverFallback, focusField, setValue, fieldValue,
    submitFallback, keyFallback, selectOption, scroll, check, rect, metrics, fileTarget, fileSource, loginFields, unmarkFile, dropFiles,
    pasteFiles };
  globalThis.__t3bu = api;
})();
