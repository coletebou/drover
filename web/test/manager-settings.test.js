// The manager's model and effort settings (core/manager-settings.js, core/openclaw.js settings ops), end to end against
// stand-ins for the two things outside this repo: a fake gateway on loopback (test/fake-gateway.js: chat completions
// with the x-openclaw-model header, a per-session thinking level, a model policy) and a fake OpenClaw CLI that runs as
// a real child process (test/fake-openclaw-cli.mjs: config set and gateway call sessions.patch). The config under test is
// the one the repo's own template renders, so the catalog and defaults are the production ones. Nothing here touches this
// machine's manager, gateway or ~/.openclaw-manager.
// Run: node --test test/manager-settings.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const home = await mkdtemp(path.join(tmpdir(), 'drover-mgrset-home-'));
process.env.HOME = home;
delete process.env.DROVER_EVENTS; delete process.env.DROVER_DOTFILES;
await mkdir(path.join(home, '.dotfiles', 'claude'), { recursive: true });
process.env.DROVER_SHARE = path.join(home, 'share');
process.env.DROVER_STATE = path.join(home, 'drover-state');
const state = path.join(home, '.openclaw-manager');
await mkdir(state, { recursive: true });
process.env.OPENCLAW_MANAGER_STATE_DIR = state;
for (const k of ['OPENCLAW_GATEWAY_TOKEN', 'OPENCLAW_MJS', 'OPENCLAW_NODE', 'OPENCLAW_GATEWAY_PORT', 'DROVER_OPENCLAW_OVERLAY', 'APXW_OPENCLAW_OVERLAY']) delete process.env[k];

const TOKEN = 'EXAMPLE_gateway_token';
const LITERAL_KEY = 'EXAMPLE_literal_provider_key';
const CREDS_URL = 'https://svc:EXAMPLE_url_password@private.example.internal/v1';
const { startFakeGateway } = await import('./fake-gateway.js');
const install = await import('../core/openclaw-install.js');
const settings = await import('../core/manager-settings.js');
const openclaw = await import('../core/openclaw.js');
const { OWNER } = await import('../core/owner.js');
const { META, isMutating } = await import('../core/ops-meta.js');

const lay = install.layout();
const CLI = fileURLToPath(new URL('./fake-openclaw-cli.mjs', import.meta.url));
const manifest = { schema: 1, role: 'manager', profile: 'default', actor: 'manager', scope: { hosts: 'local', exclude: [], digest: false }, node: { path: process.execPath, version: process.version }, openclaw: { version: '2026.10.1', mjs: CLI, dir: path.dirname(CLI) }, refreshedAt: '2026-10-30T00:00:00Z' };
const TEMPLATE_MODEL = 'amazon-bedrock-mantle/openai.gpt-6.2-sol';
const FALLBACK = 'amazon-bedrock-mantle/openai.gpt-6.2-astra';   // the template's first fallback
const ASTRA = 'amazon-bedrock-mantle/openai.gpt-6-astra';
const LUNA = 'amazon-bedrock-mantle/openai.gpt-6-luna';
const SONNET = 'amazon-bedrock/us.anthropic.claude-sonnet-5-5';
const CUSTOM = 'custom/free-form';

/** The config the repo's template renders, plus a provider row that carries a literal key and a URL with credentials. */
function liveConfig() {
  const c = install.expectedConfig({ manifest, live: null, lay, settings: {} });
  assert.ok(c, 'the repo template renders');
  c.models.providers.custom = { baseUrl: CREDS_URL, api: 'openai-responses', apiKey: LITERAL_KEY, models: [{ id: 'free-form', name: 'Free form row\nwith a newline', reasoning: true, input: ['text'] }] };
  c.agents.defaults.somethingTheOwnerAdded = { keep: ['me'] };
  return c;
}

const gw = await startFakeGateway({ token: TOKEN, models: [TEMPLATE_MODEL, ASTRA, LUNA, SONNET, CUSTOM, 'cliproxy/gpt-6-astra-ultrafast-br', 'amazon-bedrock/us.anthropic.claude-opus-5-5'] });
process.env.OPENCLAW_GATEWAY_URL = `http://127.0.0.1:${gw.port}`;
await writeFile(path.join(state, 'fake-gateway-url'), process.env.OPENCLAW_GATEWAY_URL);

async function fresh() {
  await writeFile(lay.config, JSON.stringify(liveConfig(), null, 2) + '\n', { mode: 0o600 });
  await writeFile(lay.env, `OPENCLAW_GATEWAY_TOKEN=${TOKEN}\nAWS_BEARER_TOKEN_BEDROCK=EXAMPLE_bearer\nEXA_API_KEY=EXAMPLE_exa\nOPENAI_API_KEY=EXAMPLE_openai\n`, { mode: 0o600 });
  await writeFile(lay.manifest, JSON.stringify(manifest));
  await rm(lay.userSettings, { force: true });
  await rm(path.join(process.env.DROVER_STATE, 'manager-overrides.json'), { force: true });
  await rm(path.join(state, 'fake-cli-fail'), { force: true });
  await rm(path.join(state, 'fake-cli.log'), { force: true });
  for (const k of Object.keys(gw.sessions)) delete gw.sessions[k];
  gw.calls.length = 0; gw.requests.length = 0;
}
const cliLog = async () => (existsSync(path.join(state, 'fake-cli.log')) ? (await readFile(path.join(state, 'fake-cli.log'), 'utf8')).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const liveCfg = async () => JSON.parse(await readFile(lay.config, 'utf8'));
const savedFile = async () => (existsSync(lay.userSettings) ? JSON.parse(await readFile(lay.userSettings, 'utf8')) : null);
const overridesFile = async () => { const f = path.join(process.env.DROVER_STATE, 'manager-overrides.json'); return existsSync(f) ? JSON.parse(await readFile(f, 'utf8')) : null; };
const keyOf = (actor, thread) => `agent:main:openai-user:${openclaw.gatewayUser(actor, thread).toLowerCase()}`;
const say = (text, o = {}) => openclaw.message(text, { wait: true, ...o });

test.after(async () => { await gw.close(); await rm(home, { recursive: true, force: true }); });

test('the view labels DEFAULT, EFFECTIVE and whether an override is active, and lists the configured catalog', async () => {
  await fresh();
  const v = await openclaw.settingsView({});
  assert.equal(v.configured, true);
  assert.equal(v.defaults.model, TEMPLATE_MODEL);
  assert.equal(v.defaults.effort, 'max');
  assert.deepEqual(v.defaults.fallbacks, [FALLBACK, SONNET]);
  assert.equal(v.override, null);
  assert.deepEqual([v.effective.model, v.effective.effort, v.effective.modelFrom, v.effective.effortFrom], [TEMPLATE_MODEL, 'max', 'default', 'default']);
  assert.deepEqual(v.catalog.map((r) => r.ref).sort(), [TEMPLATE_MODEL, 'cliproxy/gpt-6.1-sol-ultrafast-br', 'cliproxy/gpt-6-astra-ultrafast-br', 'cliproxy/gpt-6.2-astra-ultrafast-br', 'amazon-bedrock-mantle/openai.gpt-6.1-sol', LUNA, FALLBACK, ASTRA, SONNET, 'amazon-bedrock/us.anthropic.claude-opus-5-5', CUSTOM].sort());
  assert.deepEqual(v.catalog.find((r) => r.ref === LUNA).efforts, ['low', 'medium', 'high'], 'a model\'s efforts are the config\'s supportedReasoningEfforts');
  assert.equal(v.catalog.find((r) => r.ref === LUNA).declared, true);
  assert.equal(v.catalog.find((r) => r.ref === CUSTOM).declared, false, 'a row without a list defers to the gateway');
  assert.equal(v.catalog.find((r) => r.ref === TEMPLATE_MODEL).default, true);
  assert.match(v.text, /^DEFAULT   amazon-bedrock-mantle\/openai\.gpt-6\.2-sol at max effort/m);
  assert.match(v.text, /^EFFECTIVE amazon-bedrock-mantle\/openai\.gpt-6\.2-sol at max effort in the main conversation/m);
  assert.match(v.text, /^OVERRIDE  none: this conversation inherits the defaults/m);
});

test('a host with no manager says so and changes nothing', async () => {
  await fresh();
  await rm(lay.config);
  assert.deepEqual((await openclaw.settingsView({})).configured, false);
  await assert.rejects(openclaw.settingsSet({ model: 'luna' }), /the manager is not configured on this host/);
  await fresh();
});

test('no endpoint, key, credential or free-form config reaches the view, the plan or an error', async () => {
  await fresh();
  const v = await openclaw.settingsView({});
  const all = JSON.stringify([v, await openclaw.settingsSet({ model: 'luna', effort: 'low', thread: 'p1' }), await openclaw.settingsSet({ scope: 'default', model: ASTRA, dryRun: true })]);
  for (const secret of [LITERAL_KEY, 'EXAMPLE_url_password', 'private.example.internal', TOKEN, 'EXAMPLE_bearer', 'baseUrl', 'apiKey', '127.0.0.1:8317']) assert.ok(!all.includes(secret), `${secret} stays out`);
  assert.ok(!v.catalog.find((r) => r.ref === CUSTOM).name.includes('\n'), 'a display name is one short line');
  // An error from the CLI is redacted too: the gateway's own message carrying a credential does not come back.
  await writeFile(path.join(state, 'fake-cli-fail'), 'sessions.patch');
  await assert.rejects(openclaw.settingsSet({ effort: 'high', thread: 'p2' }), (e) => { assert.ok(!/EXAMPLE_/.test(e.message)); return /simulated gateway failure/.test(e.message); });
});

test('a conversation override changes the next inference: the model rides the request, the effort is the session\'s held level', async () => {
  await fresh();
  const r = await openclaw.settingsSet({ thread: 'popup', model: 'luna', effort: 'low' });
  assert.deepEqual(r.changed.sort(), ['effort', 'model']);
  assert.deepEqual([r.override.model, r.override.effort, r.effective.model, r.effective.effort, r.effective.modelFrom, r.effective.effortFrom], [LUNA, 'low', LUNA, 'low', 'override', 'override']);
  assert.match(r.text, /^OVERRIDE  active here: model amazon-bedrock-mantle\/openai\.gpt-6-luna, effort low/m);
  assert.equal(gw.sessions[keyOf(OWNER, 'popup')].thinkingLevel, 'low', 'the typed sessions.patch reached the gateway session of exactly that conversation');
  const patch = (await cliLog()).find((c) => c.argv[0] === 'gateway');
  assert.deepEqual(patch.argv.slice(0, 3), ['gateway', 'call', 'sessions.patch']);
  assert.deepEqual(JSON.parse(patch.argv[patch.argv.indexOf('--params') + 1]), { key: keyOf(OWNER, 'popup'), thinkingLevel: 'low' });
  assert.ok(patch.env.includes('OPENCLAW_GATEWAY_TOKEN') && !patch.env.some((n) => /^(EXA_|OPENAI_|AWS_BEARER)/.test(n)), `the call carries the gateway token and no other provider's secret: ${patch.env}`);
  const reply = await say('whoami', { thread: 'popup' });
  assert.match(reply.reply, /running amazon-bedrock-mantle\/openai\.gpt-6-luna at low/);
  assert.deepEqual(gw.calls.at(-1), { user: `drover:${OWNER}:popup`, key: keyOf(OWNER, 'popup'), model: LUNA, thinking: 'low' });
});

test('an actor named after an owner conversation cannot reach it: "<owner>:popup" is refused, the owner\'s override stays', async () => {
  await fresh();
  await openclaw.settingsSet({ actor: 'tui', thread: 'popup', model: 'luna' });
  for (const actor of [`${OWNER}:popup`, `${OWNER.toUpperCase()}:popup`, `${OWNER}:other`]) {
    await assert.rejects(openclaw.settingsSet({ actor, model: 'gpt-6-astra-ultra' }), /names a conversation of the owner's/, actor);
    await assert.rejects(openclaw.settingsReset({ actor }), /names a conversation of the owner's/, actor);
  }
  assert.equal((await openclaw.settingsView({ thread: 'popup' })).override.model, LUNA, 'the owner\'s popup override is untouched');
  assert.deepEqual(gw.calls, [], 'no gateway session was patched');
  // An actor that merely starts with the owner's name, but is not in the owner's namespace, keeps its own conversation.
  const r = await openclaw.settingsSet({ actor: `${OWNER}-bot`, effort: 'high' });
  assert.deepEqual([r.ok, r.conversation, r.override.effort], [true, `${OWNER}-bot`, 'high']);
  assert.equal(gw.sessions[keyOf(`${OWNER}-bot`, 'main')].thinkingLevel, 'high', 'its own session, not the owner\'s');
});

test('isolation: main, another thread, an agent and another actor keep the defaults', async () => {
  await fresh();
  await openclaw.settingsSet({ thread: 'popup', model: 'luna', effort: 'low' });
  await say('whoami');                                          // the owner's main conversation
  await say('whoami', { thread: 'other' });                     // another independent thread
  await say('whoami', { actor: 'mcp' });                        // an agent over MCP: its own conversation
  await say('whoami', { actor: 'manager-laptop', thread: 'popup' });   // another actor's thread of the same name
  await say('whoami', { actor: 'tui' });                        // the owner's other client: shares main with the owner
  assert.deepEqual(gw.calls.map((c) => [c.user, c.model, c.thinking]), [
    [`drover:${OWNER}`, null, null], [`drover:${OWNER}:other`, null, null], ['drover:mcp', null, null], ['drover:manager-laptop:popup', null, null], [`drover:${OWNER}`, null, null],
  ]);
  const main = await openclaw.settingsView({});
  assert.equal(main.override, null);
  assert.equal((await openclaw.settingsView({ thread: 'popup' })).override.model, LUNA);
  assert.equal((await openclaw.settingsView({ actor: 'mcp', thread: 'popup' })).override, null, 'an agent\'s popup is not the owner\'s');
  // An agent changing its own conversation leaves the owner's alone, and the owner's clients share main.
  await openclaw.settingsSet({ actor: 'mcp', effort: 'high' });
  assert.equal((await openclaw.settingsView({})).override, null);
  assert.equal(gw.sessions[keyOf('mcp', 'main')].thinkingLevel, 'high');
  assert.equal(gw.sessions[keyOf(OWNER, 'main')], undefined, 'the owner\'s main session was never patched');
  await openclaw.settingsSet({ actor: 'tui', model: 'gpt-6-astra-ultra' });
  assert.equal((await openclaw.settingsView({ actor: 'web' })).override.model, 'cliproxy/gpt-6-astra-ultrafast-br', 'the owner\'s clients share one main');
});

test('thread names differing only in case are one gateway conversation, and one override', async () => {
  await fresh();
  await openclaw.settingsSet({ thread: 'Pop', effort: 'high' });
  assert.equal((await openclaw.settingsView({ thread: 'pop' })).override.effort, 'high');
  assert.equal(gw.sessions[`agent:main:openai-user:drover:${OWNER}:pop`].thinkingLevel, 'high');
});

test('reset and default clear the override and the conversation inherits again', async () => {
  await fresh();
  await openclaw.settingsSet({ thread: 'popup', model: 'luna', effort: 'low' });
  const half = await openclaw.settingsReset({ thread: 'popup', what: 'effort' });
  assert.deepEqual([half.override.model, half.override.effort ?? null], [LUNA, null]);
  assert.equal(gw.sessions[keyOf(OWNER, 'popup')].thinkingLevel, null, 'the gateway session is cleared too');
  const none = await openclaw.settingsSet({ thread: 'popup', model: 'default' });
  assert.equal(none.override, null);
  assert.equal(await overridesFile(), null, 'nothing left on disk');
  await say('whoami', { thread: 'popup' });
  assert.deepEqual(gw.calls.at(-1), { user: `drover:${OWNER}:popup`, key: keyOf(OWNER, 'popup'), model: null, thinking: null });
  const again = await openclaw.settingsReset({ thread: 'popup' });
  assert.equal(again.override, null, 'resetting nothing is fine');
});

test('a gateway session that rolled over gets the held effort again before the next message', async () => {
  await fresh();
  await openclaw.settingsSet({ thread: 'popup', effort: 'medium' });
  delete gw.sessions[keyOf(OWNER, 'popup')];                    // the gateway reset that conversation
  await say('whoami', { thread: 'popup' });
  assert.equal(gw.calls.at(-1).thinking, 'medium');
});

test('invalid input is refused with the choices and changes nothing', async () => {
  await fresh();
  await openclaw.settingsSet({ thread: 'popup', model: 'luna', effort: 'low' });
  const before = [JSON.stringify(await overridesFile()), JSON.stringify(gw.sessions), (await cliLog()).length];
  const bad = [
    [{ effort: 'turbo' }, /"turbo" is not an effort level; choices: off, minimal, low, medium, high, xhigh, adaptive, max, ultra/],
    [{ model: 'nope' }, /no model "nope" in this manager's catalog; choices: cliproxy\/gpt-6\.1-sol-ultrafast-br/],
    [{ model: 'astra' }, /"astra" matches 4 models: .*openai\.gpt-6-astra.*use the full name/],
    [{ model: 'x; rm -rf /' }, /a model is a catalog name like provider\/id/],
    [{ model: '$(touch /tmp/pwned)' }, /a model is a catalog name/],
    [{ effort: 'max' }, /amazon-bedrock-mantle\/openai\.gpt-6-luna does not take effort max; it takes low, medium, high/],
    [{ model: SONNET.replace('amazon-bedrock/', ''), effort: 'ultra', thread: 'p9' }, null],
    [{}, /nothing to change/],
  ];
  for (const [args, re] of bad) {
    if (re === null) continue;
    await assert.rejects(openclaw.settingsSet({ thread: 'popup', ...args }), re, JSON.stringify(args));
  }
  assert.deepEqual([JSON.stringify(await overridesFile()), JSON.stringify(gw.sessions), (await cliLog()).length], before, 'no partial mutation: file, gateway and CLI untouched');
  assert.ok(!existsSync('/tmp/pwned'), 'text never reached a shell');
});

test('model and effort are checked as a pair; an inherited effort a model lacks is lowered, and shown as such', async () => {
  await fresh();
  const low = await openclaw.settingsSet({ thread: 'a', model: 'luna' });          // default effort max, Luna tops out at high
  assert.deepEqual([low.effective.effort, low.effective.loweredFrom, low.effective.requestedEffort], ['high', 'max', 'max']);
  assert.match(low.text, /EFFECTIVE amazon-bedrock-mantle\/openai\.gpt-6-luna at high effort .*\(max lowered: openai\.gpt-6-luna does not list it\)/);
  await openclaw.settingsSet({ thread: 'b', effort: 'max' });                       // on the default model: fine
  await assert.rejects(openclaw.settingsSet({ thread: 'b', model: 'luna' }), /luna does not take effort max|openai\.gpt-6-luna does not take effort max/, 'an override effort the new model lacks refuses the model');
  assert.equal((await openclaw.settingsView({ thread: 'b' })).override.model, undefined);
  // Both at once is the way to move to a model with a lower ceiling.
  const both = await openclaw.settingsSet({ thread: 'b', model: 'luna', effort: 'medium' });
  assert.deepEqual([both.effective.model, both.effective.effort], [LUNA, 'medium']);
  // A free-form row without a declared list defers to the gateway.
  const free = await openclaw.settingsSet({ thread: 'c', model: 'free-form', effort: 'xhigh' });
  assert.equal(free.effective.declared, false);
  // Aliases of the gateway's own directive vocabulary.
  assert.equal((await openclaw.settingsSet({ thread: 'd', effort: 'x-high' })).override.effort, 'xhigh');
  assert.equal((await openclaw.settingsSet({ thread: 'd', effort: 'highest' })).override.effort, 'high');
});

test('a refusal from the gateway is surfaced and leaves the override exactly as it was', async () => {
  await fresh();
  await openclaw.settingsSet({ thread: 'popup', effort: 'low' });
  await writeFile(path.join(state, 'fake-cli-fail'), 'sessions.patch');
  await assert.rejects(openclaw.settingsSet({ thread: 'popup', effort: 'high', model: 'luna' }), /simulated gateway failure/);
  const v = await openclaw.settingsView({ thread: 'popup' });
  assert.deepEqual([v.override.effort, v.override.model ?? null], ['low', null], 'neither the effort nor the model changed');
  // A turn whose held effort cannot be applied fails instead of running at the wrong level; the failure is the turn's reply.
  gw.calls.length = 0;
  await assert.rejects(say('whoami', { thread: 'popup' }), /simulated gateway failure/);
  assert.equal(gw.calls.length, 0, 'the message never reached the model');
  const t = await openclaw.transcript({ thread: 'popup' });
  assert.match(t.turns.at(-1).text, /The manager did not answer: .*simulated gateway failure/);
  await rm(path.join(state, 'fake-cli-fail'));
});

test('a model the gateway\'s policy refuses fails the turn with the gateway\'s words', async () => {
  await fresh();
  const cfg = await liveCfg();
  cfg.models.providers.custom.models.push({ id: 'unlisted', name: 'not in the gateway policy', reasoning: false });
  await writeFile(lay.config, JSON.stringify(cfg));
  await openclaw.settingsSet({ thread: 'popup', model: 'custom/unlisted' });
  await assert.rejects(say('whoami', { thread: 'popup' }), /gateway 400: Model 'custom\/unlisted' is not allowed for agent 'main'/);
  assert.match((await openclaw.transcript({ thread: 'popup' })).turns.at(-1).text, /is not allowed for agent/);
  assert.equal((await openclaw.settingsView({ thread: 'popup' })).effective.model, 'custom/unlisted', 'the label still says what is set: the failure is visible, not hidden');
});

test('a reasoning-off row takes only off', async () => {
  await fresh();
  const cfg = await liveCfg();
  cfg.models.providers.custom.models.push({ id: 'plain', name: 'plain', reasoning: false });
  await writeFile(lay.config, JSON.stringify(cfg));
  await assert.rejects(openclaw.settingsSet({ thread: 'z', model: 'custom/plain', effort: 'high' }), /custom\/plain does not take effort high; it takes off/);
  const ok = await openclaw.settingsSet({ thread: 'z', model: 'custom/plain', effort: 'off' });
  assert.equal(ok.effective.effort, 'off');
});

// ---------------------------------------------------------------- defaults
test('defaults: only the owner\'s clients change them; an agent or a manager is refused and nothing moves', async () => {
  await fresh();
  const before = JSON.stringify(await liveCfg());
  for (const actor of ['mcp', 'manager', 'manager-laptop', 'grok:alpha']) {
    await assert.rejects(openclaw.settingsSet({ scope: 'default', model: 'gpt-6-astra-ultra', actor }), /only the owner's own clients change the manager's defaults/, actor);
    await assert.rejects(openclaw.settingsReset({ scope: 'default', actor }), /only the owner's own clients/, actor);
  }
  assert.equal(JSON.stringify(await liveCfg()), before);
  assert.equal(await savedFile(), null);
  assert.equal((await cliLog()).length, 0);
});

test('defaults: change, save and apply through config set; unrelated config and unknown fields stay', async () => {
  await fresh();
  const was = await liveCfg();
  const plan = await openclaw.settingsSet({ scope: 'default', model: 'astra', dryRun: true }).catch((e) => e);
  assert.match(plan.message, /matches 4 models/);
  const dry = await openclaw.settingsSet({ scope: 'default', model: 'mantle/openai.gpt-6-astra', effort: 'xhigh', dryRun: true });
  assert.deepEqual(dry.plan.sets, [`agents.defaults.model.primary = "${ASTRA}"`, 'agents.defaults.thinkingDefault = "xhigh"']);
  assert.equal(JSON.stringify(await liveCfg()), JSON.stringify(was), 'a dry run writes nothing');
  assert.equal(await savedFile(), null);
  assert.equal((await cliLog()).length, 0, 'and calls nothing');

  const r = await openclaw.settingsSet({ scope: 'default', model: ASTRA, effort: 'xhigh', actor: 'tui' });
  assert.equal(r.ok, true); assert.equal(r.applied, true);
  const now = await liveCfg();
  assert.equal(now.agents.defaults.model.primary, ASTRA);
  assert.equal(now.agents.defaults.thinkingDefault, 'xhigh');
  assert.deepEqual(now.agents.defaults.model.fallbacks, was.agents.defaults.model.fallbacks, 'fallbacks untouched');
  assert.deepEqual(now.agents.defaults.somethingTheOwnerAdded, { keep: ['me'] }, 'unknown fields untouched');
  assert.deepEqual({ ...now, agents: { ...now.agents, defaults: { ...now.agents.defaults, model: null, thinkingDefault: null } } }, { ...was, agents: { ...was.agents, defaults: { ...was.agents.defaults, model: null, thinkingDefault: null } } }, 'nothing else in the file changed');
  assert.deepEqual(await savedFile(), { schema: 1, manager: { model: ASTRA, thinking: 'xhigh' } });
  const calls = await cliLog();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].argv.slice(0, 3), ['config', 'set', '--batch-json']);
  assert.ok(!calls[0].env.includes('OPENCLAW_GATEWAY_TOKEN') && !calls[0].env.some((n) => /^(EXA_|OPENAI_|AWS_BEARER)/.test(n)), `config set runs with no secrets in its environment: ${calls[0].env}`);
  // The view now reads the new defaults, labelled as saved by the owner.
  const v = await openclaw.settingsView({});
  assert.deepEqual([v.defaults.model, v.defaults.effort, v.defaults.source.model, v.defaults.source.effort], [ASTRA, 'xhigh', 'saved by you', 'saved by you']);
  assert.deepEqual([v.effective.model, v.effective.effort], [ASTRA, 'xhigh'], 'a conversation without an override follows the new default');
  // An override still wins over the new default.
  await openclaw.settingsSet({ thread: 'popup', model: 'luna' });
  assert.equal((await openclaw.settingsView({ thread: 'popup' })).effective.model, LUNA);
});

test('defaults: the combination is checked against the catalog before anything is saved', async () => {
  await fresh();
  await assert.rejects(openclaw.settingsSet({ scope: 'default', model: 'luna' }), /luna does not take effort max|openai\.gpt-6-luna does not take effort max/, 'the current default effort (max) is not one Luna lists');
  await assert.rejects(openclaw.settingsSet({ scope: 'default', effort: 'ultra' }), /openai\.gpt-6\.2-sol does not take effort ultra/);
  await assert.rejects(openclaw.settingsSet({ scope: 'default', model: 'default' }), /use settings reset/);
  assert.equal(await savedFile(), null);
  assert.equal((await cliLog()).length, 0);
  const ok = await openclaw.settingsSet({ scope: 'default', model: 'luna', effort: 'high' });
  assert.deepEqual([ok.defaults.model, ok.defaults.effort], [LUNA, 'high']);
});

test('defaults: when the CLI refuses the change, the saved file goes back and nothing is half applied', async () => {
  await fresh();
  await openclaw.settingsSet({ scope: 'default', effort: 'high' });
  const savedBefore = JSON.stringify(await savedFile()); const cfgBefore = JSON.stringify(await liveCfg());
  await writeFile(path.join(state, 'fake-cli-fail'), 'config set');
  await assert.rejects(openclaw.settingsSet({ scope: 'default', model: ASTRA, effort: 'xhigh' }), /the gateway config refused the change, nothing was saved: .*simulated gateway failure/);
  assert.equal(JSON.stringify(await savedFile()), savedBefore);
  assert.equal(JSON.stringify(await liveCfg()), cfgBefore);
  await rm(path.join(state, 'fake-cli-fail'));
  // The CLI's own schema refusal (a model the config does not have) is surfaced the same way.
  const cfg = await liveCfg(); cfg.agents.defaults.model.primary = TEMPLATE_MODEL;
  await rm(lay.userSettings);
  await assert.rejects(settings.setDefaults({ actor: 'owner', model: 'cliproxy/gpt-6.1-sol-ultrafast-br', effort: 'off' }), /does not take effort off/);
  assert.equal(await savedFile(), null, 'refused before the file was written');
});

test('defaults: a refresh (setup rendering) keeps the saved choice; reset puts the template back', async () => {
  await fresh();
  await openclaw.settingsSet({ scope: 'default', model: ASTRA, effort: 'high', actor: OWNER });
  const live = await liveCfg();
  const expected = install.expectedConfig({ manifest, live, lay });
  assert.equal(expected.agents.defaults.model.primary, ASTRA, 'what setup would write keeps the model');
  assert.equal(expected.agents.defaults.thinkingDefault, 'high');
  assert.deepEqual(expected.agents.defaults.model.fallbacks, [FALLBACK, SONNET], 'the template\'s fallbacks stay as the template says');
  const tpl = install.expectedConfig({ manifest, live, lay, settings: {} });
  assert.equal(tpl.agents.defaults.model.primary, TEMPLATE_MODEL, 'without a saved choice the template wins');
  // reset
  const r = await openclaw.settingsReset({ scope: 'default', what: 'effort', actor: OWNER });
  assert.equal(r.applied, true);
  assert.deepEqual(await savedFile(), { schema: 1, manager: { model: ASTRA } }, 'only the effort went back');
  assert.equal((await liveCfg()).agents.defaults.thinkingDefault, 'max');
  const all = await openclaw.settingsReset({ scope: 'default', actor: OWNER });
  assert.equal(all.applied, true);
  assert.equal(await savedFile(), null, 'no saved choice left');
  const now = await liveCfg();
  assert.deepEqual([now.agents.defaults.model.primary, now.agents.defaults.thinkingDefault], [TEMPLATE_MODEL, 'max']);
  assert.deepEqual(now.agents.defaults.somethingTheOwnerAdded, { keep: ['me'] });
});

test('saved defaults a template no longer supports are skipped, not written into the config', async () => {
  const cfg = liveConfig();
  const out = install.applyUserSettings(cfg, { model: 'gone/vanished', thinking: 'high' });
  assert.equal(out.config.agents.defaults.model.primary, TEMPLATE_MODEL);
  assert.equal(out.config.agents.defaults.thinkingDefault, 'high');
  assert.deepEqual(out.skipped, ['model gone/vanished (not in the rendered model catalog)']);
  assert.deepEqual(install.applyUserSettings(cfg, {}).config, cfg);
  await fresh();
  await writeFile(lay.userSettings, JSON.stringify({ schema: 1, manager: { model: 'bad model; rm', thinking: 'turbo' } }));
  assert.deepEqual(install.readUserSettings(lay), {}, 'malformed values are ignored');
  await writeFile(lay.userSettings, '{not json');
  assert.deepEqual(install.readUserSettings(lay), {});
});

test('the ops are in the table: the reads are reads, the changes are recorded writes, and they dispatch', async () => {
  for (const op of ['openclaw.settings', 'openclaw.settings.set', 'openclaw.settings.reset']) {
    assert.ok(META[op]?.d?.length > 80, `${op} described`);
    assert.equal(typeof openclaw.consoleOps[op], 'function', `${op} dispatches`);
  }
  assert.equal(isMutating('openclaw.settings'), false);
  assert.equal(isMutating('openclaw.settings.set'), true);
  assert.equal(isMutating('openclaw.settings.reset'), true);
  await fresh();
  const viaOp = await openclaw.consoleOps['openclaw.settings.set']({ thread: 'viaop', effort: 'high' });
  assert.equal(viaOp.override.effort, 'high');
  assert.equal((await openclaw.consoleOps['openclaw.settings']({ thread: 'viaop' })).effective.effort, 'high');
});
