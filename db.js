import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tournaments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  status TEXT NOT NULL CHECK (status IN ('running', 'paused', 'finished')),
  levels TEXT NOT NULL,              -- JSON list of Stockfish Elo levels
  games_per_level INTEGER NOT NULL,
  base_ms INTEGER, increment_ms INTEGER, -- NULL means no time limit
  created_at TEXT NOT NULL, finished_at TEXT
);
CREATE TABLE IF NOT EXISTS games (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tournament_id INTEGER REFERENCES tournaments(id),
  tournament_game INTEGER,           -- 1 to 90
  white TEXT NOT NULL, black TEXT NOT NULL,
  stockfish_elo INTEGER,             -- NULL means full strength, or Stockfish not playing
  stockfish_move_ms INTEGER,
  base_ms INTEGER, increment_ms INTEGER,
  status TEXT NOT NULL CHECK (status IN ('playing', 'finished', 'abandoned')),
  result TEXT, winner TEXT, reason TEXT,
  plies INTEGER NOT NULL DEFAULT 0,
  white_think_ms INTEGER NOT NULL DEFAULT 0, black_think_ms INTEGER NOT NULL DEFAULT 0,
  white_clock_ms INTEGER, black_clock_ms INTEGER,
  turn_ms INTEGER NOT NULL DEFAULT 0, -- time already used on an unfinished turn when paused
  final_fen TEXT, pgn TEXT,
  started_at TEXT NOT NULL, finished_at TEXT
);
CREATE TABLE IF NOT EXISTS moves (
  game_id INTEGER NOT NULL REFERENCES games(id),
  ply INTEGER NOT NULL,
  color TEXT NOT NULL, player TEXT NOT NULL,
  san TEXT NOT NULL, uci TEXT NOT NULL, fen_after TEXT NOT NULL,
  think_ms INTEGER NOT NULL,         -- time from the turn starting to the move
  clock_ms INTEGER,                  -- left on the mover's clock, increment included
  eval_cp INTEGER, eval_mate INTEGER, eval_depth INTEGER, -- Stockfish, White's side
  comment TEXT, played_at TEXT NOT NULL,
  PRIMARY KEY (game_id, ply)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS rejected_moves (
  id INTEGER PRIMARY KEY, game_id INTEGER NOT NULL REFERENCES games(id),
  ply INTEGER NOT NULL, player TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('illegal')),
  move TEXT, reason TEXT NOT NULL, at TEXT NOT NULL
);
-- Full-strength Stockfish on every position. ply 0 is the start position.
CREATE TABLE IF NOT EXISTS positions (
  game_id INTEGER NOT NULL REFERENCES games(id), ply INTEGER NOT NULL,
  terminal TEXT,                     -- checkmate or draw: nothing left to search
  cp INTEGER, mate INTEGER, depth INTEGER, nodes INTEGER, -- White's side
  best_san TEXT, best_uci TEXT,
  lines TEXT,                        -- JSON, best first: score, depth, pv
  PRIMARY KEY (game_id, ply)
) WITHOUT ROWID;
-- What each player looked at before its move: Stockfish's own search, and Claude's search tool runs.
CREATE TABLE IF NOT EXISTS searches (
  id INTEGER PRIMARY KEY, game_id INTEGER NOT NULL REFERENCES games(id),
  ply INTEGER NOT NULL,              -- the move being decided
  player TEXT NOT NULL, asked_ms INTEGER, depth INTEGER, nodes INTEGER,
  lines TEXT NOT NULL,               -- JSON, scores for the side to move
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS searches_by_game ON searches(game_id, ply);
CREATE INDEX IF NOT EXISTS games_by_tournament ON games(tournament_id, status);
CREATE VIEW IF NOT EXISTS tournament_scores AS
  SELECT tournament_id, stockfish_elo AS elo, COUNT(*) AS played,
    SUM(winner = 'claude') AS wins, SUM(winner IS NULL) AS draws, SUM(winner = 'stockfish') AS losses,
    SUM(CASE WHEN winner = 'claude' THEN 1.0 WHEN winner IS NULL THEN 0.5 ELSE 0 END) AS points
  FROM games WHERE status = 'finished' AND tournament_id IS NOT NULL
  GROUP BY tournament_id, stockfish_elo;
`;
// Added after the first release, so existing databases need the columns too.
const MODELS = `
DROP VIEW IF EXISTS model_scores;
CREATE VIEW model_scores AS
  SELECT tournament_id, claude_model, claude_effort, engine_help, stockfish_elo AS elo, COUNT(*) AS played,
    SUM(winner = 'claude') AS wins, SUM(winner IS NULL) AS draws, SUM(winner = 'stockfish') AS losses,
    SUM(CASE WHEN winner = 'claude' THEN 1.0 WHEN winner IS NULL THEN 0.5 ELSE 0 END) AS points
  FROM games WHERE status = 'finished' AND 'claude' IN (white, black) AND 'stockfish' IN (white, black)
  GROUP BY tournament_id, claude_model, claude_effort, engine_help, stockfish_elo;
CREATE VIEW IF NOT EXISTS move_quality AS
  SELECT g.tournament_id, g.stockfish_elo AS elo, m.player, m.quality, COUNT(*) AS moves,
    ROUND(AVG(m.win_loss), 2) AS avg_win_loss, ROUND(AVG(m.think_ms) / 1000.0, 1) AS avg_seconds
  FROM moves m JOIN games g ON g.id = m.game_id
  WHERE m.quality IS NOT NULL AND g.status = 'finished'
  GROUP BY g.tournament_id, g.stockfish_elo, m.player, m.quality;
`;
const now = () => new Date().toISOString();

export class Store {
  #cache = new Map();
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.db.exec(SCHEMA);
    // moves: what played that move. games: every value used in the game, in order.
    this.#addColumn('moves', 'model');
    this.#addColumn('moves', 'effort');
    this.#addColumn('games', 'claude_model');
    this.#addColumn('games', 'claude_effort');
    this.#addColumn('moves', 'quality');
    this.#addColumn('moves', 'win_loss', 'REAL'); // winning chance given away, 0 to 100
    // Whether Claude could use its search tool. Older games all could.
    for (const table of ['tournaments', 'games']) this.#addColumn(table, 'engine_help', 'INTEGER NOT NULL DEFAULT 1');
    this.db.exec(MODELS);
  }
  #addColumn(table, column, type = 'TEXT') {
    const has = this.db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column);
    if (!has) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
  sql(text) {
    if (!this.#cache.has(text)) this.#cache.set(text, this.db.prepare(text));
    return this.#cache.get(text);
  }
  transaction(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const out = work(); this.db.exec('COMMIT'); return out; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  setting(key, fallback) {
    const row = this.sql('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? JSON.parse(row.value) : fallback;
  }
  set(key, value) {
    this.sql('INSERT INTO settings VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
  }

  createTournament({ levels, perLevel, time, help }) {
    this.sql(`INSERT INTO tournaments (status, levels, games_per_level, base_ms, increment_ms, engine_help, created_at)
      VALUES ('running', ?, ?, ?, ?, ?, ?)`).run(JSON.stringify(levels), perLevel, time?.base ?? null, time?.inc ?? null, Number(help), now());
  }
  tournament() {
    const t = this.sql('SELECT * FROM tournaments ORDER BY id DESC LIMIT 1').get();
    if (!t) return null;
    const { played } = this.sql("SELECT COUNT(*) AS played FROM games WHERE tournament_id = ? AND status = 'finished'").get(t.id);
    return {
      id: t.id, status: t.status, levels: JSON.parse(t.levels), perLevel: t.games_per_level, played, help: Boolean(t.engine_help),
      time: t.base_ms === null ? null : { base: t.base_ms, inc: t.increment_ms },
    };
  }
  tournamentStatus(id, status) {
    this.sql('UPDATE tournaments SET status = ?, finished_at = ? WHERE id = ?').run(status, status === 'finished' ? now() : null, id);
  }
  tournamentScores(id) { return this.sql('SELECT * FROM tournament_scores WHERE tournament_id = ?').all(id); }

  createGame(g) {
    return Number(this.sql(`INSERT INTO games
      (tournament_id, tournament_game, white, black, stockfish_elo, stockfish_move_ms, base_ms, increment_ms, white_clock_ms, black_clock_ms, engine_help, status, started_at)
      VALUES (:tournament, :number, :white, :black, :elo, :engineMs, :base, :inc, :base, :base, :help, 'playing', :at)`)
      .run({ ...g, at: now() }).lastInsertRowid);
  }
  unfinishedGame() { return this.sql("SELECT * FROM games WHERE status = 'playing' ORDER BY id DESC LIMIT 1").get(); }
  game(id) { return this.sql('SELECT * FROM games WHERE id = ?').get(id); }
  moves(id) { return this.sql('SELECT * FROM moves WHERE game_id = ? ORDER BY ply').all(id); }
  setTurn(id, ms) { this.sql('UPDATE games SET turn_ms = ? WHERE id = ?').run(ms, id); }
  // The strength may change mid-game outside tournaments; keep what the game ended with.
  setEngine(id, elo, ms) { this.sql('UPDATE games SET stockfish_elo = ?, stockfish_move_ms = ? WHERE id = ?').run(elo, ms, id); }

  addMove(m, clock) {
    this.transaction(() => {
      this.sql(`INSERT INTO moves (game_id, ply, color, player, san, uci, fen_after, think_ms, clock_ms, comment, model, effort, played_at)
        VALUES (:game, :ply, :color, :player, :san, :uci, :fen, :thinkMs, :clockMs, :comment, :model, :effort, :at)`).run({ ...m, at: now() });
      const side = m.color === 'w' ? 'white' : 'black';
      this.sql(`UPDATE games SET plies = ?, turn_ms = 0, ${side}_think_ms = ${side}_think_ms + ?, white_clock_ms = ?, black_clock_ms = ? WHERE id = ?`)
        .run(m.ply, m.thinkMs, clock?.w ?? null, clock?.b ?? null, m.game);
      for (const [column, value] of [['claude_model', m.model], ['claude_effort', m.effort]]) {
        if (value) this.sql(`UPDATE games SET ${column} = CASE
          WHEN ${column} IS NULL THEN :value
          WHEN instr(', ' || ${column} || ',', ', ' || :value || ',') THEN ${column}
          ELSE ${column} || ', ' || :value END WHERE id = :game`).run({ value, game: m.game });
      }
    });
  }
  addPosition(game, ply, { terminal = null, cp = null, mate = null, depth = null, nodes = null, bestSan = null, lines = null }) {
    this.transaction(() => {
      this.sql('INSERT OR REPLACE INTO positions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(game, ply, terminal, cp, mate, depth, nodes, bestSan, lines?.[0].pv[0] ?? null, lines && JSON.stringify(lines));
      this.sql('UPDATE moves SET eval_cp = ?, eval_mate = ?, eval_depth = ? WHERE game_id = ? AND ply = ?').run(cp, mate, depth, game, ply);
    });
  }
  position(game, ply) {
    const p = this.sql('SELECT * FROM positions WHERE game_id = ? AND ply = ?').get(game, ply);
    return p && { ...p, lines: p.lines && JSON.parse(p.lines) };
  }
  positions(game) { return this.sql('SELECT * FROM positions WHERE game_id = ? ORDER BY ply').all(game); }
  setQuality(game, ply, quality, loss) { this.sql('UPDATE moves SET quality = ?, win_loss = ? WHERE game_id = ? AND ply = ?').run(quality, loss, game, ply); }
  // Positions a stopped server never got to.
  unanalysed() {
    return this.sql(`SELECT id, plies FROM games g WHERE plies > 0
      AND (SELECT COUNT(*) FROM positions WHERE game_id = g.id) < plies + 1 ORDER BY id`).all();
  }
  setPgn(id, pgn) { this.sql('UPDATE games SET pgn = ? WHERE id = ?').run(pgn, id); }
  addSearch(game, ply, player, { ms = null, depth = null, nodes = null, lines }) {
    this.sql('INSERT INTO searches (game_id, ply, player, asked_ms, depth, nodes, lines, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(game, ply, player, ms, depth, nodes, JSON.stringify(lines), now());
  }
  reject(game, ply, player, kind, move, reason) {
    this.sql('INSERT INTO rejected_moves (game_id, ply, player, kind, move, reason, at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(game, ply, player, kind, move, reason, now());
  }
  illegalCount(game) { return this.sql("SELECT COUNT(*) AS n FROM rejected_moves WHERE game_id = ? AND kind = 'illegal' AND player = 'claude'").get(game).n; }

  finishGame(id, { result, winner, reason, fen, pgn, clock }) {
    this.sql(`UPDATE games SET status = 'finished', result = ?, winner = ?, reason = ?, final_fen = ?, pgn = ?,
      white_clock_ms = ?, black_clock_ms = ?, finished_at = ? WHERE id = ?`)
      .run(result, winner, reason, fen, pgn, clock?.w ?? null, clock?.b ?? null, now(), id);
  }
  abandonGame(id) {
    this.sql("UPDATE games SET status = 'abandoned', finished_at = ? WHERE id = ? AND status = 'playing'").run(now(), id);
  }
  lastGame() { return this.sql("SELECT * FROM games WHERE status = 'finished' ORDER BY id DESC LIMIT 1").get(); }
  scores() {
    const out = {};
    for (const g of this.sql("SELECT white, black, winner FROM games WHERE status = 'finished' AND white <> black").all()) {
      const pair = [g.white, g.black].sort();
      const s = (out[pair.join('-')] ??= { [pair[0]]: 0, [pair[1]]: 0, draws: 0 });
      s[g.winner ?? 'draws'] += 1;
    }
    return out;
  }
  allPgn() { return this.sql("SELECT pgn FROM games WHERE status = 'finished' ORDER BY id").all().map((g) => g.pgn).join('\n\n') + '\n'; }
  close() { this.db.close(); }
}
