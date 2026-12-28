import { Chess } from 'chess.js';

const VALUE = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

// Chance of winning, 0 to 100, for one color. Scores are from White's side.
export function winChance(score, color) {
  const white = score.mate !== undefined && score.mate !== null
    ? (score.mate > 0 ? 100 : 0) : 100 / (1 + Math.exp(-0.00368208 * score.cp));
  return color === 'w' ? white : 100 - white;
}

// Material the side to move nets by capturing on a square, cheapest piece first.
function exchange(chess, square) {
  const takes = chess.moves({ verbose: true }).filter((m) => m.to === square && m.captured);
  if (!takes.length) return 0;
  const take = takes.reduce((a, b) => (VALUE[b.piece] < VALUE[a.piece] ? b : a));
  chess.move(take);
  const net = VALUE[take.captured] - exchange(chess, square);
  chess.undo();
  return Math.max(0, net);
}

function hangingPieces(fen) {
  const chess = new Chess(fen), out = new Map();
  for (const m of chess.moves({ verbose: true }))
    if (m.captured && m.captured !== 'p' && !out.has(m.to)) out.set(m.to, exchange(chess, m.to));
  return out;
}

function isSacrifice(fenBefore, made) {
  const [board, turn, castling, , half, full] = fenBefore.split(' ');
  let already = new Map();
  try { already = hangingPieces([board, turn === 'w' ? 'b' : 'w', castling, '-', half, full].join(' ')); } catch { /* in check: nothing to compare */ }
  for (const [square, loss] of hangingPieces(made.after)) {
    const isNew = square === made.to || (already.get(square) ?? 0) < 2;
    if (isNew && loss - (VALUE[made.captured] ?? 0) >= 2) return true;
  }
  return false;
}

// 0 to 100 for one move, from the winning chance it gave away (the curve Lichess publishes).
export const accuracy = (loss) => Math.round(Math.min(100, Math.max(0, 103.1668 * Math.exp(-0.04354 * loss) - 3.1669)) * 10) / 10;

// Plain facts about a position. Material counts pawn 1, knight and bishop 3, rook 5, queen 9.
export function features(chess, ply) {
  const sum = { w: 0, b: 0 };
  let pieces = 0;
  for (const p of chess.board().flat()) if (p) {
    sum[p.color] += VALUE[p.type];
    if (p.type !== 'p') pieces += VALUE[p.type];
  }
  return {
    fen: chess.fen(), materialWhite: sum.w, materialBlack: sum.b, legalMoves: chess.moves().length, inCheck: Number(chess.inCheck()),
    phase: pieces <= 26 ? 'endgame' : ply <= 20 ? 'opening' : 'middlegame',
  };
}

// before/after: Stockfish's view of the position either side of the move.
// Limits follow the usual win-chance bands: 2, 5, 10 and 20 points lost.
export function classify({ before, after, fen, uci, previousTo }) {
  const chess = new Chess(fen);
  const legal = chess.moves().length;
  const made = chess.move(uci);
  const { color } = made;
  const [best, second] = before.lines ?? [];
  const isBest = best?.pv[0] === uci;
  const top = winChance(before, color), now = winChance(after, color);
  const loss = isBest ? 0 : Math.max(0, top - now);
  const label = (quality) => ({ quality, loss: Math.round(loss * 10) / 10 });
  if (legal === 1) return label('forced');
  if (loss > 20) return label('blunder');
  if (loss > 10) return label('mistake');
  if (loss > 5) return label('inaccuracy');
  const other = second ? winChance(second, color) : null;
  if (loss <= 2 && now >= 50 && (other === null || other < 90) && isSacrifice(fen, made)) return label('brilliant');
  const recapture = made.captured && made.to === previousTo;
  const winsPiece = made.captured && exchange(new Chess(fen), made.to) >= 2;
  if (isBest && other !== null && top - other >= 10 && !recapture && !winsPiece) return label('great');
  if (isBest) return label('best');
  return label(loss <= 2 ? 'excellent' : 'good');
}
