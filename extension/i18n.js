// Texts of the popup and the options page come from _locales (English and German).

export const t = (key, subs) => chrome.i18n.getMessage(key, subs) || key;

/** Set a text; parts in `backticks` become code. */
export function rich(el, text) {
  el.textContent = '';
  for (const [i, piece] of String(text).split('`').entries()) {
    if (!piece) continue;
    if (i % 2) {
      const code = document.createElement('code');
      code.textContent = piece;
      el.append(code);
    } else {
      el.append(piece);
    }
  }
}

/** Fill every element that names a text: data-i18n (content), data-i18n-title, data-i18n-placeholder. */
export function localize(root = document) {
  for (const el of root.querySelectorAll('[data-i18n]')) rich(el, t(el.dataset.i18n));
  for (const el of root.querySelectorAll('[data-i18n-title]')) el.title = t(el.dataset.i18nTitle);
  for (const el of root.querySelectorAll('[data-i18n-placeholder]')) el.placeholder = t(el.dataset.i18nPlaceholder);
  document.documentElement.lang = chrome.i18n.getUILanguage();
}

/**
 * Put a text with highlighted parts into an element: "$1 wants to read $2" with the names in
 * bold. The parts are set as text, never as HTML (chat titles and hosts come from outside).
 */
export function fill(el, key, parts) {
  el.textContent = '';
  for (const piece of t(key, parts.map((_, i) => `\u0001${i}\u0001`)).split(/(\u0001\d\u0001)/)) {
    const m = /^\u0001(\d)\u0001$/.exec(piece);
    if (m) {
      const b = document.createElement('b');
      b.textContent = parts[Number(m[1])];
      el.append(b);
    } else if (piece) {
      el.append(piece);
    }
  }
}

/** "2 minutes ago" in the browser's language. */
export function ago(ts) {
  const secs = Math.max(0, Math.round((Date.now() - ts) / 1000));
  const rtf = new Intl.RelativeTimeFormat(chrome.i18n.getUILanguage(), { numeric: 'auto', style: 'short' });
  if (secs < 45) return rtf.format(0, 'second');
  if (secs < 3600) return rtf.format(-Math.round(secs / 60), 'minute');
  if (secs < 86400) return rtf.format(-Math.round(secs / 3600), 'hour');
  return rtf.format(-Math.round(secs / 86400), 'day');
}

export const send = (msg) => chrome.runtime.sendMessage(msg);
