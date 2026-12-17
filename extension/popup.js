// Popup: is it connected, who is waiting for a decision, what may agents do, who is working.

import { ago, fill, localize, rich, send, t } from './i18n.js';

const $ = (id) => document.getElementById(id);
const INSTALL = 'curl -fsSL https://raw.githubusercontent.com/edgar-kessler/t3-browser-use/main/install.sh | sh';

localize();

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function press(group, value) {
  for (const b of group.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.value === value));
}

function renderStatus(s) {
  const { link, settings } = s;
  const map = {
    connected: ['ok', 'stConnected', ''],
    waiting: ['', 'stWaiting', 'dWaiting'],
    connecting: ['', 'stConnecting', ''],
    replaced: ['warn', 'stReplaced', 'dReplaced'],
    no_host: ['bad', 'stSetup', 'dNoHost'],
    forbidden: ['bad', 'stSetup', 'dForbidden'],
    bad_token: ['bad', 'stSetup', 'dBadToken'],
    error: ['bad', 'stSetup', ''],
    offline: ['', 'stWaiting', 'dWaiting'],
    no_token: ['bad', 'stSetup', 'dBadToken'],
  };
  let [cls, label, detail] = map[link.state] || map.waiting;
  if (settings.paused) [cls, label] = ['warn', 'stPaused'];
  $('dot').className = `dot ${cls}`;
  $('state').textContent = t(label);
  $('state').dataset.state = settings.paused ? 'paused' : link.state;

  const text = detail ? t(detail) : link.state === 'error' ? link.native.detail : '';
  $('detail').hidden = !text;
  rich($('detail-text'), text);
  const cmd = link.state === 'no_host' ? INSTALL : link.state === 'forbidden' ? `t3-browser-use setup --extension-id ${link.extensionId}` : '';
  $('detail-cmd').hidden = !cmd;
  $('detail-cmd').textContent = cmd;
  const action = $('detail-action');
  action.hidden = !['replaced', 'no_host', 'forbidden'].includes(link.state);
  action.textContent = t(link.state === 'replaced' ? 'optUseThis' : 'optReconnect');

  $('paused').hidden = !settings.paused;
  $('pause-all').hidden = settings.paused;
}

function renderAsks(s) {
  $('asks').hidden = !s.pending.length;
  $('ask-list').replaceChildren(
    ...s.pending.map((p) => {
      const line = el('div');
      const who = p.labels.length > 1 ? `${p.labels[0]} +${p.labels.length - 1}` : p.labels[0] || 'Agent';
      fill(line, p.need === 'full' ? 'askAct' : 'askRead', [who, p.site]);
      const button = (level, key, cls = '') => {
        const b = el('button', { className: `btn wide ${cls}`, textContent: t(key), onclick: () => send({ type: 'decide', site: p.site, level }).then(refresh) });
        b.dataset.level = level;
        return b;
      };
      const card = el(
        'div',
        { className: 'card ask' },
        line,
        el('div', { className: 'row' }, button('block', 'btnBlock'), button('read', 'btnRead'), button('full', 'btnFull', 'primary')),
      );
      card.dataset.site = p.site;
      return card;
    }),
  );
}

function renderAccess(s) {
  press($('mode'), s.settings.defaultAccess);
  $('mode-hint').textContent = t({ ask: 'modeAskHint', read: 'modeReadHint', full: 'modeFullHint' }[s.settings.defaultAccess]);
  $('site').hidden = !s.activeSite;
  if (s.activeSite) {
    // Show the rule that applies; a rule of a parent domain is edited under its own name.
    const site = s.activeSite.from === 'rule' ? s.activeSite.rule : s.activeSite.site;
    $('site-name').textContent = site;
    $('site-name').title = site;
    $('site-level').dataset.site = site;
    press($('site-level'), s.activeSite.from === 'rule' ? s.activeSite.level : '');
  }
}

function renderAgents(s) {
  $('agents').hidden = !s.sessions.length;
  $('agents-empty').hidden = !!s.sessions.length;
  $('agents').replaceChildren(
    ...s.sessions.map((a) => {
      const tabs = a.tabs === 0 ? t('agentNoTabs') : a.tabs === 1 ? t('agentTab1') : t('agentTabsN', [String(a.tabs)]);
      const sub = [a.paused ? t('agentPaused') : '', tabs, a.lastSite, a.lastSeen ? ago(a.lastSeen) : ''].filter(Boolean).join(' · ');
      const live = !a.paused && Date.now() - a.lastSeen < 20_000;
      const toggle = el('button', {
        className: 'btn sm',
        textContent: t(a.paused ? 'btnResume' : 'btnPause'),
        onclick: () => send({ type: 'pause', sessionId: a.id, paused: !a.paused }).then(refresh),
      });
      toggle.dataset.action = a.paused ? 'resume' : 'pause';
      const row = el(
        'div',
        { className: 'agent' },
        el('span', { className: `dot ${a.paused ? 'warn' : live ? 'live' : ''}` }),
        el('div', { className: 'grow' }, el('div', { className: 'ellipsis', textContent: a.label, title: a.label, style: 'font-weight: 500' }), el('div', { className: 'small muted ellipsis', textContent: sub })),
        a.tabs ? el('button', { className: 'btn sm ghost', textContent: t('btnShow'), onclick: () => send({ type: 'show-session', sessionId: a.id }) }) : '',
        toggle,
      );
      row.dataset.label = a.label;
      return row;
    }),
  );
}

async function refresh() {
  const s = await send({ type: 'ui-state' });
  if (!s || s.error) return;
  renderStatus(s);
  renderAsks(s);
  renderAccess(s);
  renderAgents(s);
  // From now on a change of choice is shown as one (the thumb slides).
  requestAnimationFrame(() => document.body.classList.add('ready'));
}

$('mode').onclick = (ev) => {
  const value = ev.target.closest('button')?.dataset.value;
  if (value) send({ type: 'set-default', value }).then(refresh);
};
$('site-level').onclick = (ev) => {
  const b = ev.target.closest('button');
  if (b) send({ type: 'set-site', site: $('site-level').dataset.site, level: b.dataset.value || null }).then(refresh);
};
$('detail-action').onclick = () => send({ type: 'reconnect' }).then(() => setTimeout(refresh, 500));
$('pause-all').onclick = () => send({ type: 'pause-all', paused: true }).then(refresh);
$('resume-all').onclick = () => send({ type: 'pause-all', paused: false }).then(refresh);
$('settings').onclick = () => chrome.runtime.openOptionsPage();

chrome.runtime.onMessage.addListener((m) => {
  if (m?.type === 'changed') refresh();
});
refresh();
