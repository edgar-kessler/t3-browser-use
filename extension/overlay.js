// Drawn into pages an agent works in, so that whoever looks at the tab sees what happens:
// a soft frame, the agent's own pointer (it travels in a slight arc to what it clicks, with the
// chat's name next to it while it moves), a highlight around the field it types into, and a pill
// with the chat's name, what it is doing and a Stop button. It stays for as long as the agent is
// at work on its task, also between two steps and from page to page; when the agent is done it
// turns green for a moment and goes.
//
// Everything lives in a closed shadow root in the extension's own script world: the page can
// neither read it nor press the button, and it shows up in no snapshot or screenshot the agent
// takes. Nothing here catches the mouse except the pill, and not even that while the agent acts.

(() => {
  if (globalThis.__t3buOverlay) return;
  globalThis.__t3buOverlay = true;

  let host = null;
  let root = null;
  const el = {};
  let hideTimer = null;
  let stays = 0;
  let doneTimer = null;
  let boxTimer = null;
  let sessionId = null;
  let doneText = 'Done';
  let tagTimer = null;
  let at = null; // where the pointer is heading (or rests)
  let flight = null; // the running move
  let moves = 0;

  const CSS = `
    :host { all: initial; }
    .root {
      --blue: oklch(0.571 0.21 264);
      --green: #10b981;
      --tone: var(--blue);
      --ease: cubic-bezier(0.22, 1, 0.36, 1);
      position: fixed; inset: 0; pointer-events: none;
      font: 500 13px/1.4 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    .done { --tone: var(--green); }

    .frame {
      position: absolute; inset: 0; opacity: 0; transition: opacity 0.3s ease, box-shadow 0.35s ease;
      box-shadow: inset 0 0 0 1.5px color-mix(in oklch, var(--tone) 70%, transparent), inset 0 0 36px 2px color-mix(in oklch, var(--tone) 26%, transparent);
    }
    .on .frame { opacity: 1; animation: breathe 2.6s ease-in-out infinite; }
    .on.done .frame { animation: none; box-shadow: inset 0 0 0 2px color-mix(in oklch, var(--tone) 85%, transparent), inset 0 0 48px 4px color-mix(in oklch, var(--tone) 34%, transparent); }

    .box {
      position: absolute; left: 0; top: 0; opacity: 0; border-radius: 7px;
      box-shadow: 0 0 0 2px var(--blue), 0 0 0 6px color-mix(in oklch, var(--blue) 22%, transparent);
      transition: opacity 0.2s ease;
    }
    .box.show { opacity: 1; }

    .cursor { position: absolute; left: 0; top: 0; width: 0; height: 0; opacity: 0; transition: opacity 0.18s ease; will-change: transform; }
    .on .cursor.placed { opacity: 1; }
    .on.done .cursor.placed, .done .box.show { opacity: 0; }
    .ptr {
      position: absolute; left: -5px; top: -5px; width: 28px; height: 28px; transform-origin: 5px 5px; /* the tip of KITE */
      filter: drop-shadow(0 1px 1.5px rgba(0, 0, 0, 0.32)) drop-shadow(0 5px 9px rgba(0, 0, 0, 0.18));
      transition: transform 0.14s ease;
    }
    .ptr svg { display: block; width: 28px; height: 28px; overflow: visible; }
    .cursor.held .ptr { transform: scale(0.86); }
    .cursor.press .ptr { animation: press 0.3s ease-out; }
    .tag {
      position: absolute; left: 17px; top: 20px; max-width: 190px; padding: 2px 8px;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      font-size: 11px; font-weight: 600; letter-spacing: 0.01em; color: #fff; background: var(--blue);
      border-radius: 4px 10px 10px 10px; box-shadow: 0 0 0 1.5px #fff, 0 1px 2px rgba(0, 0, 0, 0.3), 0 5px 12px rgba(0, 0, 0, 0.16);
      transform-origin: 0 0; transition: opacity 0.25s ease, transform 0.3s var(--ease);
    }
    /* Near the right or lower edge the name goes to the other side. */
    .cursor.left .tag { left: auto; right: 4px; border-radius: 10px 4px 10px 10px; transform-origin: 100% 0; }
    .cursor.up .tag { top: auto; bottom: 8px; }
    .cursor.quiet .tag { opacity: 0; transform: translate(-3px, -3px) scale(0.9); }
    .ring, .dot { position: absolute; left: 0; top: 0; border-radius: 50%; opacity: 0; }
    .ring { width: 46px; height: 46px; margin: -23px 0 0 -23px; border: 2px solid var(--blue); animation: ring 0.55s cubic-bezier(0.2, 0.7, 0.3, 1) forwards; }
    .dot { width: 22px; height: 22px; margin: -11px 0 0 -11px; background: color-mix(in oklch, var(--blue) 40%, transparent); animation: dot 0.32s ease-out forwards; }

    .pill {
      position: absolute; left: 50%; bottom: 16px; transform: translateX(-50%) translateY(12px) scale(0.97);
      display: flex; align-items: center; gap: 10px; height: 40px; padding: 0 6px 0 8px;
      max-width: min(640px, calc(100vw - 32px)); box-sizing: border-box;
      color: #f5f5f5; background: rgba(14, 14, 16, 0.9); -webkit-backdrop-filter: blur(18px) saturate(1.5); backdrop-filter: blur(18px) saturate(1.5);
      border-radius: 999px;
      box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.1) inset, 0 0 0 1px rgba(0, 0, 0, 0.35), 0 2px 6px rgba(0, 0, 0, 0.18), 0 12px 32px rgba(0, 0, 0, 0.28);
      opacity: 0; transition: opacity 0.2s ease, transform 0.35s var(--ease);
      pointer-events: auto; user-select: none;
    }
    .on .pill { opacity: 1; transform: translateX(-50%); }
    .busy .pill { pointer-events: none; }
    /* The agent works where the pill sits: it makes room. */
    .high .pill { bottom: auto; top: 16px; }
    .mark { position: relative; width: 24px; height: 24px; flex: none; border-radius: 50%; background: color-mix(in oklch, var(--tone) 24%, transparent); display: grid; place-items: center; transition: background 0.35s ease; }
    /* A light runs round the mark while the agent is at work. */
    .mark::before {
      content: ""; position: absolute; inset: 0; border-radius: 50%; padding: 2px;
      background: conic-gradient(from 0deg, transparent 25%, color-mix(in oklch, var(--tone) 70%, white));
      -webkit-mask: linear-gradient(#000 0 0) content-box exclude, linear-gradient(#000 0 0); mask: linear-gradient(#000 0 0) content-box exclude, linear-gradient(#000 0 0);
      animation: spin 1.1s linear infinite; transition: opacity 0.2s ease;
    }
    .mark svg { grid-area: 1 / 1; width: 14px; height: 14px; margin: 1px 0 0 1px; transition: opacity 0.2s ease, transform 0.3s var(--ease); }
    .mark .tick { width: 13px; height: 13px; margin: 0; opacity: 0; transform: scale(0.5); }
    .done .mark { background: var(--tone); }
    .done .mark::before { opacity: 0; animation: none; }
    .done .mark svg { opacity: 0; }
    .done .mark .tick { opacity: 1; transform: none; }
    .done button { display: none; }
    .done .pill { padding-right: 16px; }
    .label { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; flex: 0 1 auto; }
    /* Room for the usual two or three words, so that the pill keeps its width from step to step. */
    .action { position: relative; padding-left: 11px; color: #b4b4b8; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 76px; max-width: 200px; flex: none; }
    .action::before { content: ""; position: absolute; left: 0; top: 3px; bottom: 3px; width: 1px; background: rgba(255, 255, 255, 0.18); }
    .done .action { min-width: 0; color: color-mix(in oklch, var(--tone) 65%, white); }
    .action:empty { display: none; }
    button {
      all: unset; flex: none; display: flex; align-items: center; gap: 7px; height: 28px; padding: 0 12px 0 11px; border-radius: 999px; cursor: pointer;
      font: inherit; font-weight: 600; color: #f5f5f5; background: rgba(255, 255, 255, 0.12); transition: background 0.15s ease, color 0.15s ease;
    }
    button::before { content: ""; width: 8px; height: 8px; border-radius: 2px; background: currentColor; }
    button:hover { background: #dc2626; color: #fff; }

    @keyframes breathe { 0%, 100% { opacity: 1; } 50% { opacity: 0.62; } }
    @keyframes spin { to { transform: rotate(1turn); } }
    @keyframes press { 0% { transform: scale(1); } 35% { transform: scale(0.8); } 70% { transform: scale(1.04); } 100% { transform: scale(1); } }
    @keyframes ring { 0% { transform: var(--at) scale(0.2); opacity: 0.95; } 100% { transform: var(--at) scale(1); opacity: 0; } }
    @keyframes dot { 0% { transform: var(--at) scale(0.3); opacity: 0.9; } 100% { transform: var(--at) scale(1); opacity: 0; } }
    @media (prefers-reduced-motion: reduce) {
      .on .frame, .mark::before { animation: none; }
      .pill, .frame, .tag, .ptr { transition: none; }
      .cursor.press .ptr { animation: none; }
    }
  `;

  // The pointer: an arrowhead without a tail, so that nobody takes it for their own mouse.
  const KITE = 'M5 5 22.5 11.2 13.8 13.8 11.2 22.5z';

  /** `outline`: the agent's pointer (blue, white rim); otherwise the plain white one of the pill. */
  function pointer(outline) {
    const NS = 'http://www.w3.org/2000/svg';
    const s = document.createElementNS(NS, 'svg');
    s.setAttribute('viewBox', '0 0 28 28');
    const shape = (colour, width) => {
      const p = document.createElementNS(NS, 'path');
      p.setAttribute('d', KITE);
      p.setAttribute('stroke-linejoin', 'round');
      p.setAttribute('stroke-width', width);
      p.style.fill = colour;
      p.style.stroke = colour;
      s.append(p);
    };
    if (outline) {
      shape('#fff', 5.2);
      shape('var(--blue)', 2);
    } else {
      shape('#fff', 2.4);
    }
    return s;
  }

  function tick() {
    const NS = 'http://www.w3.org/2000/svg';
    const s = document.createElementNS(NS, 'svg');
    s.setAttribute('viewBox', '0 0 12 12');
    s.setAttribute('class', 'tick');
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', 'M2.5 6.4 5 8.8 9.6 3.6');
    p.setAttribute('fill', 'none');
    p.setAttribute('stroke', '#fff');
    p.setAttribute('stroke-width', '1.8');
    p.setAttribute('stroke-linecap', 'round');
    p.setAttribute('stroke-linejoin', 'round');
    s.append(p);
    return s;
  }

  function div(cls, ...children) {
    const d = document.createElement('div');
    d.className = cls;
    d.append(...children);
    return d;
  }

  function build() {
    // What an earlier version of the extension left behind (it was updated while the page was open).
    for (const old of document.querySelectorAll('[data-t3bu-overlay]')) old.remove();
    host = document.createElement('div');
    host.setAttribute('data-t3bu-overlay', '');
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = 'all: initial; position: fixed; inset: 0; z-index: 2147483647; pointer-events: none;';
    const shadow = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = CSS;

    el.frame = div('frame');
    el.box = div('box');
    el.tag = div('tag');
    el.cursor = div('cursor', div('ptr', pointer(true)), el.tag);
    el.label = div('label');
    el.action = div('action');
    el.stop = document.createElement('button');
    el.stop.type = 'button';
    el.stop.addEventListener('click', (ev) => {
      // Only a real click by the person in front of the screen.
      if (!ev.isTrusted) return;
      chrome.runtime.sendMessage({ type: 'overlay-stop', sessionId }).catch(() => {});
      hide();
    });
    el.pill = div('pill', div('mark', pointer(false), tick()), el.label, el.action, el.stop);
    root = div('root', el.frame, el.box, el.pill, el.cursor);
    shadow.append(style, root);
    // The highlight belongs to a place on the page: it goes when the page moves under it.
    addEventListener('scroll', () => el.box.classList.remove('show'), { capture: true, passive: true });
  }

  function hide() {
    clearTimeout(hideTimer);
    stays++;
    clearTimeout(doneTimer);
    root?.classList.remove('on', 'busy', 'done');
  }

  /** The agent is done: green for a moment, then gone. */
  function finish(text) {
    if (!root?.classList.contains('on') || root.classList.contains('done')) return;
    clearTimeout(hideTimer);
    stays++;
    root.classList.remove('busy');
    root.classList.add('done');
    el.action.textContent = text || 'Done';
    doneTimer = setTimeout(hide, 2800);
  }

  /**
   * Stay for `ms` more. News from the agent normally comes long before that; when none came (this
   * page may have slept through it) the extension is asked whether the agent is still at work.
   */
  function stay(ms) {
    clearTimeout(hideTimer);
    const mine = ++stays;
    hideTimer = setTimeout(async () => {
      let left = 0;
      try {
        left = (await chrome.runtime.sendMessage({ type: 'overlay-ttl' }))?.left || 0;
      } catch {
        /* the extension is gone (updated, switched off): nothing is at work then */
      }
      if (mine !== stays) return; // news came in the meantime
      if (left > 0) stay(left);
      else finish(doneText);
    }, (ms || 45000) + 6000);
  }

  const move = (x, y) => `translate3d(${Math.round(x * 10) / 10}px, ${Math.round(y * 10) / 10}px, 0)`;

  /** Where the pointer is right now, also in the middle of a move. */
  function where() {
    if (!flight) return at;
    const m = new DOMMatrixReadOnly(getComputedStyle(el.cursor).transform);
    return { x: m.m41, y: m.m42 };
  }

  /** A hand does not move in a straight line: a slight arc from here to there. */
  function arc(from, to) {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const dist = Math.hypot(dx, dy) || 1;
    const bend = Math.min(70, dist * 0.2) * (dx >= 0 ? -1 : 1);
    const cx = from.x + dx / 2 - (dy / dist) * bend;
    const cy = from.y + dy / 2 + (dx / dist) * bend;
    const frames = [];
    for (let i = 0; i <= 20; i++) {
      const t = i / 20;
      const a = (1 - t) * (1 - t);
      const b = 2 * (1 - t) * t;
      const c = t * t;
      frames.push({ transform: move(a * from.x + b * cx + c * to.x, a * from.y + b * cy + c * to.y) });
    }
    return frames;
  }

  /** Send the pointer to a point; returns how long it travels (ms). */
  function travel(target, { click, hold }) {
    const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const to = { x: Math.min(Math.max(target.x, 2), innerWidth - 2), y: Math.min(Math.max(target.y, 2), innerHeight - 2) };
    // First appearance: it comes up from the pill.
    const from = at ? where() : { x: innerWidth / 2, y: innerHeight - 56 };
    if (!at) {
      el.cursor.style.transition = 'none';
      el.cursor.style.transform = move(from.x, from.y);
      void el.cursor.offsetWidth;
      el.cursor.style.transition = '';
    }
    const dist = Math.hypot(to.x - from.x, to.y - from.y);
    const ms = calm || dist < 1 ? 0 : Math.round(Math.min(560, Math.max(240, 200 + dist * 0.42)));

    flight?.cancel();
    flight = null;
    at = to;
    el.cursor.style.transform = move(to.x, to.y);
    el.cursor.classList.add('placed');
    el.cursor.classList.remove('quiet');
    el.cursor.classList.toggle('held', !!hold);
    el.cursor.classList.toggle('left', to.x > innerWidth - 215);
    el.cursor.classList.toggle('up', to.y > innerHeight - 48);
    root.classList.toggle('high', to.y > innerHeight - 78 && Math.abs(to.x - innerWidth / 2) < el.pill.offsetWidth / 2 + 30);
    if (ms) {
      const mine = el.cursor.animate(arc(from, to), { duration: ms, easing: 'cubic-bezier(0.45, 0, 0.15, 1)' });
      flight = mine;
      mine.onfinish = mine.oncancel = () => {
        if (flight === mine) flight = null;
      };
    }

    const move_ = ++moves;
    clearTimeout(tagTimer);
    // The name is in the way of what the pointer points at: it steps back once the pointer rests.
    tagTimer = setTimeout(() => el.cursor.classList.add('quiet'), ms + 2200);
    if (click) {
      setTimeout(() => {
        if (move_ !== moves || !root.classList.contains('on')) return;
        el.cursor.classList.remove('press');
        void el.cursor.offsetWidth;
        el.cursor.classList.add('press');
        for (const cls of ['dot', 'ring']) {
          const r = div(cls);
          r.style.setProperty('--at', move(to.x, to.y));
          r.addEventListener('animationend', () => r.remove());
          root.insertBefore(r, el.cursor);
        }
      }, ms);
    }
    return ms;
  }

  function show(msg) {
    if (!host) build();
    if (!host.isConnected) (document.documentElement || document.body)?.append(host);
    sessionId = msg.sessionId;
    const label = msg.label || 'Agent';
    el.label.textContent = label;
    el.tag.textContent = label;
    if (msg.action !== undefined) el.action.textContent = msg.action || '';
    el.stop.textContent = msg.text?.stop || 'Stop';
    doneText = msg.text?.done || doneText;
    clearTimeout(doneTimer);
    root.classList.remove('done');
    root.classList.add('on');
    root.classList.toggle('busy', !!msg.busy);
    // On a new page the pointer is where it was on the last one.
    if (!at && msg.from) {
      at = { x: msg.from.x, y: msg.from.y };
      el.cursor.style.transform = move(at.x, at.y);
      el.cursor.classList.add('placed', 'quiet');
    }

    if (msg.box) {
      const b = msg.box;
      el.box.style.transform = move(b.x - 3, b.y - 3);
      el.box.style.width = `${Math.round(b.w + 6)}px`;
      el.box.style.height = `${Math.round(b.h + 6)}px`;
      el.box.classList.add('show');
      clearTimeout(boxTimer);
      boxTimer = setTimeout(() => el.box.classList.remove('show'), 1400);
    }
    const ms = msg.cursor ? travel(msg.cursor, msg) : 0;
    if (!msg.hold) el.cursor.classList.remove('held');

    stay(msg.ttl);
    return ms;
  }

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (msg?.t3bu !== 'overlay') return false;
    let travelMs = 0;
    if (msg.op === 'show') {
      travelMs = show(msg);
    } else if (msg.op === 'idle') {
      // Between two steps: the pill may be clicked again and says that the agent is thinking.
      root?.classList.remove('busy');
      if (root && msg.action && !root.classList.contains('done')) el.action.textContent = msg.action;
    } else if (msg.op === 'alive') {
      if (root?.classList.contains('on') && !root.classList.contains('done')) stay(msg.ttl);
    } else if (msg.op === 'done') {
      finish(msg.text?.done);
    } else if (msg.op === 'veil') {
      // Out of the picture for a screenshot, and back as if nothing happened.
      if (host) host.style.visibility = msg.on ? 'hidden' : '';
    } else if (msg.op === 'hide') {
      hide();
    }
    reply({ ok: true, travel: travelMs, on: !!root?.classList.contains('on') });
    return false;
  });
})();
