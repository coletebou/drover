// A stand-in for the manager's openclaw.mjs, for the model/effort tests: it runs as a real child process (core/proc.js,
// the clean environment core/openclaw-install.js cliEnv builds), so the tests exercise the argv and env Drover really
// sends. It knows the two calls core/manager-settings.js makes:
//   config set --batch-json '[{"path":"a.b.c","value":v}]' --json   edits $OPENCLAW_CONFIG_PATH, all or nothing, refusing a
//                                                                    model that is not in models.providers or a level that is not one;
//   gateway call sessions.patch --params '{"key":...,"thinkingLevel":...}' --json   POSTs it to the fake gateway named in
//                                                                    <state>/fake-gateway-url (the level the session then holds).
// Every call is appended to <state>/fake-cli.log (argv, and the env names it got, never values).
import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import path from 'node:path';

const state = process.env.OPENCLAW_STATE_DIR;
const argv = process.argv.slice(2);
appendFileSync(path.join(state, 'fake-cli.log'), JSON.stringify({ argv, env: Object.keys(process.env).filter((k) => /^(OPENCLAW_|AWS_|OPENAI_|EXA_)/.test(k)).sort() }) + '\n');
const fail = (message) => { console.log(JSON.stringify({ ok: false, error: { message } })); process.exit(1); };
const flag = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
const failFile = path.join(state, 'fake-cli-fail');
if (existsSync(failFile) && argv.join(' ').includes(readFileSync(failFile, 'utf8').trim())) fail('simulated gateway failure');

if (argv[0] === 'config' && argv[1] === 'set') {
  const batch = JSON.parse(flag('--batch-json') ?? '[]');
  const cfg = JSON.parse(readFileSync(process.env.OPENCLAW_CONFIG_PATH, 'utf8'));
  const refs = Object.entries(cfg.models?.providers ?? {}).flatMap(([p, v]) => (v.models ?? []).map((m) => `${p}/${m.id}`));
  const LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'adaptive', 'max', 'ultra'];
  const next = structuredClone(cfg);
  for (const { path: p, value } of batch) {
    if (p === 'agents.defaults.model.primary' && !refs.includes(value)) fail(`Config invalid: agents.defaults.model.primary: unknown model ${value}. No settings were saved.`);
    if (p === 'agents.defaults.thinkingDefault' && !LEVELS.includes(value)) fail(`Config invalid: agents.defaults.thinkingDefault: ${value}. No settings were saved.`);
    if (!/^agents\.defaults\.(model\.primary|thinkingDefault)$/.test(p)) fail(`unexpected path ${p}`);
    let o = next; const keys = p.split('.');
    for (const k of keys.slice(0, -1)) o = o[k] ??= {};
    o[keys.at(-1)] = value;
  }
  writeFileSync(process.env.OPENCLAW_CONFIG_PATH, JSON.stringify(next, null, 2) + '\n');
  console.log(JSON.stringify({ ok: true, changed: batch.map((b) => b.path) }));
} else if (argv[0] === 'gateway' && argv[1] === 'call' && argv[2] === 'sessions.patch') {
  if (!process.env.OPENCLAW_GATEWAY_TOKEN) fail('gateway token missing');
  const url = readFileSync(path.join(state, 'fake-gateway-url'), 'utf8').trim();
  const res = await fetch(`${url}/__patch`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.OPENCLAW_GATEWAY_TOKEN}` }, body: flag('--params') });
  const j = await res.json();
  if (!res.ok) fail(j?.error?.message ?? `gateway ${res.status}`);
  console.log(JSON.stringify(j));
} else fail(`fake openclaw: unsupported ${argv.join(' ')}`);
