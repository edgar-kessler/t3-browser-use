// Keys and shortcuts ("Enter", "Meta+A", "Control+Shift+K") as real key events.

import { cdp, tryCdp } from './cdp.js';

const KEYS = {
  Enter: [13, 'Enter', '\r'], Tab: [9, 'Tab'], Escape: [27, 'Escape'], Backspace: [8, 'Backspace'],
  Delete: [46, 'Delete'], Insert: [45, 'Insert'], Home: [36, 'Home'], End: [35, 'End'],
  PageUp: [33, 'PageUp'], PageDown: [34, 'PageDown'], ArrowUp: [38, 'ArrowUp'], ArrowDown: [40, 'ArrowDown'],
  ArrowLeft: [37, 'ArrowLeft'], ArrowRight: [39, 'ArrowRight'], Space: [32, 'Space', ' '], ' ': [32, 'Space', ' '],
};
const ALIASES = { esc: 'Escape', return: 'Enter', del: 'Delete', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', space: 'Space', pgup: 'PageUp', pgdn: 'PageDown' };
const MODS = { alt: 1, option: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, command: 4, shift: 8 };
const EDIT_COMMANDS = { a: 'selectAll', c: 'copy', x: 'cut', v: 'paste', z: 'undo', y: 'redo' };

export function parseKey(spec) {
  const parts = String(spec).split('+');
  // "Control++" → the key "+"
  if (parts.length > 1 && parts[parts.length - 1] === '' && parts[parts.length - 2] === '') parts.splice(-2, 2, '+');
  let modifiers = 0;
  for (const m of parts.slice(0, -1)) {
    const bit = MODS[m.trim().toLowerCase()];
    if (!bit) throw new Error(`Unknown modifier ${JSON.stringify(m)}. Use Alt, Control, Meta or Shift.`);
    modifiers |= bit;
  }
  let k = parts[parts.length - 1];
  if (!modifiers && /^[A-Z]$/.test(k)) modifiers = MODS.shift; // "A" alone is meant as the capital
  if (k.length > 1) k = ALIASES[k.toLowerCase()] || k;
  let def;
  if (KEYS[k]) {
    const [keyCode, code, text] = KEYS[k];
    def = { key: k === 'Space' ? ' ' : k, code, keyCode, text };
  } else if (/^F([1-9]|1[0-2])$/.test(k)) {
    def = { key: k, code: k, keyCode: 111 + Number(k.slice(1)) };
  } else if ([...k].length === 1) {
    const shifted = modifiers & 8;
    const ch = /[a-z]/i.test(k) ? (shifted ? k.toUpperCase() : k.toLowerCase()) : k;
    const upper = k.toUpperCase();
    const code = /[a-z]/i.test(k) ? `Key${upper}` : /[0-9]/.test(k) ? `Digit${k}` : '';
    def = { key: ch, code, keyCode: /[a-z0-9]/i.test(k) ? upper.charCodeAt(0) : 0, text: ch };
  } else {
    throw new Error(`Unknown key ${JSON.stringify(k)}.`);
  }
  if (modifiers & 7) def.text = undefined; // shortcuts type no text
  def.modifiers = modifiers;
  const cmd = EDIT_COMMANDS[def.key.toLowerCase()];
  if (cmd && modifiers & 6) def.commands = [modifiers & 8 && def.key.toLowerCase() === 'z' ? 'redo' : cmd];
  return def;
}

/** Press a key in a tab; `fallback(def)` is used when the debugger is not available. */
export async function pressKey(tabId, spec, fallback) {
  const d = parseKey(spec);
  if (await tryCdp(tabId)) {
    const base = { modifiers: d.modifiers, key: d.key, code: d.code, windowsVirtualKeyCode: d.keyCode, nativeVirtualKeyCode: d.keyCode };
    await cdp(tabId, 'Input.dispatchKeyEvent', {
      ...base,
      type: d.text ? 'keyDown' : 'rawKeyDown',
      text: d.text,
      unmodifiedText: d.text,
      commands: d.commands,
    });
    await cdp(tabId, 'Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
  } else {
    await fallback(d);
  }
  return d;
}
