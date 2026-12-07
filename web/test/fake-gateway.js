// A stand-in OpenClaw gateway for tests and the dev world (test/devworld.js): loopback, bearer checked, the
// OpenAI-compatible /v1/chat/completions the manager adapter calls. stream: true answers with SSE chunks a few
// words at a time, the way the real gateway streams; a message starting "fail " gets a 500; "slow " streams over
// about 8 seconds. A conversation other than the owner's main one (user drover:<DROVER_OWNER>) is named in
// the reply. GET / answers 401 like the real gateway (core/openclaw.js alive() only needs an answer).
//   node test/fake-gateway.js [--port 18799] [--token dev]
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { OWNER } from '../core/owner.js';

const REPLIES = [
  'Two sessions are waiting on you: **demo-build** wants to run `npm test` (a permission prompt) and **demo-review** asked which fixtures to cover. demo-work is busy on the parser.',
  'Nothing finished since your last look. demo-idle stopped 20 minutes ago after pushing its branch.',
  'All machines answer. The local box is the only one with work in flight.',
];

/** Start it; resolves { port, close, requests, sessions, calls } (requests: the bodies it got, newest last; calls: the model header and held thinking level of each). replies: what it says, in turn. */
export async function startFakeGateway({ port = 0, token = 'dev', delayMs = 60, replies = REPLIES, models = null } = {}) {
  const requests = [];
  // What the real gateway keeps per conversation and per request, for the model/effort tests: sessions[key].thinkingLevel
  // (set through sessions.patch, here POST /__patch from the fake CLI), and for every chat request the x-openclaw-model
  // header, the session key `user` lands on and the level that session holds. models: the agent's model policy; a header
  // naming another model is refused with 400 like the real gateway ("Model '<ref>' is not allowed for agent 'main'.").
  const sessions = {}, calls = [];
  let n = 0;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      if (req.url === '/__patch' && req.method === 'POST') {
        if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'bad token' } })); return; }
        let p; try { p = JSON.parse(body); } catch { res.writeHead(400); res.end(); return; }
        if (typeof p.key !== 'string' || !/^agent:[a-z0-9_-]+:/.test(p.key)) { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'invalid sessions.patch params: key' } })); return; }
        sessions[p.key] = { ...(sessions[p.key] ?? {}), thinkingLevel: p.thinkingLevel ?? null };
        res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, key: p.key, entry: sessions[p.key] })); return;
      }
      if (req.url === '/' || req.url === '') { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"error":"unauthorized"}'); return; }
      if (req.url !== '/v1/chat/completions' || req.method !== 'POST') { res.writeHead(404); res.end(); return; }
      if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'bad token' } })); return; }
      let j; try { j = JSON.parse(body); } catch { res.writeHead(400); res.end(); return; }
      requests.push(j);
      const model = req.headers['x-openclaw-model'] ?? null;
      const key = `agent:main:openai-user:${String(j.user ?? '').toLowerCase()}`;
      calls.push({ user: j.user, key, model, thinking: sessions[key]?.thinkingLevel ?? null });
      if (model && models && !models.includes(model)) { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: `Model '${model}' is not allowed for agent 'main'.`, type: 'invalid_request_error' } })); return; }
      const text = String(j.messages?.at(-1)?.content ?? '');
      if (/^fail /i.test(text)) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'model overloaded' } })); return; }
      const reply = /^whoami/i.test(text) ? `running ${model ?? 'the default model'} at ${sessions[key]?.thinkingLevel ?? 'the default effort'}` : /^echo /i.test(text) ? text.slice(5) : `${replies[n++ % replies.length]}${j.user && j.user !== `drover:${OWNER}` ? `\n\n(conversation ${j.user})` : ''}`;
      if (!j.stream) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ model: 'openclaw/default', choices: [{ message: { role: 'assistant', content: reply } }] })); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
      const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id: 'chatcmpl_fake', object: 'chat.completion.chunk', model: 'openclaw/default', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      const words = reply.match(/\S+\s*/g) ?? [];
      const step = /^slow /i.test(text) ? Math.max(delayMs, Math.round(8000 / Math.max(1, words.length / 3))) : delayMs;
      res.write(chunk({ role: 'assistant' }));
      let i = 0;
      const tick = () => {
        if (res.destroyed) return;
        if (i < words.length) { res.write(chunk({ content: words.slice(i, i + 3).join('') })); i += 3; setTimeout(tick, step); return; }
        res.write(chunk({}, 'stop')); res.end('data: [DONE]\n\n');
      };
      setTimeout(tick, step * 3);   // the real gateway thinks for a moment before the first token
    });
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return { port: server.address().port, requests, sessions, calls, close: () => new Promise((r) => server.close(r)) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i >= 0 ? process.argv[i + 1] : d; };
  const g = await startFakeGateway({ port: Number(arg('port', 18799)), token: arg('token', 'dev') });
  console.log(`fake OpenClaw gateway on http://127.0.0.1:${g.port} (token "${arg('token', 'dev')}")`);
}
