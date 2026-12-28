import test from 'node:test';
import assert from 'node:assert/strict';
import { Stockfish } from '../stockfish.js';

test('scores are from White\'s side for both colors to move', { timeout: 20_000 }, async (t) => {
  const sf = new Stockfish({ threads: 1 });
  t.after(() => sf.quit());
  const at = (line) => sf.evaluate(line.split(' '), 200);
  assert.equal((await at('f2f3 e7e5 g2g4')).mate, -1);
  assert.ok((await at('e2e4 d7d5 e4d5 d8d6 b1c3 d6h2 h1h2')).cp > 300);
  assert.ok((await at('e2e4 e7e5 d1g4 d7d5 g4c8')).cp < -300);
  assert.ok((await at('e2e4 e7e5 d1g4 d7d5 g4c8 d8c8')).cp < -300);
});
