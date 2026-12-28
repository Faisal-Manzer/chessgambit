# chessgambit

Chess in the browser between you, Claude (through MCP) and Stockfish.

    brew install stockfish
    npm install
    npm start              # http://localhost:5151
    npm run build:analysis # Claude's own search tool, needed by the tests
    npm test

## Let Claude play

With the server running, start a tournament or a game with Claude in the browser. Then, in a second terminal in this folder:

    claude --model claude-fable-5-2 --effort max --tools "" --strict-mcp-config --mcp-config .mcp.json -- "$(cat PLAY.md)"

- Change `--model` and `--effort` to choose the player. Each combination gets its own standings.
- `--tools ""` and `--strict-mcp-config` leave Claude only the chess tools, so it cannot run Stockfish or read the database.
- Keep the `--` before the prompt. Without it, the prompt is read as an MCP config file.
- Accept the folder trust prompt the first time.
- Press "Pause clock" before closing the session in the middle of a game.

## How it works

- `server.js`, `game.js`, `db.js`: local server, rules and storage. Finished games restart after 5 seconds with colors swapped.
- `mcp.js`: MCP server, registered in `.mcp.json`. Tools: get_state, wait_for_turn, make_move, search, resign, new_game, resume_game, list_tournaments, start_tournament, continue_tournament. It never exposes Stockfish output.
- Move ratings (`review.js`): brilliant, great, best, excellent, good, inaccuracy, mistake or blunder, from the winning chance each move gives away.
- Players (`players.js`): a player is an exact setup, such as "Fable 5.2, max, no engine" or "Stockfish 1500". Changing model or effort mid-game marks the game `mixed` and leaves it out of the standings.
- Token counts: a background hook (`.claude/hooks/record-tokens.js`) adds input, output and thinking tokens to each of Claude's moves. It reads counts from the session log, never content.
- Engine help: untick "Let Claude use its search engine" under New game to test Claude's own chess. The server then refuses `search`, and the choice is saved with every game and tournament.
- Analysis bar: a second, full-strength Stockfish scores each position for the browser only. Turn it off with "Show analysis bar".
- Tournaments: Claude vs Stockfish at any levels, games per level and time, set on the page or with the `start_tournament` tool. Each has a name and an id. Claude's first move fixes its model and effort for the whole tournament; another setup is refused. You can leave one, play another and continue later.
- Pausing: "Pause clock" stops everything, and the server also pauses when the playing session ends or fails, such as when credit runs out (`.claude/hooks/pause-on-stop.js`). A new session resumes with `resume_game`.
- Clock: 10 minutes a side by default, nothing added per move. Each side's first move is free. Running out loses. Pause freezes it, and stopping the server pauses the game.
- `PLAY.md`: prompt for a Claude Code session that should play.
- `analysis/`: Claude's own search tool. It does not use Stockfish. `node analysis/play.js 2` plays two games unattended.
- `data/chess.db`: SQLite, the only store. Tables `tournaments`, `games`, `moves` (time used, clock, evaluation, Claude's comment, model, effort and rating), `positions` (every position: FEN, phase, material, best move, top three lines, and the first choice at each depth), `searches` (Stockfish's own search and Claude's search tool runs), `events` (starts, pauses, server stops, finishes), `rejected_moves`, `players`, `instructions` (each version of `PLAY.md`), and the views `standings`, `player_results`, `game_tokens` (Claude's token totals per game), `move_quality`, `tournament_scores` and `model_scores`. A hook (`.claude/hooks/stamp-move.js`) adds Claude's real model and effort level to each move; it also approves `make_move` without asking. Delete `data/` with the server stopped to start over.

Environment: `PORT`, `STOCKFISH_PATH`, `DATA_DIR`, `RESTART_MS`, and `CHESS_URL` for the MCP server.

Example queries:

    sqlite3 data/chess.db "SELECT * FROM standings"
    sqlite3 data/chess.db "SELECT ply, san, think_ms, clock_ms, eval_cp, model, effort FROM moves WHERE game_id = 1"

## License

MIT, see `LICENSE`. Stockfish is installed separately and is licensed under GPL-3.0.
