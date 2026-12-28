import { EventEmitter } from 'node:events';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Chess } from 'chess.js';
import { accuracy, classify, features } from './review.js';
import { Store } from './db.js';
import { describe, modelName } from './players.js';

export const PLAYERS = ['you', 'claude', 'stockfish'];
export const ELO = { min: 1320, max: 3190 };
// Stockfish's Elo setting ends at 3190. 'full' is no limit at all.
export const LEVELS = [1400, 1600, 1800, 2000, 2200, 2300, 2400, 2500, 2700, 2900, 3100, 'full'];
export const PER_LEVEL = 10;
const ANALYSIS_MS = 700;
const THINK = fileURLToPath(new URL('./analysis/think', import.meta.url));
const DEFAULT_TIME = { base: 10 * 60_000, inc: 0 };
const NAMES = { you: 'You', claude: 'Claude', stockfish: 'Stockfish' };
const other = (c) => (c === 'w' ? 'b' : 'w');
const swap = ({ w, b }) => ({ w: b, b: w });
const fail = (message, status = 409) => Object.assign(new Error(message), { status });

// "30+30" is minutes plus seconds per move; "none" is no limit.
export function parseTime(text) {
  if (text === 'none') return null;
  const [, min, sec] = /^(\d{1,3})\+(\d{1,3})$/.exec(text) ?? [];
  if (!min || +min < 1 || +min > 180 || +sec > 180) throw fail('Time must look like 30+30, or none.', 400);
  return { base: min * 60_000, inc: sec * 1000 };
}

function tournamentPlan({ name, levels = LEVELS, perLevel = PER_LEVEL }) {
  if (!Array.isArray(levels) || !levels.length || levels.length > 40) throw fail('Give 1 to 40 levels.', 400);
  for (const l of levels) if (l !== 'full' && !(Number.isInteger(l) && l >= ELO.min && l <= ELO.max))
    throw fail(`Level ${l} is not possible. Stockfish can be set from ${ELO.min} to ${ELO.max}; above that, use "full" for full strength.`, 400);
  if (new Set(levels).size !== levels.length) throw fail('Each level can appear only once.', 400);
  if (!Number.isInteger(perLevel) || perLevel < 1 || perLevel > 100) throw fail('Games per level must be 1 to 100.', 400);
  return { name: String(name ?? '').trim().slice(0, 60) || null, levels, perLevel };
}

const hms = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((n, i) => (i ? String(n).padStart(2, '0') : n)).join(':');
};

function terminal(chess) {
  if (chess.isCheckmate()) return 'checkmate';
  return chess.isStalemate() || chess.isDraw() || chess.isThreefoldRepetition() ? 'draw' : null;
}

// The code version running, marked when files differ from the commit.
function codeVersion() {
  const git = (...a) => execFileSync('git', a, { cwd: fileURLToPath(new URL('.', import.meta.url)), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try { return git('rev-parse', '--short', 'HEAD') + (git('status', '--porcelain') ? ' with changes' : ''); } catch { return null; }
}
function instructions() {
  try {
    const text = readFileSync(new URL('./PLAY.md', import.meta.url), 'utf8');
    return { text, hash: createHash('sha256').update(text).digest('hex').slice(0, 16) };
  } catch { return null; }
}

function buildPgn(game, moves, positions, result, reason, players) {
  const best = new Map(positions.map((p) => [p.ply, p.best_san]));
  const c = new Chess();
  for (const m of moves) {
    c.move(m.uci);
    const notes = [];
    if (m.eval_mate !== null) notes.push(`[%eval #${m.eval_mate}]`);
    else if (m.eval_cp !== null) notes.push(`[%eval ${(m.eval_cp / 100).toFixed(2)}]`);
    if (m.clock_ms !== null) notes.push(`[%clk ${hms(m.clock_ms)}]`);
    notes.push(`[%emt ${hms(m.think_ms)}]`);
    if (m.quality && m.quality !== 'forced') {
      const missed = ['inaccuracy', 'mistake', 'blunder'].includes(m.quality) && best.get(m.ply - 1);
      notes.push(`${m.quality[0].toUpperCase()}${m.quality.slice(1)}.${missed ? ` Best was ${missed}.` : ''}`);
    }
    if (m.comment) notes.push(m.comment.replaceAll('{', '(').replaceAll('}', ')').replaceAll('\n', ' '));
    c.setComment(notes.join(' '));
  }
  const label = (p) => NAMES[p];
  for (const [k, v] of Object.entries({
    Event: game.tournament_id ? `${game.tournament_name ?? 'chessgambit tournament'} (#${game.tournament_id})` : 'chessgambit',
    Date: game.started_at.slice(0, 10).replaceAll('-', '.'),
    Round: String(game.tournament_game ?? game.id),
    White: players.w?.name ?? label(game.white), Black: players.b?.name ?? label(game.black), Result: result,
    TimeControl: game.base_ms === null ? '-' : `${game.base_ms / 1000}+${game.increment_ms / 1000}`,
    Termination: reason,
    ...(players.w?.model && { WhiteModel: players.w.model, WhiteEffort: players.w.effort }),
    ...(players.b?.model && { BlackModel: players.b.model, BlackEffort: players.b.effort }),
    ...(game.mixed && { Annotator: 'A player changed setup during this game' }),
  })) c.setHeader(k, v);
  const pgn = c.pgn().trimEnd();
  return pgn.endsWith(result) ? pgn : `${pgn} ${result}`;
}

export class Match extends EventEmitter {
  constructor({ engine, analyst = null, dataDir, restartMs = 5000 }) {
    super();
    this.setMaxListeners(0);
    this.engine = engine;
    this.analyst = analyst;
    this.restartMs = restartMs;
    mkdirSync(dataDir, { recursive: true });
    this.store = new Store(join(dataDir, 'chess.db'));
    this.seats = this.store.setting('seats', { w: 'you', b: 'claude' });
    this.engineSettings = this.store.setting('engine', { elo: ELO.min, full: false, ms: 1000 });
    this.time = this.store.setting('time', DEFAULT_TIME);
    this.bar = this.store.setting('bar', true);
    this.code = codeVersion();
    this.helpSetting = this.store.setting('help', true);
    this.claudeSeen = 0;
    this.engineRun = 0;
    this.liveJobs = [];
    this.oldJobs = [];
    this.refresh();
    const unfinished = this.store.unfinishedGame();
    if (unfinished) this.restore(unfinished); else this.begin();
    if (analyst) this.catchUp();
  }

  // Cached copies of what the database knows about finished games.
  refresh() {
    this.tournament = this.store.tournament(this.store.setting('tournament', null));
    this.tournaments = this.store.tournaments();
    this.scores = this.store.scores();
    this.lastGame = this.store.lastGame() ?? null;
    this.standings = this.store.standings();
  }

  running() { return this.tournament?.status === 'running'; }

  pairing() {
    const { played, perLevel, levels } = this.tournament;
    return {
      number: played + 1, elo: levels[Math.floor(played / perLevel)],
      seats: played % 2 ? { w: 'stockfish', b: 'claude' } : { w: 'claude', b: 'stockfish' },
    };
  }

  reset() {
    clearTimeout(this.timer);
    clearTimeout(this.flag);
    this.engine.stop();
    this.chess = new Chess();
    Object.assign(this, {
      result: null, restartAt: null, comment: null, session: null, model: null, effort: null, tokens: null, eval: null, error: null,
      illegal: 0, times: [], quality: [], accuracy: [], paused: false, spent: 0, turnAt: Date.now(),
    });
  }

  begin() {
    if (this.game) {
      if (!this.result) this.store.event(this.game, this.times.length, 'abandoned');
      this.store.abandonGame(this.game);
    }
    this.reset();
    const next = this.running() ? this.pairing() : null;
    if (next) {
      this.seats = next.seats;
      this.engineSettings = { ...this.engineSettings, ...(next.elo === 'full' ? { full: true } : { elo: next.elo, full: false }) };
    }
    const time = next ? this.tournament.time : this.time;
    this.help = next ? this.tournament.help : this.helpSetting;
    this.clock = time && { w: time.base, b: time.base, ...time };
    this.store.set('seats', this.seats);
    this.store.set('engine', this.engineSettings);
    const { w, b } = this.seats;
    this.game = this.store.createGame({
      tournament: next ? this.tournament.id : null, number: next?.number ?? null, white: w, black: b,
      ...this.engineColumns(), base: time?.base ?? null, inc: time?.inc ?? null, help: Number(this.help),
    });
    this.store.describeGame(this.game, this.environment(), instructions());
    this.store.event(this.game, 0, 'started', { seats: this.seats, engine: this.engineSettings, time, engineHelp: this.help });
    this.changed();
  }

  environment() {
    const engine = (e) => e && { name: e.name ?? null, threads: e.threads ?? null, lines: e.lines ?? null, hashMb: 128 };
    return {
      code: this.code, node: process.version, os: `${os.type()} ${os.release()} ${os.arch()}`,
      cpu: os.cpus()[0]?.model ?? null, cores: os.cpus().length, memoryGb: Math.round(os.totalmem() / 2 ** 30),
      player: engine(this.engine), analyst: this.analyst && { ...engine(this.analyst), ms: ANALYSIS_MS },
    };
  }
  // The exact setup in a seat. Claude's is known once it has moved.
  setup(kind, { model = this.model, effort = this.effort } = {}) {
    const { elo, engineMs } = this.engineColumns();
    return describe({ kind, model, effort, help: this.help, elo, ms: engineMs });
  }
  playersOf(row) { return { w: this.store.player(row.white_player_id), b: this.store.player(row.black_player_id) }; }

  recordTokens(moves) {
    const ok = Array.isArray(moves) && moves.length <= 100 && moves.every((m) => typeof m.toolUseId === 'string'
      && ['requests', 'input', 'cacheWrite', 'cacheRead', 'output', 'thinking'].every((k) => Number.isInteger(m[k]) && m[k] >= 0));
    if (!ok) throw fail('Bad token counts.', 400);
    const updated = this.store.setTokens(moves);
    this.tokens = this.store.tokens(this.game);
    this.emit('change');
    return updated;
  }

  engineColumns() {
    const plays = Object.values(this.seats).includes('stockfish');
    const { elo, full, ms } = this.engineSettings;
    return { elo: plays && !full ? elo : null, engineMs: plays ? ms : null };
  }

  // Pick up a game cut off when the server stopped. It waits, paused, until someone resumes.
  restore(g) {
    this.reset();
    this.game = g.id;
    this.help = Boolean(g.engine_help);
    this.seats = { w: g.white, b: g.black };
    this.clock = g.base_ms === null ? null : { w: g.white_clock_ms, b: g.black_clock_ms, base: g.base_ms, inc: g.increment_ms };
    for (const m of this.store.moves(g.id)) {
      this.chess.move(m.uci);
      this.times.push(m.think_ms);
      this.quality[m.ply] = m.quality;
      this.accuracy[m.ply] = m.accuracy;
      if (m.player === 'claude') {
        this.comment = m.comment;
        this.model = m.model;
        this.session = m.session_id;
        this.effort = m.effort;
      }
    }
    this.tokens = this.store.tokens(g.id);
    this.illegal = this.store.illegalCount(g.id);
    this.spent = g.turn_ms;
    if (g.plies) { this.paused = true; this.turnAt = null; }
    this.store.event(g.id, g.plies, 'restored', { turnMs: g.turn_ms });
    this.changed();
  }

  // ---- clock ----
  // Each side's first move is free, so nobody loses time before both have arrived.
  live() { return Boolean(this.clock) && this.times.length >= 2; }
  elapsed() { return this.spent + (this.turnAt === null ? 0 : Date.now() - this.turnAt); }
  left(color) {
    if (!this.clock) return null;
    const used = this.live() && !this.result && color === this.chess.turn() ? this.elapsed() : 0;
    return Math.max(0, this.clock[color] - used);
  }
  armFlag() {
    clearTimeout(this.flag);
    if (!this.live() || this.paused || this.result) return;
    this.flag = setTimeout(() => {
      if (this.left(this.chess.turn()) > 0) this.armFlag(); else this.timeout();
    }, this.left(this.chess.turn()) + 1);
  }
  timeout() {
    const winner = other(this.chess.turn());
    // A bare king cannot win on time.
    const bare = this.chess.board().flat().filter((p) => p?.color === winner).length === 1;
    this.finish(bare ? null : winner, bare ? 'timeout against a bare king' : 'timeout');
  }
  pause(why = null) {
    if (this.result) throw fail('This game is over.');
    if (this.paused) return;
    this.spent = this.elapsed();
    this.turnAt = null;
    this.paused = true;
    this.engineRun += 1;
    this.engine.stop();
    clearTimeout(this.flag);
    this.store.setTurn(this.game, this.spent);
    this.store.event(this.game, this.times.length, 'paused', { turnMs: this.spent, clock: this.clock, why });
    this.emit('change');
  }
  // A Claude session went away. Only the one playing this game matters.
  sessionStopped({ session, why }) {
    if (!session || session !== this.session || this.paused || this.result) return { paused: false };
    this.pause(`Claude session stopped: ${String(why).slice(0, 80)}`);
    this.error = `Claude's session stopped (${String(why).slice(0, 80)}), so the clock is paused.`;
    this.emit('change');
    return { paused: true };
  }
  resume() {
    if (!this.paused) return;
    this.paused = false;
    this.error = null;
    this.store.event(this.game, this.times.length, 'resumed');
    this.turnAt = Date.now();
    this.changed();
  }

  changed() {
    this.armFlag();
    this.emit('change');
    this.runEngine();
    this.analyse();
  }

  // Scores every position for the record, the bar and the badges. claudeView() must never include it.
  analyse() {
    if (!this.analyst) return;
    this.liveJobs.push({ game: this.game, uci: this.chess.history({ verbose: true }).map((m) => m.lan) });
    this.work();
  }
  catchUp() {
    for (const { game_id: id, ply } of this.store.missingFacts()) {
      const chess = new Chess();
      for (const m of this.store.moves(id).slice(0, ply)) chess.move(m.uci);
      this.store.setFacts(id, ply, features(chess, ply));
    }
    for (const m of this.store.missingAccuracy()) this.store.setQuality(m.game_id, m.ply, m.quality, m.win_loss, accuracy(m.win_loss));
    this.refresh();
    for (const { id, plies } of this.store.unanalysed()) {
      const uci = this.store.moves(id).map((m) => m.uci);
      for (let ply = 0; ply <= plies; ply++)
        if (!this.store.position(id, ply)) this.oldJobs.push({ game: id, uci: uci.slice(0, ply) });
    }
    this.work();
  }
  async work() {
    if (this.working) return;
    this.working = true;
    for (let job; !this.closed && (job = this.liveJobs.shift() ?? this.oldJobs.shift());) {
      try { await this.analysePosition(job); }
      catch (e) { if (!this.closed) console.error(`Analysis: ${e.message}`); }
    }
    this.working = false;
  }
  async analysePosition({ game, uci }) {
    const ply = uci.length;
    const stored = this.store.position(game, ply);
    if (stored) {
      if (this.game === game && this.times.length === ply && !this.result && stored.lines) {
        const { cp, mate } = stored.lines[0];
        this.eval = cp === undefined ? { mate } : { cp };
        this.emit('change');
      }
      return;
    }
    const chess = new Chess();
    for (const m of uci) chess.move(m);
    const end = terminal(chess);
    const score = end ? { terminal: end, ...(end === 'draw' ? { cp: 0 } : {}) } : await this.analyst.evaluate(uci, ANALYSIS_MS);
    if (!score || this.closed) return;
    const facts = features(chess, ply);
    const best = score.lines?.[0].pv[0];
    this.store.addPosition(game, ply, { ...score, facts, bestSan: best ? chess.move(best).san : null });
    this.judge(game, uci, ply);
    this.judge(game, this.store.moves(game).map((m) => m.uci), ply + 1);
    const g = this.store.game(game);
    if (g.status === 'finished' && ![...this.liveJobs, ...this.oldJobs].some((j) => j.game === game))
      this.store.setPgn(game, buildPgn(g, this.store.moves(game), this.store.positions(game), g.result, g.reason, this.playersOf(g)));
    if (g.status === 'finished') this.standings = this.store.standings();
    if (this.game !== game) return;
    if (this.times.length === ply && !this.result && !end) this.eval = score;
    this.emit('change');
  }
  // Rates the move that led to this ply once the positions on both sides of it are known.
  judge(game, uci, ply) {
    if (ply < 1 || ply > uci.length) return;
    const before = this.store.position(game, ply - 1), after = this.store.position(game, ply);
    if (!before?.lines || !after) return;
    const chess = new Chess();
    const played = uci.slice(0, ply - 1).map((m) => chess.move(m));
    if (after.terminal === 'checkmate') after.mate = ply % 2 ? 1 : -1;
    const { quality, loss } = classify({ before, after, fen: chess.fen(), uci: uci[ply - 1], previousTo: played.at(-1)?.to });
    const points = accuracy(loss);
    this.store.setQuality(game, ply, quality, loss, points);
    if (this.game === game) { this.quality[ply] = quality; this.accuracy[ply] = points; }
  }

  showBar(on) {
    this.bar = Boolean(on);
    this.store.set('bar', this.bar);
    this.emit('change');
  }

  toMove() { return this.result || this.paused ? null : this.seats[this.chess.turn()]; }

  async runEngine() {
    const run = (this.engineRun += 1);
    if (this.toMove() !== 'stockfish') return;
    const { game } = this;
    const current = () => this.engineRun === run && !this.result && !this.closed;
    try {
      const uci = this.chess.history({ verbose: true }).map((m) => m.lan);
      const left = this.live() ? this.left(this.chess.turn()) : Infinity;
      const ms = Math.max(20, Math.min(this.engineSettings.ms, Math.floor(left / 10)));
      const found = await this.engine.bestMove(uci, { ...this.engineSettings, ms });
      if (!current()) return;
      this.store.addSearch(game, uci.length + 1, 'stockfish', { ms, ...found });
      this.play('stockfish', found.move, { game });
    } catch (e) {
      if (!current()) return;
      this.pause();
      this.error = `Stockfish stopped: ${e.message}. The game is paused. Resume to retry.`;
      this.emit('change');
    }
  }

  guard(player, game) {
    if (game !== undefined && game !== this.game) throw fail(`Game ${game} is over. Current game is ${this.game}.`);
    if (this.result) throw fail(`This game is over (${this.result.reason}). The next one starts shortly.`);
    if (this.paused) throw fail('The game is paused. Wait until it resumes.');
    if (this.toMove() !== player) throw fail(`Not ${NAMES[player]}'s turn.`);
    if (this.live() && this.left(this.chess.turn()) <= 0) { this.timeout(); throw fail('Out of time. This game is over.'); }
  }

  claudeMove({ move, game, comment, model, effort, session, toolUseId, client }) {
    this.guard('claude', game);
    if (typeof model !== 'string' || !/^(claude-[a-z0-9.-]{3,60}(\[1m\])?|analysis-script)$/.test(model))
      throw fail('Give your exact model ID in model, such as claude-opus-5-6. The move was not played.', 422);
    if (!/^(low|medium|high|xhigh|max|none)$/.test(effort))
      throw fail('Effort level missing. The project hook in .claude/settings.json adds it. Ask the user to restart Claude Code in this folder and check /hooks. The move was not played.', 422);
    this.checkPlayer(model, effort);
    const made = this.play('claude', move, { game, comment, model, effort, session, toolUseId, client });
    this.session = session;
    return made;
  }

  // One tournament, one player: the first move decides model and effort for all its games.
  checkPlayer(model, effort) {
    const t = this.running() && this.tournament;
    if (!t) return;
    if (!t.model) {
      this.store.tournamentPlayer(t.id, model, effort);
      Object.assign(t, { model, effort });
      this.tournaments = this.store.tournaments();
    } else if (t.model !== model || t.effort !== effort) {
      this.pause('wrong model or effort');
      this.error = `"${t.name}" is played by ${t.model} at ${t.effort} effort, not ${model} at ${effort}. Paused. Start Claude with that setup, then resume.`;
      this.emit('change');
      throw fail(`${this.error} The move was not played. Stop and tell the user.`);
    }
  }

  // Claude's own search tool on the current position, kept for later analysis.
  async claudeSearch({ game, ms = 1000, lines = 2 }) {
    this.guard('claude', game);
    if (!this.help) throw fail('No engine help in this game. Work the position out yourself and call make_move.', 403);
    if (!(ms >= 50 && ms <= 10_000) || !(lines >= 1 && lines <= 5)) throw fail('Use 50 to 10000 ms and 1 to 5 lines.', 400);
    const { game: id } = this, ply = this.times.length + 1;
    const uci = this.chess.history({ verbose: true }).map((m) => m.lan);
    let stdout;
    try { ({ stdout } = await promisify(execFile)(THINK, ['go', String(Math.round(ms)), String(lines), ...uci])); }
    catch (e) { throw fail(e.code === 'ENOENT' ? 'Search tool not built. Run "npm run build:analysis".' : `Search failed: ${e.message}`, 500); }
    const rows = stdout.trim().split('\n');
    const nodes = Number(rows.pop().split(' ')[0]);
    if (!this.closed) this.store.addSearch(id, ply, 'claude', { ms, nodes, depth: Number(/^d(\d+)/.exec(rows[0])?.[1] ?? 0), lines: rows });
    return { lines: rows };
  }

  play(player, move, { game, comment = null, model = null, effort = null, session = null, toolUseId = null, client = null } = {}) {
    this.guard(player, game);
    const ply = this.times.length + 1;
    let made;
    try { made = this.chess.move(move); }
    catch {
      const text = typeof move === 'string' ? move : JSON.stringify(move);
      this.store.reject(this.game, ply, player, 'illegal', text, 'Illegal move');
      if (player === 'claude') this.illegal += 1;
      this.emit('change');
      throw fail(`Illegal move: ${text}`, 422);
    }
    const thinkMs = Math.round(this.elapsed());
    const { color } = made;
    if (this.live()) this.clock[color] = Math.max(0, this.clock[color] - thinkMs) + this.clock.inc;
    this.times.push(thinkMs);
    this.spent = 0;
    this.turnAt = Date.now();
    if (player === 'claude') { this.comment = comment; this.model = model; this.effort = effort; }
    this.store.addMove({
      game: this.game, ply, color, player, san: made.san, uci: made.lan, fen: made.after, thinkMs,
      clockMs: this.clock?.[color] ?? null, comment, model, effort,
      session, toolUseId, client, setup: this.setup(player, { model, effort }),
    }, this.clock);
    const c = this.chess;
    if (c.isCheckmate()) this.finish(color, 'checkmate');
    else if (c.isStalemate()) this.finish(null, 'stalemate');
    else if (c.isInsufficientMaterial()) this.finish(null, 'insufficient material');
    else if (c.isThreefoldRepetition()) this.finish(null, 'threefold repetition');
    else if (c.isDrawByFiftyMoves()) this.finish(null, 'the fifty-move rule');
    else this.changed();
    return made;
  }

  resign(player, { game } = {}) {
    if (game !== undefined && game !== this.game) throw fail(`Game ${game} is over. Current game is ${this.game}.`);
    if (this.result) throw fail('This game is already over.');
    const color = this.seats.w === player && this.seats.b === player
      ? this.chess.turn() : ['w', 'b'].find((c) => this.seats[c] === player);
    if (!color) throw fail(`${NAMES[player]} is not playing this game.`);
    this.finish(other(color), 'resignation');
  }

  finish(winner, reason) {
    clearTimeout(this.flag);
    if (this.clock) this.clock[this.chess.turn()] = this.left(this.chess.turn());
    this.spent = this.elapsed();
    this.turnAt = null;
    this.paused = false;
    this.engineRun += 1;
    this.engine.stop();
    const result = winner === 'w' ? '1-0' : winner === 'b' ? '0-1' : '1/2-1/2';
    this.result = { winner, reason, score: result };
    const next = swap(this.seats);
    this.store.transaction(() => {
      this.store.describeGame(this.game, this.environment());
      const row = this.store.game(this.game);
      this.store.finishGame(this.game, {
        result, winner: winner && this.seats[winner], reason, fen: this.chess.fen(), clock: this.clock,
        pgn: buildPgn(row, this.store.moves(this.game), this.store.positions(this.game), result, reason, this.playersOf(row)),
      });
      this.store.set('seats', next);
      if (this.running() && this.tournament.played + 1 >= this.tournament.levels.length * this.tournament.perLevel)
        this.store.tournamentStatus(this.tournament.id, 'finished');
    });
    if (terminal(this.chess)) this.analyse();
    this.store.event(this.game, this.times.length, 'finished', { result, reason, clock: this.clock });
    const ended = this.running();
    this.refresh();
    if (!(ended && this.tournament.status === 'finished')) {
      this.restartAt = Date.now() + this.restartMs;
      this.timer = setTimeout(() => { this.seats = next; this.begin(); }, this.restartMs);
    }
    this.emit('change');
  }

  // ---- settings ----
  notInTournament() { if (this.running()) throw fail('A tournament is running. Leave it first.'); }

  setTime(text) {
    if (text === undefined) return;
    this.time = parseTime(text);
    this.store.set('time', this.time);
  }

  setHelp(on) {
    if (on === undefined) return;
    this.helpSetting = Boolean(on);
    this.store.set('help', this.helpSetting);
  }

  newGame(seats, time, help) {
    this.notInTournament();
    if (seats && !(PLAYERS.includes(seats.w) && PLAYERS.includes(seats.b))) throw fail('Unknown player.', 400);
    this.setTime(time);
    this.setHelp(help);
    if (seats) this.seats = { w: seats.w, b: seats.b };
    this.begin();
  }

  startTournament({ name, levels, perLevel, time, help } = {}) {
    this.notInTournament();
    const plan = tournamentPlan({ name, levels, perLevel });
    this.setTime(time);
    this.setHelp(help);
    this.store.set('tournament', this.store.createTournament({ ...plan, time: this.time, help: this.helpSetting }));
    this.refresh();
    this.begin();
  }

  leaveTournament() {
    if (!this.running()) throw fail('No tournament is running.');
    this.store.tournamentStatus(this.tournament.id, 'paused');
    this.refresh();
    this.begin();
  }

  continueTournament({ id = this.tournament?.id } = {}) {
    this.notInTournament();
    if (id === undefined || this.store.tournament(id)?.status !== 'paused') throw fail('No such unfinished tournament.');
    this.store.set('tournament', id);
    this.store.tournamentStatus(id, 'running');
    this.refresh();
    this.begin();
  }

  configureEngine({ elo, full, ms }) {
    this.notInTournament();
    const s = { ...this.engineSettings };
    if (elo !== undefined) {
      if (!Number.isInteger(elo) || elo < ELO.min || elo > ELO.max) throw fail(`Elo must be ${ELO.min} to ${ELO.max}.`, 400);
      s.elo = elo;
    }
    if (full !== undefined) s.full = Boolean(full);
    if (ms !== undefined) {
      if (!Number.isInteger(ms) || ms < 50 || ms > 10000) throw fail('Think time must be 50 to 10000 ms.', 400);
      s.ms = ms;
    }
    this.engineSettings = s;
    this.store.set('engine', s);
    if (!this.result) { const e = this.engineColumns(); this.store.setEngine(this.game, e.elo, e.engineMs); }
    this.emit('change');
  }

  close() {
    if (this.closed) return;
    if (!this.result) {
      this.store.setTurn(this.game, Math.round(this.elapsed()));
      this.store.event(this.game, this.times.length, 'server stopped', { turnMs: Math.round(this.elapsed()), clock: this.clock });
    }
    this.closed = true;
    clearTimeout(this.timer);
    clearTimeout(this.flag);
    this.engine.quit();
    this.analyst?.quit();
    this.store.close();
  }

  // ---- views ----
  tournamentView() {
    const t = this.tournament;
    if (!t) return null;
    const rows = new Map(this.store.tournamentScores(t.id).map((r) => [r.elo ?? 'full', r]));
    const done = t.status === 'finished';
    return {
      id: t.id, name: t.name, model: t.model, effort: t.effort, active: t.status === 'running', done, help: t.help, played: t.played, total: t.levels.length * t.perLevel,
      current: done ? null : this.pairing().elo,
      levels: t.levels.map((elo) => {
        const { wins = 0, draws = 0, losses = 0, points = 0, played = 0 } = rows.get(elo) ?? {};
        return { elo, wins, draws, losses, points, played };
      }),
    };
  }

  // What Claude's tools get: position, history and clocks, nothing from Stockfish.
  claudeView() {
    const color = ['w', 'b'].find((c) => this.seats[c] === 'claude') ?? null;
    // "you" is the person at the board; to Claude that word would mean itself.
    const human = (k) => k.replace('you', 'human');
    const rename = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [human(k), v]));
    const g = this.lastGame;
    const secs = (ms) => (ms === null ? null : Math.floor(ms / 1000));
    return {
      game: this.game, white: human(this.seats.w), black: human(this.seats.b), claudeColor: color,
      turn: this.chess.turn(), claudeToMove: this.toMove() === 'claude', paused: this.paused,
      clock: this.clock ? {
        whiteSecondsLeft: secs(this.left('w')), blackSecondsLeft: secs(this.left('b')),
        incrementSeconds: this.clock.inc / 1000, running: this.live() && !this.paused && !this.result,
      } : 'no limit',
      engineHelp: this.help,
      secondsUsedThisMove: secs(this.elapsed()),
      fen: this.chess.fen(), board: this.chess.ascii(),
      san: this.chess.history(), uci: this.chess.history({ verbose: true }).map((m) => m.lan),
      inCheck: this.chess.inCheck(), result: this.result,
      lastGame: g && { game: g.id, tournamentGame: g.tournament_game, white: human(g.white), black: human(g.black), stockfishElo: g.stockfish_elo, result: g.result, reason: g.reason },
      illegalAttempts: this.illegal, stockfish: this.engineSettings,
      scores: Object.fromEntries(Object.entries(this.scores).map(([k, s]) => [human(k), rename(s)])),
      tournament: (({ levels, ...t } = {}) => (t.id ? t : null))(this.tournamentView() ?? {}),
    };
  }

  view() {
    const verbose = this.chess.history({ verbose: true });
    const last = verbose.at(-1);
    return {
      game: this.game, seats: this.seats, turn: this.chess.turn(), toMove: this.toMove(),
      fen: this.chess.fen(), san: verbose.map((m) => m.san), times: this.times,
      // The latest move of each side, for the badges on the board.
      recent: verbose.slice(-2).map((m, i, a) => ({ to: m.to, quality: this.quality[verbose.length - a.length + i + 1] ?? null })),
      quality: verbose.map((_, i) => this.quality[i + 1] ?? null),
      last: last ? { from: last.from, to: last.to } : null,
      check: this.chess.inCheck(),
      legal: this.toMove() === 'you'
        ? this.chess.moves({ verbose: true }).map(({ from, to, promotion }) => ({ from, to, promotion })) : [],
      result: this.result, restartIn: this.restartAt ? Math.max(0, this.restartAt - Date.now()) : null,
      names: Object.fromEntries(['w', 'b'].map((c) => [c, this.seats[c] === 'claude' && this.model && this.model !== 'analysis-script' ? modelName(this.model) : NAMES[this.seats[c]]])),
      standings: this.standings.map(({ player, games, wins, draws, losses, points, accuracy: score }) => ({ player, games, wins, draws, losses, points, accuracy: score })),
      accuracy: Object.fromEntries([['w', 1], ['b', 0]].map(([c, odd]) => {
        const all = this.accuracy.filter((a, ply) => ply % 2 === odd && a != null);
        return [c, all.length ? all.reduce((x, y) => x + y, 0) / all.length : null];
      })),
      help: this.help, helpSetting: this.helpSetting,
      paused: this.paused, turnMs: this.elapsed(), ticking: this.turnAt !== null,
      clock: this.clock && { w: this.left('w'), b: this.left('b'), live: this.live() },
      timeControl: this.time ? `${this.time.base / 60_000}+${this.time.inc / 1000}` : 'none',
      tournament: this.tournamentView(), tournaments: this.tournaments,
      defaults: { levels: LEVELS, perLevel: PER_LEVEL },
      bar: this.bar, eval: this.eval,
      scores: this.scores, engine: this.engineSettings, comment: this.comment, model: this.model, effort: this.effort, error: this.error,
      tokens: this.tokens, illegal: this.illegal, claudeSeenAgo: this.claudeSeen ? Date.now() - this.claudeSeen : null,
    };
  }
}
