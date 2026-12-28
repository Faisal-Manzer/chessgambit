import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const base = process.env.CHESS_URL ?? 'http://127.0.0.1:5151';
const server = new McpServer({ name: 'chessgambit', version: '1.0.0' });

async function call(method, path, data) {
  let res;
  try {
    res = await fetch(base + path, {
      method, headers: { 'content-type': 'application/json' }, body: data && JSON.stringify(data),
    });
  } catch {
    return { isError: true, content: [{ type: 'text', text: `Game server not reachable at ${base}. Run "npm start" first.` }] };
  }
  const out = await res.json();
  if (!res.ok) return { isError: true, content: [{ type: 'text', text: out.error }] };
  const { board, ...rest } = out;
  return { content: [{ type: 'text', text: `${board ? `${board}\n\n` : ''}${JSON.stringify(rest)}` }] };
}

const game = z.number().int().describe('Game number from get_state or wait_for_turn. Guards against moving in the wrong game after an auto-restart.');

server.registerTool('get_state', {
  description: 'Current game: board, FEN, move history, whose turn, scores. Contains no engine evaluation.',
  inputSchema: {},
}, () => call('GET', '/api/claude/state'));

server.registerTool('wait_for_turn', {
  description: 'Block until it is your move, across auto-restarts, then return the state. On timeout claudeToMove is false; call again.',
  inputSchema: { seconds: z.number().min(1).max(600).default(50) },
}, ({ seconds }) => call('GET', `/api/claude/wait?ms=${Math.round(seconds * 1000)}`));

server.registerTool('search', {
  description: 'Run your own search tool on the current position. Returns its best lines, scored in pawns for you. It is not Stockfish. Each run is recorded. Your clock keeps running. Refused when engineHelp is false in the game state.',
  inputSchema: {
    game,
    ms: z.number().int().min(50).max(10000).default(1000).describe('Search time'),
    lines: z.number().int().min(1).max(5).default(2).describe('How many moves to compare'),
  },
}, (args) => call('POST', '/api/claude/search', args));

server.registerTool('make_move', {
  description: 'Play your move, then wait up to 50 seconds for the reply and return the next state. If claudeToMove is false in the result, call wait_for_turn.',
  inputSchema: {
    game,
    move: z.string().describe('SAN (Nf3, exd5, O-O, e8=Q) or UCI (g1f3, e7e8q)'),
    model: z.string().optional().describe('Leave out. The project hook fills in the real model ID.'),
    effort: z.string().optional().describe('Leave out. The project hook fills in the real effort level.'),
    session: z.string().optional().describe('Leave out. Filled in by the project hook.'),
    toolUseId: z.string().optional().describe('Leave out. Filled in by the project hook.'),
    comment: z.string().max(280).optional().describe('One sentence for spectators on what the move does. Shown next to the board and saved with the game'),
  },
}, async (args) => {
  const client = server.server.getClientVersion();
  const r = await call('POST', '/api/claude/move', { ...args, client: client && `${client.name} ${client.version}` });
  return r.isError ? r : call('GET', '/api/claude/wait?ms=50000');
});

server.registerTool('resign', {
  description: 'Resign the current game.', inputSchema: { game },
}, (args) => call('POST', '/api/claude/resign', args));

server.registerTool('resume_game', {
  description: 'Restart a paused clock and return the state. Call it once when you begin a session or the user tells you to continue. If the game is paused while you are playing, the user did it: keep waiting instead.',
  inputSchema: {},
}, () => call('POST', '/api/claude/resume', {}));

server.registerTool('list_tournaments', {
  description: 'All tournaments: id, name, player, status, games played and points.', inputSchema: {},
}, () => call('GET', '/api/claude/tournaments'));

server.registerTool('start_tournament', {
  description: 'Start a tournament of Claude against Stockfish. Only when the user asks. Any unfinished game outside a tournament is dropped.',
  inputSchema: {
    name: z.string().max(60).describe('Such as fable-max'),
    levels: z.array(z.union([z.number().int(), z.literal('full')])).optional().describe('Stockfish Elo levels in playing order, 1320 to 3190, or "full" for full strength. Leave out for the standard list'),
    perLevel: z.number().int().min(1).max(100).default(10).describe('Games per level'),
    time: z.string().default('5+0').describe('Minutes plus seconds added per move, such as 5+0 or 10+0, or none'),
    help: z.boolean().default(false).describe('Whether Claude may use its search tool'),
  },
}, (args) => call('POST', '/api/claude/tournament', { action: 'start', ...args }));

server.registerTool('continue_tournament', {
  description: 'Continue a tournament the user left. Only when the user asks.',
  inputSchema: { id: z.number().int().describe('From list_tournaments') },
}, (args) => call('POST', '/api/claude/tournament', { action: 'continue', ...args }));

const seat = z.enum(['human', 'claude', 'stockfish']);
server.registerTool('new_game', {
  description: 'Abandon the current game without scoring it and start another. Only when the user asks.',
  inputSchema: { white: seat, black: seat },
}, async ({ white, black }) => {
  const r = await call('POST', '/api/new', { seats: { w: white.replace('human', 'you'), b: black.replace('human', 'you') } });
  return r.isError ? r : call('GET', '/api/claude/state');
});

await server.connect(new StdioServerTransport());
