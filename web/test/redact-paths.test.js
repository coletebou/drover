// A path is not a secret. The long-run rule of core/redact.js reads / as a token character (base64 has it), so a path
// with 32 characters between two dots and a digit anywhere (a worktree named after a short commit) went whole. The
// path must stay readable while a secret in it, or next to it, still goes. Every "secret" here is made up at runtime.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redactSecrets, redactArgv, redactCommand, redactEnvText } from '../core/redact.js';

const MODES = [{}, { hexSafe: true }];
const HEX40 = 'deadbeef00'.repeat(4);
const HEX32 = 'deadbeef'.repeat(3) + '00000000';
const UUID = ['b71e3f00', '1a11', '4b22', '8c33', '4d4d4d4d4d4d'].join('-');
const MIXED = 'Xy9Kq2Zw'.repeat(5);             // one long base64-like segment
const SLASHED = ['wJaLrXuT0', 'K7mDeNg', 'bPxRfIcY'].join('/') + 'FakeFake0Fake';   // base64 with slashes in it

test('a path with a short commit in a folder name stays whole', () => {
  for (const p of [
    '/home/dev/code/proj/.claude/worktrees/fix-b71e3f0/src/x.js',
    '/home/dev/code/proj/worktrees/fix-b71e3f0/src/x.js',
    '/home/dev/code/proj/worktrees/b71e3f0/src/lib/x.js',
    '/home/dev/code/proj/.claude/worktrees/agent-a0b1c2d3e4f5a6b7c/web/core',
    '/home/dev/code/proj/.claude/worktrees/agent-a0c4c731ed60f82b2/web/core/x.js',
    'worktrees/fix-login-redirect-b71e3f0/src/x.js',
    '/tmp/build-b71e3f0/out.log',
  ]) for (const mode of MODES) assert.equal(redactSecrets(p, mode), p, `${p} ${JSON.stringify(mode)}`);
});

test('a path with any other digit in it stays whole in the default mode too', () => {
  for (const p of ['/home/dev/code/project2/src/lib/util/index.js', '/home/dev/code/webapp-3847-rebase-20260107/web',
    '/home/dev/code/project2/native/Sources/MenuBarCore/MyApp/x.swift', '/home/dev/code/project2/infrastructure/notifications/x.js']) {
    for (const mode of MODES) assert.equal(redactSecrets(p, mode), p, p);
  }
});

test('the command and error-text forms keep the path as well', () => {
  const p = '/home/dev/code/proj/worktrees/fix-b71e3f0/src/x.js';
  assert.deepEqual(redactArgv(['node', p]), ['node', p]);
  assert.deepEqual(redactCommand(['node', p]), { argv: ['node', p], hidden: [] });
  assert.equal(redactEnvText(`cannot open ${p}: no such file`), `cannot open ${p}: no such file`);
});

test('a secret next to a path goes, the path stays', () => {
  const p = '/home/dev/code/proj/worktrees/fix-b71e3f0/src/x.js';
  for (const mode of MODES) {
    for (const secret of [HEX40, HEX32, MIXED, SLASHED]) assert.equal(redactSecrets(`${p} ${secret}`, mode), `${p} [redacted]`, secret);
    assert.equal(redactSecrets(`${p} Bearer ${'fake'.repeat(3)}`, mode), `${p} [redacted]`);
    assert.equal(redactSecrets(`cat ${p} --password hunter2`, mode), `cat ${p} --password [redacted]`);
    assert.equal(redactSecrets(`API_KEY=hunter2 ${p}`, mode), `API_KEY=[redacted] ${p}`);
  }
  assert.equal(redactEnvText(`run -e FAKE=hunter2hunter2 --cwd ${p}`), `run -e FAKE=[redacted] --cwd ${p}`);
});

test('a secret inside a path goes: a long hex segment on its own, any other token with the run it is in', () => {
  for (const mode of MODES) {
    assert.equal(redactSecrets(`/home/dev/worktrees/fix-b71e3f0/${HEX40}/x.js`, mode), '/home/dev/worktrees/fix-b71e3f0/[redacted]/x.js');
    assert.equal(redactSecrets(`/home/dev/builds/${HEX32}`, mode), '/home/dev/builds/[redacted]');
    for (const secret of [MIXED, SLASHED, 'Xy9Kq2ZwXy9Kq2Zw']) {
      const out = redactSecrets(`/home/dev/hooks/incoming/${secret}/src`, mode);
      for (const part of secret.split('/')) assert.ok(!out.includes(part), `${secret}: ${out}`);
    }
    // Hex in groups is a key's shape, not a commit's, and so is a bare hex segment longer than a short commit.
    const groups = Array(4).fill('d0e1a2b3').join('-');
    assert.ok(!redactSecrets(`/home/dev/hooks/incoming/${groups}`, mode).includes('d0e1a2b3'));
    assert.ok(!redactSecrets(`/home/dev/hooks/incoming/${'deadbeef00'.repeat(2)}`, mode).includes('deadbeef00'));
  }
  // After a folder that names a credential a short value can be one: such a run goes whole, as before.
  assert.equal(redactSecrets('/home/dev/project/access_key/fake1234/x'), '[redacted]');
  // A session id in a path is judged as it is alone: kept for the search index, redacted by default.
  assert.equal(redactSecrets(`/home/dev/projects/${UUID}.jsonl`, { hexSafe: true }), `/home/dev/projects/${UUID}.jsonl`);
  assert.equal(redactSecrets(`/home/dev/projects/${UUID}.jsonl`), '/home/dev/projects/[redacted].jsonl');
});

test('long tokens that are in no path go as before', () => {
  for (const mode of MODES) for (const secret of [HEX40, HEX32, MIXED, SLASHED, `/${SLASHED}`, `${SLASHED}+/==`]) assert.equal(redactSecrets(secret, mode), '[redacted]', secret);
  assert.equal(redactSecrets('project_1234_importance_triage_mr5678_20260107'), '[redacted]', 'no slash: the strict default');
});

// ---------------------------------------------------------------- what a path must not let through
const P = '/home/dev/code/project/deploy';
const HEX12 = '0123456789' + 'ab';
const HEX16 = 'd3adb33f' + '9c1e4a7b';
const HEX20 = HEX16 + '80f2';
const DIGITS32 = '1234567890'.repeat(3) + '12';
// Every form a text can take on its way out. The error-text and command forms use hexSafe.
const FORMS = {
  default: (t) => redactSecrets(t), hexSafe: (t) => redactSecrets(t, { hexSafe: true }), argv: (t) => redactArgv([t])[0],
  envText: (t) => redactEnvText(t), command: (t) => redactCommand([t]).argv[0],
};
const gone = (text, secret, forms = Object.keys(FORMS)) => { for (const f of forms) assert.ok(!FORMS[f](text).includes(secret), `${f}: ${text} -> ${FORMS[f](text)}`); };

test('hex longer than a short commit is a key, whatever word is before it; only agent-<17 hex> is a folder', () => {
  for (const pre of ['key-', 'api-', 'pk-', 'hook-', 'sig-', 'session-', 'auth-', 'pw-', 'pass-', 'jwt-', 'code-', 'invite-', 'otp-', 'key_', '-', '_', '1-', 'fix-', 'agent-', '']) {
    for (const hex of [HEX16, HEX20]) { gone(`${P}/${pre}${hex}`, hex); gone(`${P}/${pre}${hex}/config`, hex); }
  }
  for (const seg of [`agent-${HEX16}`, `agent-${HEX16}80`, `my-agent-${HEX16}8`, `agent-${HEX16}8-x`, `agent_${HEX16}8`]) gone(`${P}/${seg}`, HEX16);
});

test('after a folder that names a credential a short value goes too, also when a dot is in between', () => {
  for (const word of ['auth', 'key', 'keys', 'session', 'sig', 'pw', 'pass', 'signature', 'cred', 'creds', 'bearer', 'jwt', 'oauth', 'cookie', 'hooks',
    'webhook', 'reset', 'invite', 'otp', 'license', 'token', 'tokens', 'apikey', 'api_key', 'secret', 'password', 'KEY', 'my-auth', 'oauth2', 'key_v']) {
    gone(`${P}/${word}/${HEX12}`, HEX12);
    gone(`${P}/${word}/k-${HEX20}`, HEX20);
    gone(`${P}/${word}/incoming/${HEX12}`, HEX12);
    gone(`${P}/${word}-${HEX12}`, HEX12);
    gone(`${P}/${word}/hunter2`, 'hunter2', ['default', 'argv']);     // hexSafe has always shown a word
  }
  for (const dir of ['secrets.d', 'auth.d', 'my.key']) gone(`/home/dev/${dir}/code/project/deploy/some/${HEX12}`, HEX12);
  // Whole words only.
  for (const word of ['author', 'monkey', 'keyboard', 'passage', 'hookshot', 'significant', 'compass']) {
    for (const f of Object.keys(FORMS)) assert.equal(FORMS[f](`${P}/${word}/fix-b71e3f0`), `${P}/${word}/fix-b71e3f0`, `${f} ${word}`);
  }
  // A blank ends what a word reaches.
  assert.equal(redactSecrets(`the auth key is in ${P}/fix-b71e3f0`), `the auth key is in ${P}/fix-b71e3f0`);
});

test('a long number in a path goes, in one piece or in groups', () => {
  for (const n of [DIGITS32, DIGITS32 + '12345678', DIGITS32 + '12345678901', DIGITS32 + DIGITS32, Array(4).fill('12345678').join('-'),
    '1234567890123456', '12345678901234567890', '1234-5678-9012-3456']) { gone(`${P}/${n}`, n); gone(`${P}/${n}/config`, n); }
});

test('a URL is not a file path: what follows its host is redacted as any long run is', () => {
  const uuidUrl = `https://host.example/api/v1/hooks/incoming/${UUID}`;
  for (const f of Object.keys(FORMS)) assert.equal(FORMS[f](uuidUrl), 'https://host.[redacted]', f);
  gone(`https://host.example/oauth/callback/provider/${HEX12}`, HEX12);
  for (const at of ['https://host.example', 'https://localhost', 'http://localhost:8080', 'ssh://git@host.example', `https://host.example/${'a.'.repeat(400)}b`, 'host.example']) {
    gone(`${at}/dev/project/provider/public/builds/${HEX12}`, HEX12);
    gone(`see <${at}/dev/project/provider/public/builds/${UUID}>`, UUID);
  }
  assert.equal(redactSecrets('https://box-a.example/dev/proj/commit/b71e3f0a1b2c/src/lib/x.js'), 'https://box-a.[redacted].js');
  // The URL ends at a blank: a path after it is one again.
  assert.equal(redactSecrets(`https://host.example/x ${P}/fix-b71e3f0`), `https://host.example/x ${P}/fix-b71e3f0`);
});

test('accepted: a short word-like name or a short commit in a file path is shown, secret or not', () => {
  // Nothing tells these from a folder name (project2, release-2026, b71e3f0). A short commit is 48 bits at most.
  for (const seg of ['hunter2', 'Summer2026-Winter2027', 'b71e3f0', HEX12, `api-${HEX12}`, '20260107041500']) {
    for (const f of Object.keys(FORMS)) assert.equal(FORMS[f](`${P}/${seg}`), `${P}/${seg}`, `${f} ${seg}`);
  }
});

// The long-run rule as it was before paths were told apart: what it hid is the measure.
const before = (text, hexSafe) => {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const word = /^(?:[a-z]+|[A-Z][a-z]+|[A-Z]+)(?:[A-Z][a-z]+)*\d*$|^\d+$/;
  const wordish = (m) => {
    const parts = m.split(/[-_/]+/).filter(Boolean);
    return parts.length >= 3 && !/[+=]/.test(m) && parts.every((p) => p.length <= 20 && word.test(p)) && parts.some((p) => /[a-z]{3,}/i.test(p));
  };
  return text.replace(/[A-Za-z0-9+/=_-]{32,}/g, (m) => (/[A-Za-z]/.test(m) && /\d/.test(m) && !(hexSafe && (uuid.test(m) || wordish(m))) ? '[redacted]' : m));
};
const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const ALPHABETS = {
  hex: '0123456789abcdef', digits: '0123456789', base36: `${LOWER}0123456789`, base32: `${LOWER}234567`,
  base62: `${LOWER}${LOWER.toUpperCase()}0123456789`, base64: `${LOWER}${LOWER.toUpperCase()}0123456789+/`, base64url: `${LOWER}${LOWER.toUpperCase()}0123456789-_`,
};
const PLACES = [(k) => `${P}/${k}`, (k) => `${P}/key-${k}`, (k) => `${P}/fix-${k}`, (k) => `${P}/${k}/config`, (k) => `https://host.example/api/v1/hooks/incoming/${k}`];

// Hex and digits: none, in any position. The other alphabets, measured in the default mode with 20,000 random keys each:
// none in a URL; in a path base64 and base64url show up to 3 keys of 16 characters and about 1 in 100,000 of 20, when
// / - or _ cuts one into pieces that all read as words, base62, base36 and base32 none, and none of any from 24. This
// seed meets none of those. The last place has a folder with a digit before the key: there a key of letters alone,
// hidden before only because of that digit, can read as a word (base32 0.2% at 16 characters), so it has a bound.
test('random keys in a path or a URL: hex and digits never show, and no other key shows that did not before', () => {
  let seed = 20261225;
  // mulberry32, seeded so a failure replays.
  const rand = (n) => { seed = (seed + 0x6d2b79f5) >>> 0; let t = Math.imul(seed ^ (seed >>> 15), seed | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return Math.floor((((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * n); };
  const shown = [], afterDigit = (k) => `/home/dev/code/project2/${k}`;
  for (const [name, chars] of Object.entries(ALPHABETS)) for (const length of [16, 20, 24, 32, 40, 64]) {
    const keys = Array.from({ length: 250 }, () => { let k = ''; while (k.length < length) k += chars[rand(chars.length)]; return k; });
    for (const place of [...PLACES, afterDigit]) {
      let words = 0;
      const text = keys.map(place).join('\n');       // one text, a line each: a blank ends a path
      for (const hexSafe of [false, true]) {
        const now = redactSecrets(text, { hexSafe }).split('\n'), was = before(text, hexSafe).split('\n');
        for (const [i, k] of keys.entries()) if (now[i].includes(k) && (name === 'hex' || name === 'digits' || !was[i].includes(k))) {
          if (place === afterDigit && !/\d/.test(k)) words++; else shown.push(`${name} ${length} ${place(k)}`);
        }
      }
      assert.ok(words <= keys.length / 50, `${name} ${length}: ${words} of ${keys.length} keys of letters alone`);
    }
  }
  assert.deepEqual(shown, []);
});

test('200 KB runs of path-like text cost linear time', () => {
  for (const unit of ['/', 'a/', 'fix-b71e3f0/', 'b71e3f0-', 'aA', 'abcdef0', '/home/dev', '-_/', 'Aa0/', 'key', 'key1', '://', 'a.', 'fix-b71e3f0/src/lib/x/home/dev/a.', `${P}/12.`, '1-', '1']) {
    for (const end of ['', '+', '!']) {
      const s = unit.repeat(Math.ceil(200_000 / unit.length)) + end;
      const t0 = Date.now();
      for (const mode of MODES) redactSecrets(s, mode);
      const ms = Date.now() - t0;
      assert.ok(ms < 5000, `${JSON.stringify(unit)}…${end}: ${ms} ms`);
    }
  }
});
