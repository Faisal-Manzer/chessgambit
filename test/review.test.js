import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Chess } from 'chess.js';
import { classify } from '../review.js';
import { Match } from '../game.js';
import { Stockfish } from '../stockfish.js';

const at = (line) => { const c = new Chess(); line.split(' ').forEach((m) => c.move(m)); return c.fen(); };
const line = (cp, move) => ({ cp, pv: [move] });
const rate = (fen, uci, lines, cp, previousTo) => classify({ fen, uci, before: { cp: lines[0].cp, lines }, after: { cp }, previousTo }).quality;

test('rates moves by winning chance given away', () => {
  const start = new Chess().fen(), top = [line(30, 'e2e4'), line(25, 'd2d4')];
  assert.equal(rate(start, 'e2e4', top, 30), 'best');
  for (const [cp, quality] of [[20, 'excellent'], [-10, 'good'], [-60, 'inaccuracy'], [-140, 'mistake'], [-400, 'blunder']])
    assert.equal(rate(start, 'g1h3', top, cp), quality);
  assert.equal(rate(start, 'e2e4', [line(30, 'e2e4'), line(-200, 'd2d4')], 30), 'great');
});

test('a queen sacrifice that works is brilliant, a plain recapture is not special', () => {
  const legal = at('e4 e5 Nf3 d6 Bc4 Bg4 Nc3 g6');
  assert.equal(rate(legal, 'f3e5', [line(250, 'f3e5'), line(40, 'd2d3')], 250), 'brilliant');
  assert.equal(rate(legal, 'f3e5', [line(250, 'd2d3'), line(40, 'h2h3')], -500), 'blunder');
  const take = at('e4 d5 exd5');
  assert.equal(rate(take, 'd8d5', [line(-30, 'd8d5'), line(200, 'g8f6')], -30, 'd5'), 'best');
});

test('records positions, searches and ratings, and catches up after a restart', { timeout: 30_000 }, async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'chess-'));
  const make = (analyst) => new Match({ dataDir, restartMs: 60_000, engine: new Stockfish({ threads: 1 }), analyst });
  const first = make(null);
  first.newGame({ w: 'claude', b: 'you' });
  const { lines } = await first.claudeSearch({ ms: 100, lines: 2 });
  assert.equal(lines.length, 2);
  for (const [p, m] of [['claude', 'f3'], ['you', 'e5'], ['claude', 'g4'], ['you', 'Qh4#']]) first.play(p, m);
  const { game } = first;
  first.close();
  const m = make(new Stockfish({ threads: 1, lines: 2 }));
  t.after(() => m.close());
  while (m.working) await new Promise((r) => setTimeout(r, 50));
  const rows = m.store.moves(game);
  assert.equal(m.store.positions(game).length, 5);
  assert.equal(m.store.position(game, 3).best_san, 'Qh4#');
  assert.equal(m.store.position(game, 4).terminal, 'checkmate');
  assert.equal(rows[2].quality, 'blunder');
  assert.ok(['best', 'great'].includes(rows[3].quality));
  assert.match(m.store.game(game).pgn, /Blunder\. Best was/);
  m.newGame({ w: 'stockfish', b: 'claude' });
  while (!m.times.length) await new Promise((r) => setTimeout(r, 50));
  const sf = m.store.db.prepare("SELECT * FROM searches WHERE player = 'stockfish'").get();
  assert.equal(sf.ply, 1);
  assert.ok(JSON.parse(sf.lines)[0].pv.length && sf.depth > 0 && sf.nodes > 0);
  assert.doesNotMatch(JSON.stringify(m.claudeView()), /quality|best_san|"pv"/);
});
