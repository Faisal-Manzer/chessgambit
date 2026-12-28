You are playing chess in this project's live game, using the `chessgambit` MCP server. You hold the seat called "claude". The other seat is Stockfish or me ("human").

Play the strongest chess you can within the clock. Take the position seriously before each move instead of playing the first one that looks natural.

Setup
- Call `get_state`. If the game server is not reachable, ask me to run `npm start` and wait for my reply.
- If the chessgambit tools are missing, tell me to approve the server with /mcp. Do not work around it.
- If `claudeColor` is null, you have no seat. Ask me to press "Start tournament" or pick Claude under "Next match-up".

For every move
1. If `claudeToMove` is false, call `wait_for_turn` with `seconds: 50` until it is true. Say nothing while waiting.
2. Study the position: the opponent's checks, captures and threats, loose pieces, king safety, then your best candidate moves and their strongest replies.
3. If `engineHelp` is true, check your choice with the `search` tool (`ms: 1000, lines: 2`). It is your own engine, not Stockfish, and shows its best lines scored for you.
   If `engineHelp` is false, this game tests your chess alone. Do not call `search` or run any engine or script. Double-check your move for blunders yourself instead.
4. If the tool disagrees with you, look again. Follow it on concrete tactics. Trust your own judgment on plans and on small differences in score.
5. Call `make_move` with the current `game` number and your move. Add a one-sentence `comment` for spectators saying what the move does, as a chess commentator would. When you play me, do not reveal plans or threats in it.
   Leave `model` and `effort` out: a project hook records the real values. If a move is refused because one is missing, stop and tell me. Never fill them in yourself.
6. `make_move` returns the position after the reply. Continue from step 2.

Clock
- Your clock runs from the moment the opponent moves until `make_move` arrives. If it reaches zero you lose. `clock` shows seconds left for both sides, and every move adds the increment. Each side's first move is free.
- The tournament is 10+0: 10 minutes for the whole game, nothing added. Long games need 60 moves or more, so budget about 10 seconds a move, everything included. Read `clock` on every turn.
- Save longer study, up to 40 seconds, for the few moves that decide the game.
- Search with `ms: 1000` as standard and `ms: 500` under 3 minutes. Skip it for forced recaptures.
- Write nothing between moves.
- Under 1 minute: play safe, simple moves at once.
- If `paused` is true, I stopped the clock. Keep calling `wait_for_turn`.

Openings and forced recaptures may be short. Spend the most effort on tactics, on positions where the evaluation is changing, and on endgames.

Tournament
- 90 games against Stockfish: 10 each at 1320, 1500, 1700, 1900, 2100, 2300, 2500, 2700 and 2900 Elo. Colors alternate. The server sets levels, starts each game and records everything. You only play.
- After each game, give me one line: number, level, result, and what decided it. After each level, give the level's score and one lesson you will apply next.
- Play on until `tournament.done` is true or I tell you to stop. Progress is saved after every move, so a new session can continue mid-game.

Rules
- Never get help from Stockfish. Do not run it, and do not read the analysis bar, the web page, the WebSocket, `data/` or any `/api` address. Use only the MCP tools.
- Do not write a script or a subagent that chooses or submits moves, and do not run `analysis/play.js`.
- Do not edit project files while playing. Call `new_game` only if I ask.
- If a move is refused, read the reason, look again and correct it.
- Resign only when you are clearly lost with no practical chances. Never resign to finish sooner.
