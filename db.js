import { DatabaseSync } from 'node:sqlite';
import { describe } from './players.js';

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
CREATE TABLE IF NOT EXISTS players (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,          -- identifies the exact setup
  name TEXT NOT NULL, kind TEXT NOT NULL,
  model TEXT, effort TEXT, engine_help INTEGER, -- Claude
  elo INTEGER, move_ms INTEGER,      -- Stockfish; NULL Elo is full strength
  created_at TEXT NOT NULL
);
-- Every version of PLAY.md that was in the project when a game started.
CREATE TABLE IF NOT EXISTS instructions (hash TEXT PRIMARY KEY, text TEXT NOT NULL, first_seen TEXT NOT NULL);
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
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY, game_id INTEGER REFERENCES games(id), ply INTEGER,
  type TEXT NOT NULL,                -- started, paused, resumed, server stopped, restored, finished, abandoned
  detail TEXT, at TEXT NOT NULL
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
CREATE INDEX IF NOT EXISTS moves_by_tool_use ON moves(tool_use_id);
DROP VIEW IF EXISTS standings;
DROP VIEW IF EXISTS player_results;
CREATE VIEW player_results AS
  SELECT g.id AS game_id, g.tournament_id, s.color, p.id AS player_id, p.name AS player, o.id AS opponent_id, o.name AS opponent,
    CASE WHEN g.winner IS NULL THEN 0.5 WHEN g.result = s.win THEN 1.0 ELSE 0.0 END AS score, g.reason, g.plies,
    (SELECT SUM(think_ms) FROM moves WHERE game_id = g.id AND color = s.c) AS think_ms,
    (SELECT COUNT(*) FROM moves WHERE game_id = g.id AND color = s.c) AS moves,
    (SELECT AVG(win_loss) FROM moves WHERE game_id = g.id AND color = s.c) AS avg_win_loss,
    (SELECT ROUND(AVG(accuracy), 1) FROM moves WHERE game_id = g.id AND color = s.c) AS accuracy,
    (SELECT SUM(output_tokens) FROM moves WHERE game_id = g.id AND color = s.c) AS output_tokens,
    (SELECT SUM(thinking_tokens) FROM moves WHERE game_id = g.id AND color = s.c) AS thinking_tokens
  FROM games g JOIN (SELECT 'white' AS color, 'w' AS c, '1-0' AS win UNION ALL SELECT 'black', 'b', '0-1') s
  JOIN players p ON p.id = CASE s.c WHEN 'w' THEN g.white_player_id ELSE g.black_player_id END
  JOIN players o ON o.id = CASE s.c WHEN 'w' THEN g.black_player_id ELSE g.white_player_id END
  WHERE g.status = 'finished' AND g.mixed = 0;
CREATE VIEW standings AS
  SELECT player_id, player, COUNT(*) AS games, SUM(score = 1) AS wins, SUM(score = 0.5) AS draws, SUM(score = 0) AS losses,
    SUM(score) AS points, ROUND(SUM(think_ms) / 1000.0 / SUM(moves), 1) AS seconds_per_move,
    ROUND(AVG(accuracy), 1) AS accuracy, ROUND(AVG(avg_win_loss), 2) AS avg_win_loss, ROUND(1.0 * SUM(thinking_tokens) / SUM(moves)) AS thinking_tokens_per_move
  FROM player_results GROUP BY player_id;
DROP VIEW IF EXISTS game_tokens;
-- Tokens Claude used in each game. counted_moves below moves means some counts never arrived.
CREATE VIEW game_tokens AS
  SELECT g.id AS game_id, g.tournament_id, g.stockfish_elo AS elo, g.status, g.result, g.reason, g.claude_model, g.claude_effort, g.engine_help,
    COUNT(*) AS moves, COUNT(m.output_tokens) AS counted_moves, SUM(m.requests) AS requests,
    SUM(m.input_tokens) AS input_tokens, SUM(m.cache_write_tokens) AS cache_write_tokens, SUM(m.cache_read_tokens) AS cache_read_tokens,
    SUM(m.output_tokens) AS output_tokens, SUM(m.thinking_tokens) AS thinking_tokens,
    SUM(m.input_tokens + m.cache_write_tokens + m.cache_read_tokens + m.output_tokens) AS total_tokens
  FROM games g JOIN moves m ON m.game_id = g.id AND m.player = 'claude'
  GROUP BY g.id;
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
    for (const c of ['name', 'claude_model', 'claude_effort']) this.#addColumn('tournaments', c); // the setup is fixed by Claude's first move
    this.#addColumn('moves', 'accuracy', 'REAL'); // 0 to 100
    for (const c of ['fen', 'phase', 'history']) this.#addColumn('positions', c); // history: JSON, first choice at each depth
    for (const c of ['material_white', 'material_black', 'legal_moves', 'in_check']) this.#addColumn('positions', c, 'INTEGER');
    this.#addColumn('searches', 'history');
    for (const c of ['session_id', 'tool_use_id', 'client']) this.#addColumn('moves', c);
    for (const c of ['player_id', 'requests', 'input_tokens', 'cache_write_tokens', 'cache_read_tokens', 'output_tokens', 'thinking_tokens'])
      this.#addColumn('moves', c, 'INTEGER');
    for (const c of ['white_player_id', 'black_player_id']) this.#addColumn('games', c, 'INTEGER');
    this.#addColumn('games', 'mixed', 'INTEGER NOT NULL DEFAULT 0'); // a side changed setup mid-game
    this.#addColumn('games', 'environment'); // JSON: versions, engine settings, machine
    this.#addColumn('games', 'instructions_hash');
    this.db.exec(MODELS);
    this.#namePlayers();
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

  // Games saved before players existed.
  #namePlayers() {
    const old = this.sql('SELECT DISTINCT game_id FROM moves WHERE player_id IS NULL').all();
    if (old.length) this.transaction(() => {
      for (const { game_id: id } of old) {
        const g = this.game(id);
        for (const m of this.moves(id)) this.#seat(id, m.ply, m.color, describe({
          kind: m.player, model: m.model, effort: m.effort, help: g.engine_help, elo: g.stockfish_elo, ms: g.stockfish_move_ms }));
      }
    });
  }
  #seat(game, ply, color, p) {
    this.sql(`INSERT OR IGNORE INTO players (key, name, kind, model, effort, engine_help, elo, move_ms, created_at)
      VALUES (:key, :name, :kind, :model, :effort, :help, :elo, :ms, :at)`).run({ ...p, at: now() });
    const { id } = this.sql('SELECT id FROM players WHERE key = ?').get(p.key);
    this.sql('UPDATE moves SET player_id = ? WHERE game_id = ? AND ply = ?').run(id, game, ply);
    const column = color === 'w' ? 'white_player_id' : 'black_player_id';
    this.sql(`UPDATE games SET mixed = CASE WHEN ${column} IS NOT NULL AND ${column} <> :id THEN 1 ELSE mixed END,
      ${column} = COALESCE(${column}, :id) WHERE id = :game`).run({ id, game });
  }
  player(id) { return id === null ? undefined : this.sql('SELECT * FROM players WHERE id = ?').get(id); }
  standings() { return this.sql('SELECT * FROM standings ORDER BY points / games DESC, games DESC').all(); }
  describeGame(id, environment, instructions) {
    if (instructions) this.sql('INSERT OR IGNORE INTO instructions VALUES (?, ?, ?)').run(instructions.hash, instructions.text, now());
    this.sql('UPDATE games SET environment = ?, instructions_hash = COALESCE(?, instructions_hash) WHERE id = ?')
      .run(JSON.stringify(environment), instructions?.hash ?? null, id);
  }
  setTokens(list) {
    return this.transaction(() => list.reduce((n, t) => n + Number(this.sql(`UPDATE moves SET requests = ?, input_tokens = ?,
      cache_write_tokens = ?, cache_read_tokens = ?, output_tokens = ?, thinking_tokens = ? WHERE tool_use_id = ?`)
      .run(t.requests, t.input, t.cacheWrite, t.cacheRead, t.output, t.thinking, t.toolUseId).changes), 0));
  }

  // Null until the first count of the game arrives.
  tokens(game) {
    const t = this.sql('SELECT * FROM game_tokens WHERE game_id = ?').get(game);
    return t?.counted_moves ? {
      total: t.total_tokens, input: t.input_tokens + t.cache_write_tokens, cached: t.cache_read_tokens,
      output: t.output_tokens, thinking: t.thinking_tokens,
    } : null;
  }

  setting(key, fallback) {
    const row = this.sql('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? JSON.parse(row.value) : fallback;
  }
  set(key, value) {
    this.sql('INSERT INTO settings VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
  }

  createTournament({ name, levels, perLevel, time, help }) {
    return Number(this.sql(`INSERT INTO tournaments (status, name, levels, games_per_level, base_ms, increment_ms, engine_help, created_at)
      VALUES ('running', ?, ?, ?, ?, ?, ?, ?)`).run(name, JSON.stringify(levels), perLevel, time?.base ?? null, time?.inc ?? null, Number(help), now()).lastInsertRowid);
  }
  // Without an id: the latest one.
  tournament(id = null) {
    const t = this.sql('SELECT * FROM tournaments WHERE :id IS NULL OR id = :id ORDER BY id DESC LIMIT 1').get({ id });
    if (!t) return null;
    const { played } = this.sql("SELECT COUNT(*) AS played FROM games WHERE tournament_id = ? AND status = 'finished'").get(t.id);
    return {
      id: t.id, name: t.name ?? `Tournament ${t.id}`, model: t.claude_model, effort: t.claude_effort, status: t.status, levels: JSON.parse(t.levels), perLevel: t.games_per_level, played, help: Boolean(t.engine_help),
      time: t.base_ms === null ? null : { base: t.base_ms, inc: t.increment_ms },
    };
  }
  tournaments() {
    return this.sql('SELECT id FROM tournaments ORDER BY id DESC').all().map(({ id }) => {
      const { levels, perLevel, ...t } = this.tournament(id);
      const { points } = this.sql('SELECT COALESCE(SUM(points), 0) AS points FROM tournament_scores WHERE tournament_id = ?').get(id);
      return { ...t, total: levels.length * perLevel, points };
    });
  }
  tournamentPlayer(id, model, effort) { this.sql('UPDATE tournaments SET claude_model = ?, claude_effort = ? WHERE id = ?').run(model, effort, id); }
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
  game(id) { return this.sql('SELECT g.*, t.name AS tournament_name FROM games g LEFT JOIN tournaments t ON t.id = g.tournament_id WHERE g.id = ?').get(id); }
  moves(id) { return this.sql('SELECT * FROM moves WHERE game_id = ? ORDER BY ply').all(id); }
  setTurn(id, ms) { this.sql('UPDATE games SET turn_ms = ? WHERE id = ?').run(ms, id); }
  // The strength may change mid-game outside tournaments; keep what the game ended with.
  setEngine(id, elo, ms) { this.sql('UPDATE games SET stockfish_elo = ?, stockfish_move_ms = ? WHERE id = ?').run(elo, ms, id); }

  addMove({ setup, ...m }, clock) {
    this.transaction(() => {
      this.sql(`INSERT INTO moves (game_id, ply, color, player, san, uci, fen_after, think_ms, clock_ms, comment, model, effort, session_id, tool_use_id, client, played_at)
        VALUES (:game, :ply, :color, :player, :san, :uci, :fen, :thinkMs, :clockMs, :comment, :model, :effort, :session, :toolUseId, :client, :at)`).run({ ...m, at: now() });
      this.#seat(m.game, m.ply, m.color, setup);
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
  addPosition(game, ply, { terminal = null, cp = null, mate = null, depth = null, nodes = null, bestSan = null, lines = null, history = null, facts }) {
    this.transaction(() => {
      this.sql(`INSERT OR REPLACE INTO positions (game_id, ply, terminal, cp, mate, depth, nodes, best_san, best_uci, lines, history)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(game, ply, terminal, cp, mate, depth, nodes, bestSan,
        lines?.[0].pv[0] ?? null, lines && JSON.stringify(lines), history && JSON.stringify(history));
      this.setFacts(game, ply, facts);
      this.sql('UPDATE moves SET eval_cp = ?, eval_mate = ?, eval_depth = ? WHERE game_id = ? AND ply = ?').run(cp, mate, depth, game, ply);
    });
  }
  setFacts(game, ply, f) {
    this.sql(`UPDATE positions SET fen = ?, phase = ?, material_white = ?, material_black = ?, legal_moves = ?, in_check = ? WHERE game_id = ? AND ply = ?`)
      .run(f.fen, f.phase, f.materialWhite, f.materialBlack, f.legalMoves, f.inCheck, game, ply);
  }
  // Rows written before these columns existed.
  missingFacts() { return this.sql('SELECT game_id, ply FROM positions WHERE fen IS NULL').all(); }
  missingAccuracy() { return this.sql('SELECT game_id, ply, quality, win_loss FROM moves WHERE win_loss IS NOT NULL AND accuracy IS NULL').all(); }
  event(game, ply, type, detail = null) {
    this.sql('INSERT INTO events (game_id, ply, type, detail, at) VALUES (?, ?, ?, ?, ?)').run(game, ply, type, detail && JSON.stringify(detail), now());
  }
  position(game, ply) {
    const p = this.sql('SELECT * FROM positions WHERE game_id = ? AND ply = ?').get(game, ply);
    return p && { ...p, lines: p.lines && JSON.parse(p.lines) };
  }
  positions(game) { return this.sql('SELECT * FROM positions WHERE game_id = ? ORDER BY ply').all(game); }
  setQuality(game, ply, quality, loss, accuracy) {
    this.sql('UPDATE moves SET quality = ?, win_loss = ?, accuracy = ? WHERE game_id = ? AND ply = ?').run(quality, loss, accuracy, game, ply);
  }
  // Positions a stopped server never got to.
  unanalysed() {
    return this.sql(`SELECT id, plies FROM games g WHERE plies > 0
      AND (SELECT COUNT(*) FROM positions WHERE game_id = g.id) < plies + 1 ORDER BY id`).all();
  }
  setPgn(id, pgn) { this.sql('UPDATE games SET pgn = ? WHERE id = ?').run(pgn, id); }
  addSearch(game, ply, player, { ms = null, depth = null, nodes = null, lines, history = null }) {
    this.sql('INSERT INTO searches (game_id, ply, player, asked_ms, depth, nodes, lines, history, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(game, ply, player, ms, depth, nodes, JSON.stringify(lines), history && JSON.stringify(history), now());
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
  allPgn(tournament = null) {
    return this.sql("SELECT pgn FROM games WHERE status = 'finished' AND (:t IS NULL OR tournament_id = :t) ORDER BY id").all({ t: tournament }).map((g) => g.pgn).join('\n\n') + '\n';
  }
  close() { this.db.close(); }
}
