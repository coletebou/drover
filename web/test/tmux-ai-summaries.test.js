import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { listWindows, SEP } from '../core/tmux.js';
import { compactWindow } from '../core/session-filter.js';
import { tmuxInventoryFallback } from '../core/cache.js';
import { stripsFor } from '../ui/lanes.js';
import { boardStrip } from '../core/native.js';
import { hasTmux, startPrivateTmux } from './private-tmux.js';

describe('tmux AI summaries (@ai_gist / @ai_state and sidecars)', () => {
  test('compactWindow preserves aiGist and aiState when present', () => {
    const out = compactWindow({
      target: 'work:1', session: 'work', index: 1, windowId: '@1', name: 'api',
      cmd: 'claude', cwd: '/home/dev/app', activityTs: 1000, panes: 2,
      aiGist: 'fixing cache invalidation', aiState: 'waiting-on-input',
      tail: ['noisy line'],
    });
    assert.equal(out.aiGist, 'fixing cache invalidation');
    assert.equal(out.aiState, 'waiting-on-input');
    assert.equal(out.tail, undefined);
  });

  test('tmuxInventoryFallback reads sibling .summary.txt sidecars for offline hosts', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'drover-inv-sum-'));
    try {
      const claudeDir = path.join(root, 'claude');
      const tailsDir = path.join(claudeDir, 'tmux-tails-box-a');
      await mkdir(tailsDir, { recursive: true });
      await writeFile(path.join(claudeDir, 'tmux-inventory-box-a.jsonl'),
        `${JSON.stringify({ host: 'box-a', session: 'feat/api', window_idx: 2, window_name: 'tests', active: true, panes: 1, cmd: 'claude', path: '/home/dev/api', pane_pid: 42, ts: 1700000000 })}\n`);
      await writeFile(path.join(tailsDir, 'feat_api__2.summary.txt'),
        '<!-- src:abcdef0123456789 -->\nAPI tests green, awaiting review · waiting-on-input\n');
      const inv = await tmuxInventoryFallback('box-a', root);
      assert.equal(inv.windows.length, 1);
      assert.equal(inv.windows[0].aiGist, 'API tests green, awaiting review');
      assert.equal(inv.windows[0].aiState, 'waiting-on-input');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('stripsFor and boardStrip propagate aiGist/aiState and use aiGist as headline fallback', () => {
    const now = Date.parse('2026-12-07T02:00:00Z');
    const hs = {
      host: 'box-a',
      sessions: [{ id: 's1', sessionId: 's1', live: true, engine: 'claude', name: 'worker', status: 'idle', tmux: 'work:@1.%1', cwd: '/home/dev/app', updatedAt: now }],
      windows: [{ target: 'work:1', session: 'work', index: 1, windowId: '@1', name: 'worker', aiGist: 'PR #42 ready to merge', aiState: 'done', agent: { engine: 'claude', sessionId: 's1' }, tail: [] }],
    };
    const [st] = stripsFor(hs, {}, now);
    assert.equal(st.aiGist, 'PR #42 ready to merge');
    assert.equal(st.aiState, 'done');
    const strip = boardStrip(st, 'box-a');
    assert.equal(strip.aiGist, 'PR #42 ready to merge');
    assert.equal(strip.aiState, 'done');
    assert.equal(strip.headline, 'PR #42 ready to merge');
  });

  test('real tmux: listWindows reads @ai_gist and @ai_state including separator characters', { skip: !hasTmux }, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'drover-ai-tmux-'));
    const server = await startPrivateTmux({ dir, session: 'ai-test', sessionArgs: ['-n', 'one'], restoreEnv: true });
    try {
      const wid = server.tmux(['display-message', '-p', '-t', 'ai-test:one', '#{window_id}']).stdout.trim();
      const gist = `compare a ${SEP} b`;
      assert.equal(server.tmux(['set-option', '-w', '-t', wid, '@ai_gist', gist]).status, 0);
      assert.equal(server.tmux(['set-option', '-w', '-t', wid, '@ai_state', 'waiting-on-input']).status, 0);
      const wins = await listWindows();
      const win = wins.find((w) => w.windowId === wid);
      assert.ok(win, 'found window');
      assert.equal(win.aiGist, gist);
      assert.equal(win.aiState, 'waiting-on-input');
    } finally {
      await server.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
