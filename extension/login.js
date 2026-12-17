// Signing in with an account saved in Chrome. Extensions cannot read saved passwords, and this
// does not try to: when a page opens with a name already in its name field, Chrome itself fills in
// the password saved for that name. So the page is opened once more with the name in place, in the
// background. Or the user chooses in Chrome's own list, for which the tab comes to the front.

import { cdp, hideBodies, sleep } from './cdp.js';
import { pressKey } from './keys.js';
import { bringBack, rememberFront } from './links.js';
import { page, waitLoad } from './pages.js';

const asked = new Set(); // tabs where the user is choosing (the last call ended before they did)
chrome.tabs.onRemoved.addListener((id) => asked.delete(id));

const until = async (fn, ms) => {
  for (const end = Date.now() + ms; ; await sleep(120)) {
    const v = await fn();
    if (v || Date.now() > end) return v;
  }
};

/** Bring the tab to the front; returns what puts everything back. */
async function toFront(tab) {
  const [before] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
  const group = tab.groupId > 0 ? await chrome.tabGroups.get(tab.groupId).catch(() => null) : null;
  await rememberFront();
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
  await sleep(350);
  return async () => {
    const now = await chrome.tabs.get(tab.id).catch(() => null);
    if (before && before.id !== tab.id && now?.active) await chrome.tabs.update(before.id, { active: true }).catch(() => {});
    if (group?.collapsed) await chrome.tabGroups.update(group.id, { collapsed: true }).catch(() => {});
    bringBack();
  };
}

/** Puts the name into its field as soon as the page has it, before Chrome looks at the form. */
const prefill = (origin, key, account) => `(() => {
  if (self !== top || location.origin !== ${JSON.stringify(origin)}) return;
  const key = ${JSON.stringify(key)}, set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  const go = () => {
    const el = [...document.querySelectorAll('input')].find((e) => e.name === key.name && e.type === key.type && e.autocomplete === key.autocomplete);
    if (!el) return;
    watch.disconnect();
    set.call(el, ${JSON.stringify(account)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const watch = new MutationObserver(go);
  watch.observe(document, { childList: true, subtree: true });
})()`;

/**
 * `account`: the whole name to sign in with; without it the user chooses in Chrome.
 * `click(ref)` clicks like the agent does, `choosing()` tells the user on the page what to do.
 */
export async function login(tab, { account = '', timeoutMs, click, choosing }) {
  const end = Date.now() + timeoutMs - 5000;
  const left = (most = Infinity) => Math.min(most, Math.max(0, end - Date.now()));
  const look = () => page(tab.id, 'loginFields').catch(() => null); // (null: the page is changing)
  const form = (ms) => until(async () => { const x = await look(); return x && (x.user || x.pass) ? x : null; }, left(ms));
  // Filled in: the name (when the page asks for it) and the password (when it does).
  const filled = (x) => !!x && (!x.user || !!x.user.value) && (!x.pass || x.pass.filled) && !!(x.user || x.pass);
  const right = (x) => filled(x) && x.user?.value.toLowerCase() === account.toLowerCase();

  let f = await form(4000);
  if (!f) throw new Error('There is no sign-in form on this page. Open the sign-in page first. (If the form is in a frame, the user has to sign in.)');
  const { url } = await chrome.tabs.get(tab.id);
  const moved = async () => (await chrome.tabs.get(tab.id).catch(() => null))?.url !== url;
  const clear = async () => {
    for (const x of [f.pass, f.user].filter(Boolean)) {
      await page(tab.id, 'focusField', { ref: x.ref });
      await pressKey(tab.id, 'Delete');
    }
  };
  const write = async () => {
    await page(tab.id, 'focusField', { ref: f.user.ref });
    await cdp(tab.id, 'Input.insertText', { text: account });
  };
  const choosingNow = asked.delete(tab.id);

  if (account) {
    if (!f.user) throw new Error('This page asks for a password without saying for whom. Use {"login":true}: the user fills it in.');
    if (f.pass) {
      // A page sees what Chrome filled in only after a click. Maybe it is this account already.
      await click(f.user.ref);
      await sleep(250);
      f = (await look()) || f;
      if (!right(f)) {
        const { identifier } = await cdp(tab.id, 'Page.addScriptToEvaluateOnNewDocument', { source: prefill(new URL(url).origin, f.user.key, account), worldName: 't3bu-login' });
        try {
          // (Not a reload where possible: that would send a form again.)
          await (url.includes('#') ? chrome.tabs.reload(tab.id) : chrome.tabs.update(tab.id, { url }));
          await sleep(300);
          await waitLoad(tab.id, left(15_000));
          f = await form(8000);
        } finally {
          await cdp(tab.id, 'Page.removeScriptToEvaluateOnNewDocument', { identifier }).catch(() => {});
        }
        if (!f?.user) throw new Error('The sign-in form was gone after opening the page again. Use {"login":true}: the user chooses in Chrome.');
        if (f.pass) {
          await click(f.user.ref);
          const got = await until(async () => { const x = await look(); return right(x) ? x : null; }, left(4000));
          if (!got) {
            await clear().catch(() => {});
            throw new Error(`Chrome filled in no password for ${JSON.stringify(account)} here. Is it the whole name, as saved? Or use {"login":true}: the user chooses in Chrome's list.`);
          }
          f = got;
        }
      }
    }
    // Typed for real as well: some pages notice only that.
    await write();
    f = (await look()) || f;
    if (f.pass && !f.pass.filled) throw new Error('The page emptied the password field. Use {"login":true}: the user signs in.');
  } else if (!(choosingNow && filled(f))) {
    const back = await toFront(tab);
    let keep = false;
    try {
      // Both empty: what is in there afterwards is the chosen account, not the one Chrome put in first.
      await click((f.user || f.pass).ref);
      await sleep(200);
      await clear();
      await click((f.user || f.pass).ref);
      await choosing();
      const got = await until(async () => ((await moved()) ? 'moved' : await look().then((x) => (filled(x) && (x.user || x.pass).auto ? x : null))), left());
      if (got === 'moved') return { text: 'The user signed in by themselves.' };
      if (!got) {
        asked.add(tab.id);
        keep = true;
        return { text: 'Waiting for the user: the sign-in page is in front in Chrome. Ask them to choose an account there (or to sign in), then call {"login":true} again.', waiting: true };
      }
      f = got;
    } finally {
      if (!keep) await back();
    }
  }

  const who = f.user?.value || account;
  const send = async (x) => {
    hideBodies(tab.id); // the password goes out with the next requests
    if (x.go) await click(x.go);
    else await pressKey(tab.id, 'Enter');
  };
  const asksBoth = !!f.pass;
  await send(f);
  // Some ask for the name first and for the password on the next page.
  if (!asksBoth) {
    f = await until(async () => { const x = await look(); return x?.pass ? x : null; }, left(10_000));
    if (!f) return { text: `Filled in ${who} and sent it. No password field came: look at the page.` };
    await click(f.pass.ref);
    f = await until(async () => { const x = await look(); return x?.pass?.filled ? x : null; }, left(2000));
    if (!f) return { text: `Filled in ${who}. Chrome filled in no password on the next page: use {"login":true}, the user does it there.` };
    await send(f);
  }
  const still = !(await until(async () => (await moved()) || !(await look().then((x) => !x || x.pass)), left(5000)));
  return { text: `Filled in the saved account${who ? ` ${who}` : ''} and sent the form.${still ? ' The sign-in form is still there: look for an error or a second step.' : ''}` };
}
