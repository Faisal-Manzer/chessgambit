# chessgambit

Chess in the browser between you, Claude (through MCP) and Stockfish.

    brew install stockfish
    npm install
    npm start              # http://localhost:5151
    npm run build:analysis # Claude's own search tool, needed by the tests
    npm test

- `server.js`, `game.js`, `db.js`: local server, rules and storage. Finished games restart after 5 seconds with colors swapped.
- `mcp.js`: MCP server, registered in `.mcp.json`. Tools: get_state, wait_for_turn, make_move, resign, new_game. It never exposes Stockfish output.
- Move ratings (`review.js`): brilliant, great, best, excellent, good, inaccuracy, mistake or blunder, from the winning chance each move gives away.
- Engine help: untick "Let Claude use its search engine" under New game to test Claude's own chess. The server then refuses `search`, and the choice is saved with every game and tournament.
- Playing session: to rule out cheating, start Claude with only the chess tools:
  `claude --tools "" --strict-mcp-config --mcp-config .mcp.json "$(cat PLAY.md)"`
- Analysis bar: a second, full-strength Stockfish scores each position for the browser only. Turn it off with "Show analysis bar".
- Tournament: Claude vs Stockfish, 10 games at each of 9 levels (1320, then 1500 to 2900 in steps of 200).
- Clock: 10 minutes a side by default, nothing added per move. Each side's first move is free. Running out loses. Pause freezes it, and stopping the server pauses the game.
- `PLAY.md`: prompt for a Claude Code session that should play.
- `analysis/`: Claude's own search tool. It does not use Stockfish. `node analysis/play.js 2` plays two games unattended.
- `data/chess.db`: SQLite, the only store. Tables `tournaments`, `games`, `moves` (time used, clock, evaluation, Claude's comment, model, effort and rating), `positions` (full-strength Stockfish on every position: best move and lines), `searches` (Stockfish's own search and Claude's search tool runs), `rejected_moves`, and the views `move_quality`, `tournament_scores` and `model_scores`. A hook (`.claude/hooks/stamp-move.js`) adds Claude's real model and effort level to each move; it also approves `make_move` without asking. Delete `data/` with the server stopped to start over.

Environment: `PORT`, `STOCKFISH_PATH`, `DATA_DIR`, `RESTART_MS`, and `CHESS_URL` for the MCP server.

Example queries:

    sqlite3 data/chess.db "SELECT * FROM tournament_scores"
    sqlite3 data/chess.db "SELECT ply, san, think_ms, clock_ms, eval_cp, model, effort FROM moves WHERE game_id = 1"

## License

MIT, see `LICENSE`. Stockfish is installed separately and is licensed under GPL-3.0.
