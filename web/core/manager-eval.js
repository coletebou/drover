// Manager eval: the same questions at several thinking levels, timed and graded against the live daemon.
//
// Each level gets a conversation of its own (thread `eval-<run>-<level>`) with a per-conversation override
// (openclaw.settings.set, scope session), so the manager's defaults and the owner's main conversation are never
// touched. The level `default` sets nothing: it is the manager as installed. Timings come from the `manager` events
// the daemon streams (start, delta, done); answers to the fact questions are graded against this daemon's own host
// (host.identity, native.summary, host.version) read just before and just after the question, so a session that
// changed state in between does not fail it.
//
// Pure of I/O: `op(name, args)` calls the daemon and `subscribe(onManager)` delivers its `manager` events. The CLI
// (`drover manager eval`) passes the real ones; test/manager-eval.test.js passes fakes.

export const DEFAULT_LEVELS = ['low', 'medium', 'high', 'default'];

const numbers = (text) => [...String(text).matchAll(/\d+/g)].map((m) => Number(m[0]));

/**
 * The built-in questions. text is a string or (truth) => string; grade(answer, before, after) -> boolean; a question
 * without a grade is timed and its answer kept, never marked right or wrong.
 *
 * The fact questions name the machine the eval runs from. A fleet-wide count would not do: the manager answers from
 * its own host's board, and two hosts' boards need not list the same machines.
 */
export const QUESTIONS = [
  { key: 'ack', text: 'Reply with exactly the two letters: ok', grade: (a) => String(a).toLowerCase().replace(/[^a-z]/g, '') === 'ok' },
  { key: 'sum', text: 'What is 17 times 23? Reply with the number only, and use no tools.', grade: (a) => numbers(a)[0] === 391 },
  { key: 'waiting', text: (t) => `How many sessions on the host ${t.host} are waiting on the owner right now? Reply with the number only.`, grade: (a, t0, t1) => [t0.waiting, t1.waiting].includes(numbers(a)[0]) },
  { key: 'commit', text: (t) => `Which git commit is the Drover daemon on the host ${t.host} running right now? Reply with the 7-character short hash only.`, grade: (a, t0, t1) => [t0.commit, t1.commit].some((c) => c && String(a).toLowerCase().includes(c)) },
  { key: 'judgement', text: 'In one sentence: what is the single most important thing waiting on the owner right now?', grade: null },
];

/** Questions from a file: [{ key, text, expect? }], where expect is a case-insensitive regular expression. */
export function questionsFrom(list) {
  if (!Array.isArray(list) || !list.length) throw new Error('the questions file must hold a non-empty array of { key, text, expect? }');
  return list.map((q, i) => {
    if (!q || typeof q.key !== 'string' || !q.key || typeof q.text !== 'string' || !q.text) throw new Error(`question ${i + 1} needs a key and a text`);
    let re = null;
    if (q.expect !== undefined) { try { re = new RegExp(q.expect, 'i'); } catch (e) { throw new Error(`question ${q.key}: expect is not a regular expression (${e.message})`); } }
    return { key: q.key, text: q.text, grade: re ? (a) => re.test(String(a)) : null };
  });
}

/**
 * What the fact questions are graded against: this daemon's own host, from host.identity (its name), native.summary
 * (its `local` row) and host.version (its commit).
 */
export function truthFrom(summary, version, identity) {
  const hosts = Array.isArray(summary?.hosts) ? summary.hosts : [];
  const here = hosts.find((h) => h.name === 'local') ?? null;
  return {
    host: typeof identity?.host === 'string' && identity.host ? identity.host : 'this machine',
    waiting: here ? here.waiting ?? 0 : null,
    commit: String(version?.checkout?.commit ?? '').slice(0, 7).toLowerCase() || null,
  };
}

const median = (xs) => { const s = xs.filter((x) => x !== null && x !== undefined).sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; };

/** One line per level: how many answered, how many graded answers were right, median and worst timings (ms). */
export function summarize(rows, levels) {
  return levels.map((level) => {
    const mine = rows.filter((r) => r.level === level);
    const answered = mine.filter((r) => !r.error);
    const graded = answered.filter((r) => r.correct !== null);
    return {
      level, asked: mine.length, answered: answered.length, graded: graded.length, correct: graded.filter((r) => r.correct).length,
      medianFirstMs: median(answered.map((r) => r.firstMs)), medianDoneMs: median(answered.map((r) => r.doneMs)),
      maxDoneMs: answered.reduce((m, r) => Math.max(m, r.doneMs ?? 0), 0) || null,
    };
  });
}

/**
 * Run the eval. Returns { run, levels, threads, skipped, rows, summary }.
 *   op(name, args) -> the op's result, throwing when the daemon refuses
 *   subscribe(onManager) -> close(); onManager gets each `manager` event's data ({ thread, phase, text, error })
 * A level the gateway refuses (an effort the model does not offer) is skipped with its reason and the rest run.
 * Every override this run set is cleared at the end, also when it fails part way.
 */
export async function runEval({ op, subscribe, levels = DEFAULT_LEVELS, questions = QUESTIONS, timeoutMs = 240_000, run = String(Date.now()).slice(-6), now = Date.now, onRow = () => {}, onNote = () => {} }) {
  if (typeof op !== 'function' || typeof subscribe !== 'function') throw new Error('runEval needs op and subscribe');
  if (!levels.length) throw new Error('no levels to run');
  const threads = Object.fromEntries(levels.map((l) => [l, `eval-${run}-${l}`]));
  const waiting = new Map();   // thread -> the question in flight on it
  const close = subscribe((ev) => {
    const w = waiting.get(ev?.thread);
    if (!w) return;
    if (ev.phase === 'delta' && ev.text && w.firstMs === null) w.firstMs = now() - w.t0;
    if (ev.phase === 'done') w.finish({ doneMs: now() - w.t0, answer: String(ev.text ?? '').trim(), error: null });
    if (ev.phase === 'error') w.finish({ doneMs: now() - w.t0, answer: '', error: String(ev.error ?? 'the manager reported an error').slice(0, 200) });
  });
  const truth = async () => truthFrom(await op('native.summary', {}), await op('host.version', {}), await op('host.identity', {}));
  const ask = (thread, text) => new Promise((resolve) => {
    const w = { t0: now(), firstMs: null, sentMs: null };
    const timer = setTimeout(() => w.finish({ doneMs: null, answer: '', error: 'timed out' }), timeoutMs);
    w.finish = (end) => { clearTimeout(timer); waiting.delete(thread); resolve({ sentMs: w.sentMs, firstMs: w.firstMs, ...end }); };
    waiting.set(thread, w);
    op('sessions.message', { id: 'manager', text, wait: false, thread }).then(() => { w.sentMs = now() - w.t0; }, (e) => w.finish({ doneMs: null, answer: '', error: `not sent: ${String(e?.message ?? e).slice(0, 200)}` }));
  });

  const ready = [], skipped = [], overridden = [], rows = [];
  try {
    for (const level of levels) {
      try {
        const r = level === 'default' ? await op('openclaw.settings', { thread: threads[level] }) : await op('openclaw.settings.set', { thread: threads[level], effort: level });
        if (level !== 'default') overridden.push(level);
        ready.push(level);
        onNote(`${threads[level]}: ${r?.effective?.model ?? 'model unknown'} at ${r?.effective?.effort ?? level}`);
      } catch (e) {
        skipped.push({ level, reason: String(e?.message ?? e).slice(0, 300) });
        onNote(`${level}: skipped (${String(e?.message ?? e).slice(0, 200)})`);
      }
    }
    for (const q of questions) {
      for (const level of ready) {
        const before = await truth();
        const res = await ask(threads[level], typeof q.text === 'function' ? q.text(before) : q.text);
        const after = await truth();
        let correct = null;
        if (q.grade && !res.error) { try { correct = Boolean(q.grade(res.answer, before, after)); } catch { correct = false; } }
        const row = { q: q.key, level, ...res, correct };
        rows.push(row); onRow(row);
      }
    }
  } finally {
    close?.();
    for (const level of overridden) { try { await op('openclaw.settings.reset', { thread: threads[level] }); } catch (e) { onNote(`${threads[level]}: override not cleared (${String(e?.message ?? e).slice(0, 120)})`); } }
  }
  return { run, levels: ready, threads, skipped, rows, summary: summarize(rows, ready) };
}

const secs = (ms) => (ms === null || ms === undefined ? '-' : (ms / 1000).toFixed(1));

/** The result as plain lines: one per level, then the skipped levels and any wrong or failed answers. */
export function formatReport(result) {
  const lines = ['level      answered  correct  first s (median)  done s (median)  done s (worst)'];
  for (const s of result.summary) lines.push(`${s.level.padEnd(10)} ${`${s.answered}/${s.asked}`.padEnd(9)} ${`${s.correct}/${s.graded}`.padEnd(8)} ${secs(s.medianFirstMs).padEnd(17)} ${secs(s.medianDoneMs).padEnd(16)} ${secs(s.maxDoneMs)}`);
  for (const s of result.skipped) lines.push(`skipped ${s.level}: ${s.reason}`);
  for (const r of result.rows) {
    if (r.error) lines.push(`${r.q} at ${r.level}: ${r.error}`);
    else if (r.correct === false) lines.push(`${r.q} at ${r.level}: answered "${r.answer.slice(0, 80)}", which does not match the daemon`);
  }
  return lines.join('\n');
}
