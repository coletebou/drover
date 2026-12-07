// The manager's model and effort: the defaults it runs with, and the override one conversation can hold.
//
// Defaults live in the gateway config (agents.defaults.model.primary, agents.defaults.thinkingDefault). Changing them
// goes through the OpenClaw CLI's typed `config set` (schema-validated, all or nothing, hot-reloaded), and the choice
// is also saved in <state>/drover-settings.json, which `drover manager setup` applies over its template
// (core/openclaw-install.js applyUserSettings), so a refresh never puts the template's value back.
//
// An override belongs to one gateway conversation (core/openclaw.js gatewayUser: the owner's clients share main, an
// independent thread, an agent or another actor each have their own). It is kept in <drover state>/manager-overrides.json
// and reaches inference in two ways the gateway documents: the model as the `x-openclaw-model` request header of
// /v1/chat/completions (checked against the agent's model policy by the gateway), and the effort as the session's
// thinkingLevel through the typed `sessions.patch` RPC (`openclaw gateway call`): the chat-completions endpoint has no
// per-request thinking field, and the run reads the session's stored level. Nothing is shell-interpolated: values are
// checked against the config's catalog and the level list first, and go to the CLI as argv.
//
// Nothing here reads, returns or logs a secret: the catalog shows ref, display name, reasoning flag and effort list
// only, never a base URL, key or header from the provider rows.
import { readFile, writeFile, rename, mkdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { run as runProc } from './proc.js';
import { stateDir } from './paths.js';
import { isOwnerClient } from './owner.js';
import { redactEnvText } from './redact.js';
import * as install from './openclaw-install.js';

export const _deps = {
  run: (file, argv, opts) => runProc(file, argv, opts),
  overridesFile: () => path.join(stateDir(), 'manager-overrides.json'),
  now: () => Date.now(),
  host: null,   // set by core/openclaw.js (the truth file's short host name)
};
const ANY_EXIT = Array.from({ length: 256 }, (_, i) => i);

/** Levels in the order a model row lowers them: a level its row does not list runs at the highest listed one below it. */
const RANK = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const EFFORT_ALIASES = { 'x-high': 'xhigh', x_high: 'xhigh', 'extra-high': 'xhigh', 'extra high': 'xhigh', extra_high: 'xhigh', highest: 'high', min: 'minimal', med: 'medium', none: 'off' };
const RESET_WORDS = new Set(['default', 'reset', 'inherit', 'clear', 'unpin', 'none-set']);
const MODEL_REF = /^[A-Za-z0-9_.:/@-]{1,200}$/;

export const isResetWord = (s) => RESET_WORDS.has(String(s ?? '').trim().toLowerCase());

/** An effort as typed -> a level of install.THINK_LEVELS, or null. */
export function normalizeEffort(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  const v = EFFORT_ALIASES[s] ?? s;
  return install.THINK_LEVELS.includes(v) ? v : null;
}

const cap = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

// ---------------------------------------------------------------- catalog and defaults (pure)
/**
 * The models the manager can run, from its config: provider/id for every row of models.providers.*.models, with whether
 * it reasons and the efforts it accepts. A row that lists compat.supportedReasoningEfforts is strict (declared: true);
 * one that does not accepts every level here and leaves the check to the gateway (declared: false); a row with
 * reasoning off accepts only "off".
 */
export function catalogOf(cfg) {
  const d = defaultsOf(cfg);
  const rows = [];
  for (const [provider, p] of Object.entries(cfg?.models?.providers ?? {})) {
    for (const m of p?.models ?? []) {
      if (!m?.id) continue;
      const ref = `${provider}/${m.id}`;
      const list = m.compat?.supportedReasoningEfforts;
      const declared = Array.isArray(list) && list.length > 0;
      const reasoning = m.reasoning === true;
      rows.push({
        ref, provider, id: String(m.id), name: cap(m.name, 160), reasoning,
        efforts: !reasoning ? ['off'] : declared ? list.filter((x) => install.THINK_LEVELS.includes(x)) : [...install.THINK_LEVELS],
        declared: reasoning ? declared : true,
        contextWindow: Number.isFinite(m.contextWindow) ? m.contextWindow : null,
        default: ref === d.model, fallback: d.fallbacks.includes(ref),
      });
    }
  }
  return rows;
}

/** The config's defaults: primary model, fallbacks, thinkingDefault. */
export function defaultsOf(cfg) {
  const m = cfg?.agents?.defaults?.model;
  const primary = typeof m === 'string' ? m : m?.primary ?? null;
  return { model: primary, fallbacks: Array.isArray(m?.fallbacks) ? m.fallbacks.filter((x) => typeof x === 'string') : [], effort: cfg?.agents?.defaults?.thinkingDefault ?? null };
}

/**
 * What the user typed -> one catalog row. Tiers, first with a single hit wins: the exact ref, the exact id, an id that
 * starts with it, a ref that contains it. Two hits in a tier is ambiguous and names them; none lists the choices.
 */
export function resolveModel(catalog, input) {
  const q = String(input ?? '').trim().toLowerCase();
  if (!q) throw new Error('say which model');
  if (!MODEL_REF.test(q)) throw new Error('a model is a catalog name like provider/id (letters, digits and . _ : / @ - only)');
  const tiers = [(r) => r.ref.toLowerCase() === q, (r) => r.id.toLowerCase() === q, (r) => r.id.toLowerCase().startsWith(q), (r) => r.ref.toLowerCase().includes(q)];
  for (const t of tiers) {
    const hit = catalog.filter(t);
    if (hit.length === 1) return hit[0];
    if (hit.length > 1) throw new Error(`"${input}" matches ${hit.length} models: ${hit.map((r) => r.ref).join(', ')}; use the full name`);
  }
  throw new Error(`no model "${input}" in this manager's catalog; choices: ${catalog.map((r) => r.ref).join(', ') || 'none'}`);
}

/** The level a run uses when `requested` is asked of `row`: itself when listed, else the highest listed level below it (adaptive: medium). */
export function clampEffort(row, requested) {
  if (!requested || !row) return { level: requested ?? null, loweredFrom: null };
  if (row.efforts.includes(requested)) return { level: requested, loweredFrom: null };
  if (!row.declared && row.reasoning) return { level: requested, loweredFrom: null };
  if (requested === 'adaptive') { const m = row.efforts.includes('medium') ? 'medium' : row.efforts.filter((x) => x !== 'off').at(-1) ?? null; return { level: m, loweredFrom: m ? requested : null }; }
  const r = RANK.indexOf(requested);
  const below = row.efforts.filter((x) => RANK.indexOf(x) >= 0 && RANK.indexOf(x) <= r).sort((a, b) => RANK.indexOf(b) - RANK.indexOf(a))[0];
  return below ? { level: below, loweredFrom: requested } : { level: row.efforts[0] ?? null, loweredFrom: requested };
}

/** Is `level` an effort this row accepts? A row without a declared list defers to the gateway. */
export function effortOk(row, level) { return !row || !level || row.efforts.includes(level) || (row.reasoning && !row.declared); }

const choices = (row) => row.efforts.join(', ');

// ---------------------------------------------------------------- the host's config and CLI
function lay() { return install.layout(); }
async function readCfg(l = lay()) {
  let text;
  try { text = await readFile(l.config, 'utf8'); } catch { throw new Error(`the manager is not configured on this host (no ${l.config})`); }
  try { return JSON.parse(text); } catch (e) { throw new Error(`${l.config} is not valid JSON: ${e.message}`); }
}
export const configured = () => existsSync(lay().config);

function profileOf(manifest) { try { return manifest?.profile ? install.loadProfile(manifest.profile, install.SRC, install.resolveOverlay(undefined, { manifest })) : null; } catch { return null; } }

/** One OpenClaw CLI call with the manager's clean environment; throws the CLI's own error text, redacted and short. */
async function cli(args, { timeoutMs = 45_000, secrets = 'token' } = {}) {
  const l = lay();
  const manifest = install.readManifest(l);
  const rt = install.runtimeFor(l, manifest);
  if (!rt) throw new Error('no OpenClaw install on this host (drover manager setup installs one)');
  const r = await _deps.run(rt.node, [rt.mjs, ...args], { env: install.cliEnv(l, rt.node, { secrets, profile: profileOf(manifest) }), cwd: l.home, timeoutMs, okCodes: ANY_EXIT });
  if (r.code !== 0) throw new Error(redactEnvText(install.cliError(r, args)));
  try { return install.parseCliJson(r.stdout); } catch { return {}; }
}

// ---------------------------------------------------------------- saved defaults
async function readSaved(l = lay()) { return install.readUserSettings(l); }
async function writeSaved(l, settings) {
  if (!Object.keys(settings).length) { await rm(l.userSettings, { force: true }); return; }
  await mkdir(path.dirname(l.userSettings), { recursive: true });
  const tmp = `${l.userSettings}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify({ schema: 1, manager: settings }, null, 2) + '\n', { mode: 0o600 });
  await rename(tmp, l.userSettings);
}

// ---------------------------------------------------------------- per-conversation overrides
let chain = Promise.resolve();
/** Mutations of the two files run one at a time in this process. */
const serial = (fn) => { const next = chain.then(fn, fn); chain = next.catch(() => {}); return next; };

/** A conversation's key: the gateway lowercases the session key it derives from `user`, so A and a are one conversation there. */
const keyOf = (user) => String(user ?? '').trim().toLowerCase();

async function readOverrides() {
  try { const j = JSON.parse(await readFile(_deps.overridesFile(), 'utf8')); return j && typeof j.overrides === 'object' && j.overrides ? j.overrides : {}; }
  catch { return {}; }
}
async function writeOverrides(all) {
  const file = _deps.overridesFile();
  if (!Object.keys(all).length) { await rm(file, { force: true }); return; }
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify({ schema: 1, overrides: all }, null, 2) + '\n', { mode: 0o600 });
  await rename(tmp, file);
}

/** The gateway session key a chat-completions `user` lands on (gateway/http-utils resolveSessionKey: agent:<id>:openai-user:<user>, lowercased). */
export function sessionKeyFor(user, agentId = 'main') { return `agent:${agentId}:openai-user:${keyOf(user)}`; }
function agentIdOf(cfg) {
  const entries = cfg?.agents?.entries;
  if (entries && typeof entries === 'object') { const d = Object.entries(entries).find(([, v]) => v?.default === true)?.[0]; if (d) return d; }
  return 'main';
}

/** Set (level) or clear (null) the session's thinking level on the gateway. */
async function patchEffort(cfg, user, level) {
  await cli(['gateway', 'call', 'sessions.patch', '--params', JSON.stringify({ key: sessionKeyFor(user, agentIdOf(cfg)), thinkingLevel: level }), '--json', '--timeout', '30000'], { timeoutMs: 45_000 });
}

// ---------------------------------------------------------------- the view
function describe({ cfg, saved, override, thread, who }) {
  const catalog = catalogOf(cfg);
  const d = defaultsOf(cfg);
  const row = (ref) => catalog.find((r) => r.ref === ref) ?? null;
  const modelRef = override?.model ?? d.model;
  const eff = row(modelRef);
  const requested = override?.effort ?? d.effort;
  const clamp = clampEffort(eff, requested);
  return {
    thread, conversation: who,
    defaults: {
      model: d.model, effort: d.effort, fallbacks: d.fallbacks,
      saved: { ...(saved.model ? { model: saved.model } : {}), ...(saved.thinking ? { effort: saved.thinking } : {}) },
      source: { model: saved.model ? 'saved by you' : 'the install template', effort: saved.thinking ? 'saved by you' : 'the install template' },
    },
    override: override ? { ...(override.model ? { model: override.model } : {}), ...(override.effort ? { effort: override.effort } : {}), updatedAt: override.updatedAt ?? null, by: override.by ?? null } : null,
    effective: {
      model: modelRef, modelFrom: override?.model ? 'override' : 'default',
      effort: clamp.level, effortFrom: override?.effort ? 'override' : 'default', requestedEffort: requested ?? null, loweredFrom: clamp.loweredFrom,
      efforts: eff?.efforts ?? [...install.THINK_LEVELS], declared: eff?.declared ?? false,
    },
    catalog,
    levels: [...install.THINK_LEVELS],
  };
}

/** Plain-text lines for a view: the same wording in the TUI, the web UI and for an agent. */
export function viewLines(v) {
  const e = v.effective, d = v.defaults, o = v.override;
  const eff = (x) => x ?? 'the model\'s own';
  const lines = [
    `DEFAULT   ${d.model ?? '?'} at ${eff(d.effort)} effort  (${d.source.model === d.source.effort ? d.source.model : `model: ${d.source.model}, effort: ${d.source.effort}`}; fallbacks ${d.fallbacks.length ? d.fallbacks.join(', ') : 'none'})`,
    `EFFECTIVE ${e.model ?? '?'} at ${eff(e.effort)} effort in ${v.thread === 'main' ? 'the main conversation' : `thread ${v.thread}`}${v.conversation && v.conversation !== 'owner' ? ` (${v.conversation})` : ''}${e.loweredFrom ? `  (${e.loweredFrom} lowered: ${e.model.split('/').pop()} does not list it)` : ''}`,
    o ? `OVERRIDE  active here: ${[o.model ? `model ${o.model}` : null, o.effort ? `effort ${o.effort}` : null].filter(Boolean).join(', ')}  (/model default and /effort default clear it)` : 'OVERRIDE  none: this conversation inherits the defaults',
    `efforts for ${e.model?.split('/').pop() ?? 'this model'}: ${e.efforts.join(', ')}${e.declared ? '' : '  (not declared by the config; the gateway checks)'}`,
    'models:',
    ...v.catalog.map((r) => `  ${r.ref === e.model ? '▸' : ' '} ${r.ref}${r.default ? '  [default]' : ''}${r.fallback ? '  [fallback]' : ''}${r.reasoning ? '' : '  (no reasoning)'}`),
  ];
  return lines;
}

/**
 * Everything for one conversation. user is the gateway conversation (core/openclaw.js gatewayUser); who names whose it is
 * (owner, or the other actor). Reads only: the config, the saved defaults and the overrides file.
 */
function pack(cfg, saved, override, thread, who) {
  const v = describe({ cfg, saved, override, thread, who });
  return { configured: true, host: _deps.host?.() ?? null, ...v, text: viewLines(v).join('\n') };
}

export async function view({ user, thread = 'main', who = 'owner' } = {}) {
  const l = lay();
  if (!configured()) return { configured: false, host: _deps.host?.() ?? null, reason: `no ${l.config} on this host` };
  const cfg = await readCfg(l);
  return pack(cfg, await readSaved(l), (await readOverrides())[keyOf(user)] ?? null, thread, who);
}

/** What a send needs: the model ref for the header and the effort to hold on the gateway session. Nulls when no override. */
export async function requestFor(user) {
  const o = (await readOverrides())[keyOf(user)];
  // The file is Drover's own, but what goes into a header and a CLI argument is checked again, not trusted.
  return { model: typeof o?.model === 'string' && MODEL_REF.test(o.model) ? o.model : null, effort: normalizeEffort(o?.effort) };
}

/** Make the gateway session hold the override's effort (a session the gateway rolled over has lost it). Throws with the gateway's reason. */
export async function applyEffort(user, effort) {
  if (!effort) return;
  await patchEffort(await readCfg(), user, effort);
}

// ---------------------------------------------------------------- change one conversation
/**
 * Change one conversation's override. model and effort are what the user typed (or a reset word, which clears just that
 * part). Checked against the catalog and the combination before anything is written; the gateway session is patched
 * before the override is saved, so a refusal leaves everything as it was.
 */
export function setSession({ user, thread = 'main', who = 'owner', actor, model, effort, dryRun = false }) {
  return serial(async () => {
    if (model == null && effort == null) throw new Error('nothing to change: give a model, an effort, or both');
    const l = lay(); const cfg = await readCfg(l);
    const catalog = catalogOf(cfg); const d = defaultsOf(cfg);
    const all = await readOverrides(); const k = keyOf(user);
    const before = all[k] ?? null; const { updatedAt: _t, by: _b, ...cur } = before ?? {}; const next = { ...cur };
    let touchedEffort = false;
    if (model != null) { if (isResetWord(model)) delete next.model; else next.model = resolveModel(catalog, model).ref; }
    if (effort != null) {
      touchedEffort = true;
      if (isResetWord(effort)) delete next.effort;
      else { const lv = normalizeEffort(effort); if (!lv) throw new Error(`"${effort}" is not an effort level; choices: ${install.THINK_LEVELS.join(', ')}`); next.effort = lv; }
    }
    // The combination: an override effort must fit the model that will run (the override's, else the default's).
    const row = catalog.find((r) => r.ref === (next.model ?? d.model)) ?? null;
    if (next.effort && !effortOk(row, next.effort)) throw new Error(`${row.ref} does not take effort ${next.effort}; it takes ${choices(row)}`);
    const wantsPatch = touchedEffort && (before?.effort ?? null) !== (next.effort ?? null);
    const stamped = Object.keys(next).length ? { ...next, updatedAt: new Date(_deps.now()).toISOString(), by: actor ?? who } : null;
    const plan = { conversation: k, ...(wantsPatch ? { gateway: `sessions.patch thinkingLevel=${next.effort ?? null}` } : {}) };
    if (!dryRun) {
      if (wantsPatch) await patchEffort(cfg, user, next.effort ?? null);
      if (stamped) all[k] = stamped; else delete all[k];
      await writeOverrides(all);
    }
    const changed = [...(before?.model !== next.model ? ['model'] : []), ...(before?.effort !== next.effort ? ['effort'] : [])];
    return { ok: true, changed, dryRun, plan, ...pack(cfg, await readSaved(l), stamped, thread, who) };
  });
}

/** Clear a conversation's override: what is 'model', 'effort' or 'all' (default). */
export function resetSession({ user, thread = 'main', who = 'owner', actor, what = 'all', dryRun = false }) {
  const w = String(what ?? 'all').toLowerCase();
  if (!['model', 'effort', 'all'].includes(w)) return Promise.reject(new Error('what is model, effort or all'));
  return setSession({ user, thread, who, actor, dryRun, model: w === 'effort' ? undefined : 'default', effort: w === 'model' ? undefined : 'default' });
}

// ---------------------------------------------------------------- change the defaults
function requireOwner(actor) {
  if (!isOwnerClient(actor)) throw new Error('only the owner\'s own clients change the manager\'s defaults; an agent can change its own conversation (scope session)');
}

/**
 * Change the manager's default model and/or effort. Validated against the catalog and the combination, saved where
 * `drover manager setup` keeps it, then applied to the live config with the CLI's schema-checked `config set`; if that
 * refuses, the saved file is put back, so nothing is half changed. dryRun checks and returns the plan.
 */
export function setDefaults({ actor, model, effort, dryRun = false }) {
  return serial(async () => {
    requireOwner(actor);
    if (model == null && effort == null) throw new Error('nothing to change: give a model, an effort, or both');
    const l = lay(); const cfg = await readCfg(l);
    const catalog = catalogOf(cfg); const cur = defaultsOf(cfg);
    const saved = await readSaved(l); const next = { ...saved }; const sets = [];
    let ref = cur.model;
    if (model != null) { if (isResetWord(model)) throw new Error('use settings reset to put a default back to the template'); ref = resolveModel(catalog, model).ref; next.model = ref; sets.push({ path: 'agents.defaults.model.primary', value: ref }); }
    let level = cur.effort;
    if (effort != null) {
      const lv = normalizeEffort(effort);
      if (!lv) throw new Error(`"${effort}" is not an effort level; choices: ${install.THINK_LEVELS.join(', ')}`);
      level = lv; next.thinking = lv; sets.push({ path: 'agents.defaults.thinkingDefault', value: lv });
    }
    const row = catalog.find((r) => r.ref === ref) ?? null;
    if (level && !effortOk(row, level)) throw new Error(`${ref} does not take effort ${level}; it takes ${choices(row)}`);
    const plan = { sets: sets.map((s) => `${s.path} = ${JSON.stringify(s.value)}`), saved: l.userSettings, via: 'openclaw config set --batch-json' };
    if (dryRun) return { ok: true, dryRun: true, plan };
    await writeSaved(l, next);
    try { await cli(['config', 'set', '--batch-json', JSON.stringify(sets), '--json'], { secrets: 'none' }); }
    catch (e) { await writeSaved(l, saved).catch(() => {}); throw new Error(`the gateway config refused the change, nothing was saved: ${e.message}`); }
    return { ok: true, dryRun: false, plan, applied: true, note: 'written to the live config with openclaw config set and saved so drover manager setup keeps it' };
  });
}

/** Put the saved default(s) back to what the install template says: what is 'model', 'effort' or 'all'. */
export function resetDefaults({ actor, what = 'all', dryRun = false }) {
  return serial(async () => {
    requireOwner(actor);
    const w = String(what ?? 'all').toLowerCase();
    if (!['model', 'effort', 'all'].includes(w)) throw new Error('what is model, effort or all');
    const l = lay(); const cfg = await readCfg(l);
    const manifest = install.readManifest(l);
    if (!manifest) throw new Error('this manager was not installed by drover manager setup, so there is no template to go back to');
    const tmpl = install.expectedConfig({ manifest, live: cfg, lay: l, settings: {} });
    if (!tmpl) throw new Error('could not render the install template (profile or overlay missing); nothing changed');
    const t = defaultsOf(tmpl);
    const saved = await readSaved(l); const next = { ...saved }; const sets = [];
    if (w !== 'effort') { delete next.model; if (t.model) sets.push({ path: 'agents.defaults.model.primary', value: t.model }); }
    if (w !== 'model') { delete next.thinking; if (t.effort) sets.push({ path: 'agents.defaults.thinkingDefault', value: t.effort }); }
    const plan = { sets: sets.map((s) => `${s.path} = ${JSON.stringify(s.value)}`), saved: Object.keys(next).length ? l.userSettings : `${l.userSettings} removed` };
    if (dryRun) return { ok: true, dryRun: true, plan };
    await writeSaved(l, next);
    try { if (sets.length) await cli(['config', 'set', '--batch-json', JSON.stringify(sets), '--json'], { secrets: 'none' }); }
    catch (e) { await writeSaved(l, saved).catch(() => {}); throw new Error(`the gateway config refused the change, nothing was saved: ${e.message}`); }
    return { ok: true, dryRun: false, plan, applied: true };
  });
}
