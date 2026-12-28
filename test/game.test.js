import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Match } from '../game.js';

const setup = (t, engine = {}) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'chess-'));
  const m = new Match({ dataDir, restartMs: 40, engine: { stop() {}, quit() {}, bestMove: () => new Promise(() => {}), ...engine } });
  m.dir = dataDir;
  t.after(() => m.close());
  return m;
};
const line = (m, moves) => moves.split(' ').forEach((mv) => m.play(m.toMove(), mv));

test('mate scores, saves PGN, restarts with colors swapped', async (t) => {
  const m = setup(t);
  line(m, 'f3 e5 g4 Qh4#');
  assert.equal(m.result.score, '0-1');
  assert.deepEqual(m.scores['claude-you'], { you: 0, claude: 1, draws: 0 });
  assert.match(m.store.allPgn(), /Qh4# \{.*\} 0-1\n$/s);
  assert.throws(() => m.play('you', 'a3'), /over/);
  await sleep(80);
  assert.equal(m.game, 2);
  assert.deepEqual(m.seats, { w: 'claude', b: 'you' });
  assert.throws(() => m.play('claude', 'e4', { game: 1 }), /Current game is 2/);
});

test('draws: repetition and stalemate', (t) => {
  const m = setup(t);
  line(m, 'Nf3 Nf6 Ng1 Ng8 Nf3 Nf6 Ng1 Ng8');
  assert.equal(m.result.reason, 'threefold repetition');
  assert.equal(m.scores['claude-you'].draws, 1);
  m.newGame();
  line(m, 'e3 a5 Qh5 Ra6 Qxa5 h5 h4 Rah6 Qxc7 f6 Qxd7+ Kf7 Qxb7 Qd3 Qxb8 Qh7 Qxc8 Kg6 Qe6');
  assert.equal(m.result.reason, 'stalemate');
});

test('wrong turn and illegal moves are rejected', (t) => {
  const m = setup(t);
  assert.throws(() => m.play('claude', 'e5'), /turn/);
  assert.throws(() => m.play('you', { from: 'e2', to: 'e5' }), { status: 422 });
  m.play('you', 'e4');
  assert.throws(() => m.play('claude', 'Ke7'), /Illegal/);
  assert.equal(m.illegal, 1);
});

test('late engine reply from an abandoned game is dropped', async (t) => {
  const replies = [];
  const m = setup(t, { bestMove: () => new Promise((r) => replies.push(r)) });
  m.newGame({ w: 'stockfish', b: 'you' });
  m.newGame({ w: 'stockfish', b: 'you' });
  replies[0]({ move: 'a2a3', lines: [] });
  await sleep(5);
  assert.equal(m.view().san.length, 0);
  replies[1]({ move: 'e2e4', lines: [] });
  await sleep(5);
  assert.deepEqual(m.view().san, ['e4']);
});

test('engine failure is reported, settings validated, match survives restart', async (t) => {
  const m = setup(t, { bestMove: async () => { throw new Error('boom'); } });
  m.newGame({ w: 'stockfish', b: 'claude' });
  await sleep(5);
  assert.match(m.view().error, /boom/);
  assert.throws(() => m.configureEngine({ elo: 100 }), /1320/);
  assert.ok(m.paused);
  m.resign('claude');
  m.close();
  const again = new Match({ dataDir: m.dir, engine: m.engine });
  t.after(() => again.close());
  assert.equal(again.scores['claude-stockfish'].stockfish, 1);
});

test('analysis bar reaches the browser view, never Claude', async (t) => {
  const m = setup(t);
  m.analyst = { stop() {}, quit() {}, evaluate: async () => ({ cp: 4242 }) };
  m.play('you', 'e4');
  await sleep(5);
  assert.deepEqual(m.view().eval, { cp: 4242 });
  assert.doesNotMatch(JSON.stringify(m.claudeView()), /4242|eval/);
  assert.equal(m.store.moves(m.game)[0].eval_cp, 4242);
});
