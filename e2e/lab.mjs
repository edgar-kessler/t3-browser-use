// A throwaway Chrome with the extension and one agent connection, to try things out by hand:
//
//   node e2e/lab.mjs --chrome "<path to Chrome for Testing>" [--port 4777]   start (keeps running)
//   node e2e/lab.mjs call act '{"steps":[{"click":"Save"}]}' [--port 4777]   one tool call
//   node e2e/lab.mjs call allow 'example.com=full'     a rule: full, read or block ("*=full": all)
//   node e2e/lab.mjs call tools | stop
//
// Pictures are written to files and named in the answer. Never your own Chrome; headless.

import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, fallback) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback);
const port = Number(arg('--port', 4777));

if (process.argv[2] === 'call') {
  const res = await fetch(`http://127.0.0.1:${port}/${process.argv[3]}`, { method: 'POST', body: process.argv[4]?.startsWith('--') ? '' : process.argv[4] || '' });
  process.stdout.write(await res.text());
  process.exit(0);
}

const chrome = arg('--chrome', process.env.T3_BROWSER_USE_E2E_CHROME);
const bin = join(root, 'server/target/debug/t3-browser-use');
if (!chrome || !existsSync(chrome) || !existsSync(bin)) {
  console.error('Needs --chrome <Chrome for Testing> and a built server (cargo build in server/).');
  process.exit(2);
}
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 't3bu-lab-')));
const extId = 'okfajkmmgbfbjhcogcghflommladllcf';
const env = { ...process.env, T3_BROWSER_USE_HOME: join(tmp, 'home'), T3_BROWSER_USE_PORT: String(port + 1000), T3_BROWSER_USE_LABEL: arg('--label', 'Lab') };
delete env.T3CODE_THREAD_ID;
execFileSync(bin, ['token'], { env });
const wrapper = join(tmp, 'host.sh');
writeFileSync(wrapper, `#!/bin/sh\nexport T3_BROWSER_USE_HOME='${env.T3_BROWSER_USE_HOME}'\nexport T3_BROWSER_USE_PORT='${env.T3_BROWSER_USE_PORT}'\nexec '${bin}' "$@"\n`);
chmodSync(wrapper, 0o755);
const profile = join(tmp, 'profile');
mkdirSync(join(profile, 'NativeMessagingHosts'), { recursive: true });
writeFileSync(
  join(profile, 'NativeMessagingHosts', 'dev.t3_browser_use.host.json'),
  JSON.stringify({ name: 'dev.t3_browser_use.host', description: 'lab', path: wrapper, type: 'stdio', allowed_origins: [`chrome-extension://${extId}/`] }),
);
// The extension from a copy: work on the source does not reach into a running lab.
execFileSync('cp', ['-R', join(root, 'extension'), join(tmp, 'extension')]);
const browser = spawn(
  chrome,
  [
    '--headless=new', `--user-data-dir=${profile}`, `--load-extension=${join(tmp, 'extension')}`, `--disable-extensions-except=${join(tmp, 'extension')}`,
    '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', '--window-size=1280,900', `--lang=${arg('--lang', 'en-US')}`, 'about:blank',
  ],
  { stdio: 'ignore' },
);
const mcp = spawn(bin, ['mcp'], { env, stdio: ['pipe', 'pipe', 'ignore'] });
const waiting = new Map();
let next = 1;
createInterface({ input: mcp.stdout }).on('line', (l) => {
  const m = JSON.parse(l);
  waiting.get(m.id)?.(m);
  waiting.delete(m.id);
});
const rpc = (method, params) =>
  new Promise((res) => {
    waiting.set(next, res);
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: next++, method, params }) + '\n');
  });
await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'lab', version: '1' } });

const stop = () => {
  browser.kill();
  mcp.kill();
  setTimeout(() => {
    rmSync(tmp, { recursive: true, force: true });
    process.exit(0);
  }, 500);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

/** Set a rule the way a person does it in the extension's own page. */
async function allow(rule) {
  const [site, level] = rule.trim().split('=');
  const [devPort] = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n');
  const t = await (await fetch(`http://127.0.0.1:${devPort}/json/new?chrome-extension://${extId}/options.html`, { method: 'PUT' })).json();
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  await new Promise((r) => setTimeout(r, 400));
  const msg = site === '*' ? { type: 'set-default', value: level } : { type: 'set-site', site, level };
  const reply = new Promise((r) => (ws.onmessage = (e) => r(e.data)));
  ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: `chrome.runtime.sendMessage(${JSON.stringify(msg)}).then(JSON.stringify)`, awaitPromise: true } }));
  await reply;
  ws.close();
  await fetch(`http://127.0.0.1:${devPort}/json/close/${t.id}`);
  return `${site}: ${level}\n`;
}

let shots = 0;
createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  const name = req.url.slice(1);
  try {
    if (name === 'stop') {
      res.end('bye\n');
      return stop();
    }
    if (name === 'allow') return res.end(await allow(body));
    if (name === 'tools') return res.end(JSON.stringify((await rpc('tools/list', {})).result.tools, null, 1));
    const started = Date.now();
    const r = await rpc('tools/call', { name, arguments: body ? JSON.parse(body) : {} });
    const parts = (r.result?.content || []).map((c) => {
      if (c.type === 'text') return c.text;
      const file = join(tmp, `shot-${++shots}.${c.mimeType.split('/')[1]}`);
      writeFileSync(file, Buffer.from(c.data, 'base64'));
      return `[picture: ${file}]`;
    });
    if (r.error) parts.push(`RPC error: ${r.error.message}`);
    const text = parts.join('\n');
    res.end(`${r.result?.isError ? '[isError] ' : ''}${text}\n[${Date.now() - started} ms, ${text.length} characters]\n`);
  } catch (e) {
    res.end(`lab: ${e.message}\n`);
  }
}).listen(port, '127.0.0.1', () => console.log(`lab on http://127.0.0.1:${port}, files in ${tmp}`));
