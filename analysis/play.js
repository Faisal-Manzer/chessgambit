// Plays Claude's seat through the MCP server, choosing the top move from ./think.
// Usage: node analysis/play.js [games=1] [ms per move=800]
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const [games = 1, ms = 800] = process.argv.slice(2).map(Number);
const path = (p) => fileURLToPath(new URL(p, import.meta.url));
const client = new Client({ name: 'analysis-player', version: '1.0.0' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [path('../mcp.js')], env: { ...process.env } }));
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 610_000 });
  const text = r.content[0].text;
  if (r.isError) throw new Error(text);
  return JSON.parse(text.slice(text.lastIndexOf('\n') + 1));
};

const first = (await call('get_state')).game;
let reported = first - 1;
for (;;) {
  const s = await call('wait_for_turn', { seconds: 30 });
  if (s.lastGame && s.lastGame.game > reported) {
    reported = s.lastGame.game;
    const { game, white, black, score, reason } = s.lastGame;
    console.log(`game ${game}: ${white} vs ${black} ${score} (${reason})`);
  }
  if (s.game >= first + games || !s.claudeColor) break;
  if (s.tournament?.active) { console.log('Tournament games need Claude itself. Stopping.'); break; }
  if (!s.engineHelp) { console.log('This game allows no engine help. Stopping.'); break; }
  if (!s.claudeToMove) continue;
  const { stdout } = await promisify(execFile)(path('./think'), ['go', String(ms), '1', ...s.uci]);
  const [[, score, move, reply]] = [...stdout.matchAll(/^d\d+ {2}(mate -?\d+|\S+) {2}(\S+)(?: (\S+))?/gm)];
  try {
    await call('make_move', { game: s.game, model: 'analysis-script', effort: 'none', move, comment: `My search says ${score}${reply ? `, expecting ${reply}` : ''}.` });
  } catch (e) { if (!/over|Current game/.test(e.message)) throw e; }
}
await client.close();
