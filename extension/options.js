// Options page: what agents may do (default and per website), where they work, and the
// manual pairing for agents on another computer.

import { localize, rich, send, t } from './i18n.js';

const $ = (id) => document.getElementById(id);
const INSTALL = 'curl -fsSL https://raw.githubusercontent.com/edgar-kessler/t3-browser-use/main/install.sh | sh';

localize();

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

let manualTouched = false;

function renderStatus({ link, settings }) {
  const map = {
    connected: ['ok', 'stConnected', ''],
    waiting: ['', 'stWaiting', ''],
    connecting: ['', 'stConnecting', ''],
    replaced: ['warn', 'stReplaced', 'dReplaced'],
    no_host: ['bad', 'stSetup', 'dNoHost'],
    forbidden: ['bad', 'stSetup', 'dForbidden'],
    bad_token: ['bad', 'stSetup', 'dBadToken'],
    error: ['bad', 'stSetup', ''],
    offline: ['', 'stWaiting', ''],
    no_token: ['bad', 'stSetup', 'dBadToken'],
  };
  let [cls, label, detail] = map[link.state] || map.waiting;
  if (settings.paused) [cls, label] = ['warn', 'stPaused'];
  $('dot').className = `dot ${cls}`;
  $('state').textContent = t(label);
  const text = detail ? t(detail) : link.state === 'error' ? link.native.detail : '';
  $('connection').hidden = !text;
  rich($('detail-text'), text);
  const cmd = link.state === 'no_host' ? INSTALL : link.state === 'forbidden' ? `t3-browser-use setup --extension-id ${link.extensionId}` : '';
  $('detail-cmd').hidden = !cmd;
  $('detail-cmd').textContent = cmd;
  $('detail-action').textContent = t(link.state === 'replaced' ? 'optUseThis' : 'optReconnect');

  const m = link.manual;
  const key = { off: '', no_token: 'mNoToken', connecting: 'stConnecting', offline: 'mOffline', connected: 'mConnected', bad_token: 'mBadToken', replaced: 'mReplaced' }[m.state];
  $('manual-state').textContent = key ? t(key, [String(m.port)]) : '';
  // Only the program knows; without it (or with an old one) there is nothing to switch.
  $('auto-update-row').hidden = link.native.autoUpdate === null;
  $('auto-update').checked = !!link.native.autoUpdate;
  $('about').textContent = `${t('aboutVersion', [link.version])} · ${link.browser} · ID ${link.extensionId}`;
}

function ruleRow(site) {
  const seg = el('div', { className: 'seg sm levels', role: 'group' });
  for (const [value, key] of [['block', 'lvlBlock'], ['read', 'lvlRead'], ['full', 'lvlFull']]) {
    const b = el('button', { textContent: t(key), onclick: () => send({ type: 'set-site', site, level: value }).then(refresh) });
    b.dataset.value = value;
    seg.append(b);
  }
  const row = el(
    'div',
    { className: 'rule' },
    el('span', { className: 'grow ellipsis mono', textContent: site, title: site }),
    seg,
    el('button', { className: 'btn sm ghost', textContent: t('optRemove'), onclick: () => send({ type: 'set-site', site, level: null }).then(refresh) }),
  );
  row.dataset.site = site;
  return row;
}

function renderRules({ settings }) {
  const sites = Object.keys(settings.sites).sort();
  $('rules-empty').hidden = !!sites.length;
  // Rows stay as they are while the list of websites does, so that a change of level is a
  // thumb sliding over, not a row drawn anew.
  const shown = [...$('rules').children].map((row) => row.dataset.site);
  if (shown.length !== sites.length || shown.some((site, i) => site !== sites[i])) $('rules').replaceChildren(...sites.map(ruleRow));
  for (const row of $('rules').children) {
    const level = settings.sites[row.dataset.site];
    row.dataset.level = level;
    for (const b of row.querySelectorAll('.seg button')) b.setAttribute('aria-pressed', String(b.dataset.value === level));
  }
}

function renderChoices({ settings }) {
  for (const r of document.querySelectorAll('input[name="mode"]')) r.checked = r.value === settings.defaultAccess;
  for (const r of document.querySelectorAll('input[name="workspace"]')) r.checked = r.value === settings.workspace;
  $('indicator').checked = settings.indicator;
  $('notify').checked = settings.notify;
  if (!manualTouched) {
    $('manual-enabled').checked = settings.manual.enabled;
    $('manual-fields').hidden = !settings.manual.enabled;
    $('manual-port').value = settings.manual.port;
    $('manual-token').value = settings.manual.token;
  }
}

async function refresh() {
  const s = await send({ type: 'ui-state' });
  if (!s || s.error) return;
  renderStatus(s);
  renderRules(s);
  renderChoices(s);
  requestAnimationFrame(() => document.body.classList.add('ready'));
}

$('mode').onchange = (ev) => send({ type: 'set-default', value: ev.target.value }).then(refresh);
$('workspace').onchange = (ev) => send({ type: 'set-option', key: 'workspace', value: ev.target.value }).then(refresh);
$('indicator').onchange = (ev) => send({ type: 'set-option', key: 'indicator', value: ev.target.checked });
$('notify').onchange = (ev) => send({ type: 'set-option', key: 'notify', value: ev.target.checked });
$('auto-update').onchange = (ev) => send({ type: 'set-auto-update', value: ev.target.checked });
$('detail-action').onclick = () => send({ type: 'reconnect' }).then(() => setTimeout(refresh, 500));

$('add').onsubmit = async (ev) => {
  ev.preventDefault();
  const r = await send({ type: 'set-site', site: $('add-site').value, level: $('add-level').value });
  $('add-error').hidden = !r?.error;
  if (!r?.error) $('add-site').value = '';
  refresh();
};

$('manual-enabled').onchange = (ev) => {
  manualTouched = true;
  $('manual-fields').hidden = !ev.target.checked;
  // Switching it off takes effect at once; switching it on needs the token first.
  if (!ev.target.checked) saveManual();
};
$('manual-save').onclick = saveManual;

async function saveManual() {
  const token = $('manual-token').value.trim();
  if ($('manual-enabled').checked && !/^[0-9a-f]{16,128}$/i.test(token)) {
    $('manual-state').textContent = t('optTokenInvalid');
    return;
  }
  await send({ type: 'set-manual', enabled: $('manual-enabled').checked, port: $('manual-port').value, token });
  manualTouched = false;
  $('manual-state').textContent = t('optSaved');
  setTimeout(refresh, 800);
}

chrome.runtime.onMessage.addListener((m) => {
  if (m?.type === 'changed') refresh();
});
refresh();
