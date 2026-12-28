import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
const think = (...a) => execFileSync(new URL('../analysis/think', import.meta.url).pathname, a.map(String), { encoding: 'utf8' });

for (const [fen, depth, count] of [
  ['rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', 5, 4865609],
  ['r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1', 4, 4085603],
  ['8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1', 5, 674624],
  ['r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1', 4, 422333],
  ['rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8', 4, 2103487],
]) test(`perft ${fen}`, () => assert.equal(Number(think('perft', depth, fen)), count));

test('finds mates', () => {
  assert.match(think('fen', 300, 1, '6k1/5ppp/8/8/8/8/8/R5K1 w - - 0 1'), /mate 1 {2}a1a8/);
  assert.match(think('fen', 1500, 1, 'kbK5/pp6/1P6/8/8/8/8/R7 w - - 0 1'), /mate 2 {2}a1a6/);
});
