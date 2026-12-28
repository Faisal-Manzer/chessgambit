import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Match } from '../game.js';
import { modelName } from '../players.js';
import { tokensPerMove } from '../.claude/hooks/record-tokens.js';

const engine = { stop() {}, quit() {}, bestMove: () => new Promise(() => {}), name: 'Stockfish 19', threads: 2 };
const open = (t, dataDir = mkdtempSync(join(tmpdir(), 'chess-'))) => {
  const m = new Match({ dataDir, restartMs: 60_000, engine });
  m.dir = dataDir;
  t.after(() => m.close());
  return m;
};

test('model names', () => {
  assert.equal(modelName('claude-fable-5-2'), 'Fable 5.2');
  assert.equal(modelName('claude-opus-5-6[1m]'), 'Opus 5.6');
  assert.equal(modelName('claude-opus-5'), 'Opus 5');
  assert.equal(modelName('claude-haiku-4-5-20251001'), 'Haiku 4.5');
});

test('each setup is its own player, with full details of the game', (t) => {
  const m = open(t);
  const game = (effort, help, toolUseId) => {
    m.newGame({ w: 'claude', b: 'stockfish' }, '10+0', help);
    m.claudeMove({ move: 'e4', model: 'claude-fable-5-2', effort, session: 's1', toolUseId, client: 'claude-code 2.1.358' });
    m.play('stockfish', 'e5');
    m.resign('stockfish');
    return m.game;
  };
  const id = game('max', false, 'toolu_1');
  game('high', false, 'toolu_2');
  game('max', true, 'toolu_3');
  const names = m.standings.map((s) => s.player);
  for (const n of ['Fable 5.2, max, no engine', 'Fable 5.2, high, no engine', 'Fable 5.2, max, with engine', 'Stockfish 1320']) assert.ok(names.includes(n), n);
  assert.equal(m.standings.find((s) => s.player === 'Stockfish 1320').losses, 3);

  assert.equal(m.recordTokens([{ toolUseId: 'toolu_1', requests: 2, input: 4, cacheWrite: 10, cacheRead: 20, output: 300, thinking: 250 }]), 1);
  assert.throws(() => m.recordTokens([{ toolUseId: 'toolu_1', output: -1 }]), /Bad token/);
  assert.deepEqual(m.store.tokens(id), { total: 334, input: 14, cached: 20, output: 300, thinking: 250 });
  assert.equal(m.view().tokens, null, 'the current game has no counts yet');
  m.recordTokens([{ toolUseId: 'toolu_3', requests: 1, input: 1, cacheWrite: 2, cacheRead: 3, output: 4, thinking: 0 }]);
  assert.equal(m.view().tokens.total, 10, 'counts arriving after the game ended are shown');
  const [move] = m.store.moves(id);
  assert.deepEqual([move.thinking_tokens, move.output_tokens, move.session_id, move.client], [250, 300, 's1', 'claude-code 2.1.358']);
  const row = m.store.game(id), env = JSON.parse(row.environment);
  assert.equal(env.player.name, 'Stockfish 19');
  assert.ok(env.cpu && env.node && row.instructions_hash);
  assert.match(m.store.sql('SELECT text FROM instructions').get().text, /playing chess/);
  assert.match(row.pgn, /WhiteModel "claude-fable-5-2"/);

  m.store.db.exec('UPDATE moves SET player_id = NULL; UPDATE games SET white_player_id = NULL, black_player_id = NULL');
  m.close();
  assert.equal(open(t, m.dir).standings.length, 4, 'older games get players on start');
});

test('token counts: repeated log lines count once, refused moves carry over', () => {
  const say = (id, thinking, ...content) => ({ type: 'assistant', message: { id, content, usage: { input_tokens: 1, output_tokens: thinking + 10, output_tokens_details: { thinking_tokens: thinking } } } });
  const move = (id) => ({ type: 'tool_use', name: 'mcp__chessgambit__make_move', id });
  const result = (id, is_error) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error }] } });
  const log = [say('a', 100, { type: 'thinking' }), say('a', 100, move('t1')), result('t1', true), say('b', 50, move('t2')), result('t2', false), say('c', 5, move('t3'))];
  const rows = tokensPerMove(log.map((l) => JSON.stringify(l)).join('\n') + '\n{"cut off');
  assert.deepEqual(rows.map((r) => [r.toolUseId, r.requests, r.thinking, r.output]), [['t2', 2, 150, 170], ['t3', 1, 5, 15]]);
});
