import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Chess } from 'chess.js';
import { Match } from '../game.js';

const engine = { stop() {}, quit() {}, bestMove: () => new Promise(() => {}) };
const open = (t, dataDir = mkdtempSync(join(tmpdir(), 'chess-'))) => {
  const m = new Match({ dataDir, restartMs: 1, engine });
  m.dir = dataDir;
  t.after(() => m.close());
  return m;
};
test('interrupted game resumes paused, with moves, comments and clocks', async (t) => {
  const m = open(t);
  m.startTournament({ time: '30+30' });
  m.claudeMove({ move: 'e4', comment: 'Open {game}.', model: 'claude-test-1', effort: 'medium' });
  m.play('stockfish', 'e7e5');
  await sleep(60);
  m.close();
  const again = open(t, m.dir);
  assert.equal(again.game, m.game);
  assert.deepEqual(again.view().san, ['e4', 'e5']);
  assert.ok(again.paused && again.elapsed() >= 55);
  assert.throws(() => again.play('claude', 'Nf3'), /paused/);
  again.resume();
  again.play('claude', 'Nf3');
  assert.ok(again.clock.w < 1_830_000 && again.clock.w > 1_829_000);
  const rows = again.store.moves(again.game);
  assert.ok(rows[2].think_ms >= 55);
  assert.equal(rows[0].comment, 'Open {game}.');
  again.resign('claude');
  const pgn = again.store.allPgn();
  assert.match(pgn, /Open \(game\)\./);
  assert.match(pgn, /TimeControl "1800\+30"/);
  const check = new Chess();
  check.loadPgn(pgn);
  assert.equal(check.history().length, 3);
});

test('running out of time loses, pausing stops the clock, first moves are free', async (t) => {
  const m = open(t);
  m.restartMs = 10_000;
  m.newGame({ w: 'you', b: 'claude' }, '1+0');
  m.clock.w = m.clock.b = 80;
  await sleep(120);
  m.play('you', 'e4');
  await sleep(120);
  m.play('claude', 'e5');
  assert.equal(m.clock.w, 80);
  m.pause();
  await sleep(120);
  assert.equal(m.result, null);
  m.resume();
  await sleep(120);
  assert.equal(m.result.reason, 'timeout');
  assert.equal(m.result.winner, 'b');
  assert.equal(m.view().clock.w, 0);
  assert.equal(m.store.game(m.game).winner, 'claude');
  assert.throws(() => m.newGame(undefined, '0+5'), /30\+30/);
  m.newGame(undefined, 'none');
  assert.equal(m.view().clock, null);
});

test('90 games: levels, colors, pause, records, stop at the end', async (t) => {
  const m = open(t);
  const levels = [1400, 1600, 1800, 2000, 2200, 2500, 2900, 3190, 'full'];
  m.startTournament({ name: 'fable-max', levels });
  assert.throws(() => m.newGame(), /Leave/);
  assert.throws(() => m.configureEngine({ elo: 2000 }), /Leave/);
  m.leaveTournament();
  m.continueTournament();
  for (let i = 0; i < 90; i++) {
    const { number, elo } = { number: m.tournament.played + 1, elo: m.engineSettings.full ? 'full' : m.engineSettings.elo };
    assert.equal(number, i + 1);
    assert.equal(elo, levels[Math.floor(i / 10)]);
    assert.equal(m.seats[i % 2 ? 'b' : 'w'], 'claude');
    m.resign(i % 10 < 3 ? 'stockfish' : 'claude');
    const game = m.game;
    while (i < 89 && m.game === game) await sleep(1);
  }
  await sleep(20);
  const v = m.view();
  assert.equal(v.restartIn, null);
  assert.ok(v.tournament.done && !v.tournament.active);
  for (const l of v.tournament.levels) assert.deepEqual([l.wins, l.draws, l.losses], [3, 0, 7]);
  const count = (q) => m.store.db.prepare(q).get().n;
  assert.equal(count("SELECT COUNT(*) n FROM games WHERE status = 'finished' AND tournament_id = 1"), 90);
  assert.equal(count('SELECT COUNT(DISTINCT tournament_game) n FROM games WHERE status = \'finished\''), 90);
  m.newGame({ w: 'you', b: 'claude' });
});

test('records the model per move and per game, and upgrades an older database', (t) => {
  const m = open(t);
  m.newGame({ w: 'claude', b: 'stockfish' });
  assert.throws(() => m.claudeMove({ move: 'e4' }), /model ID/);
  assert.throws(() => m.claudeMove({ move: 'e4', model: 'Claude' }), /model ID/);
  assert.throws(() => m.claudeMove({ move: 'e4', model: 'claude-opus-5' }), /Effort/);
  const play = (move, model, effort) => m.claudeMove({ move, model, effort });
  play('e4', 'claude-opus-5', 'low');
  m.play('stockfish', 'e5');
  play('Nf3', 'claude-opus-5-6', 'high');
  m.play('stockfish', 'd6');
  play('d4', 'claude-opus-5', 'low');
  assert.equal(m.view().model, 'claude-opus-5');
  assert.deepEqual(m.store.moves(m.game).map((r) => r.model), ['claude-opus-5', null, 'claude-opus-5-6', null, 'claude-opus-5']);
  m.resign('claude');
  assert.equal(m.store.game(m.game).claude_model, 'claude-opus-5, claude-opus-5-6');
  assert.match(m.store.allPgn(), /White "Opus 5, low, with engine"[\s\S]*changed setup/);
  assert.equal(m.store.game(m.game).claude_effort, 'low, high');
  assert.equal(m.store.db.prepare('SELECT losses FROM model_scores').get().losses, 1);
  m.store.db.exec('DROP VIEW model_scores; DROP VIEW game_tokens; ALTER TABLE moves DROP COLUMN model; ALTER TABLE games DROP COLUMN claude_model; ALTER TABLE moves DROP COLUMN effort; ALTER TABLE games DROP COLUMN claude_effort');
  m.close();
  const old = open(t, m.dir);
  assert.equal(old.store.moves(m.game).length, 5);
  assert.equal(old.store.moves(m.game)[0].model, null);
  assert.equal(old.standings.length, 0, 'mixed games stay out of the standings');
});

test('no engine help is enforced, fixed for the tournament and recorded', async (t) => {
  const m = open(t);
  m.startTournament({ time: '10+0', help: false });
  assert.equal(m.claudeView().engineHelp, false);
  await assert.rejects(m.claudeSearch({ ms: 50 }), /No engine help/);
  m.setHelp(true);
  const first = m.game;
  m.claudeMove({ move: 'e4', model: 'claude-test-1', effort: 'max' });
  m.play('stockfish', 'e5');
  m.close();
  const again = open(t, m.dir);
  again.resume();
  await assert.rejects(again.claudeSearch({ ms: 50 }), /No engine help/);
  again.resign('claude');
  while (again.game === first) await sleep(1);
  assert.equal(again.help, false);
  assert.equal(again.store.game(first).engine_help, 0);
  assert.match(again.store.allPgn(), /"Test 1, max, no engine"/);
  assert.equal(again.store.db.prepare('SELECT engine_help FROM model_scores').get().engine_help, 0);
  again.leaveTournament();
  assert.equal(again.help, true);
});

test('several named tournaments: own settings, one player each, continue any', (t) => {
  const m = open(t);
  m.restartMs = 60_000;
  assert.throws(() => m.startTournament({ levels: [3400] }), /3190.*full/);
  assert.throws(() => m.startTournament({ levels: [] }), /levels/);
  assert.throws(() => m.startTournament({ perLevel: 0 }), /per level/);
  assert.throws(() => m.startTournament({ time: '5' }), /Time/);
  const move = (model, effort) => m.claudeMove({ move: 'e4', model, effort, session: 's1' });
  m.startTournament({ name: 'fable-max', levels: [1400, 'full'], perLevel: 2, time: '5+0', help: false });
  move('claude-fable-5-2', 'max');
  assert.throws(() => m.startTournament({ name: 'x' }), /Leave/);
  m.leaveTournament();
  m.startTournament({ name: 'opus-max', levels: [2000], perLevel: 4, time: '10+0' });
  assert.equal(m.clock.base, 600_000);
  move('claude-opus-5-6', 'max');
  m.resign('stockfish');
  m.leaveTournament();
  m.continueTournament({ id: 1 });
  assert.deepEqual([m.tournament.name, m.clock.base, m.help, m.engineSettings.elo], ['fable-max', 300_000, false, 1400]);
  assert.throws(() => move('claude-fable-5-2', 'high'), /max effort/);
  assert.ok(m.paused && m.view().error);
  m.resume();
  move('claude-fable-5-2', 'max');
  assert.deepEqual(m.view().tournaments.map((x) => [x.id, x.name, x.played, x.total, x.points, x.model]),
    [[2, 'opus-max', 1, 4, 1, 'claude-opus-5-6'], [1, 'fable-max', 0, 4, 0, 'claude-fable-5-2']]);
  assert.match(m.store.allPgn(2), /Event "opus-max \(#2\)"/);
  assert.equal(m.store.allPgn(1).trim(), '');
  assert.equal(m.claudeView().tournament.levels, undefined);
});

test('the clock pauses when the playing session stops, also after a server restart', (t) => {
  const m = open(t);
  m.newGame({ w: 'claude', b: 'you' }, '5+0');
  m.claudeMove({ move: 'e4', model: 'claude-test-1', effort: 'max', session: 's1' });
  assert.equal(m.sessionStopped({ session: 'other', why: 'Stop' }).paused, false);
  assert.equal(m.sessionStopped({ why: 'Stop' }).paused, false);
  assert.equal(m.sessionStopped({ session: 's1', why: 'rate_limit' }).paused, true);
  assert.match(m.store.sql("SELECT detail FROM events WHERE type = 'paused'").get().detail, /rate_limit/);
  m.close();
  const again = open(t, m.dir);
  assert.ok(again.paused);
  again.resume();
  assert.equal(again.sessionStopped({ session: 's1', why: 'Stop' }).paused, true);
});
