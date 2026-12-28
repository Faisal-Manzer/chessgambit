import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, extname, join } from 'node:path';
import { WebSocketServer } from 'ws';
import { Match } from './game.js';
import { Stockfish } from './stockfish.js';

const root = dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT ?? 5151);
const match = new Match({
  engine: new Stockfish(),
  analyst: new Stockfish({ threads: 2, lines: 3 }),
  dataDir: process.env.DATA_DIR ?? join(root, 'data'),
  restartMs: Number(process.env.RESTART_MS ?? 5000),
});

const FILES = {
  '/': 'public/index.html', '/app.js': 'public/app.js', '/pieces.js': 'public/pieces.js',
  '/style.css': 'public/style.css',
};
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };

// Local only: other websites open in the same browser must not reach the game.
const localHost = (h = '') => /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(h);
const trusted = (req) => localHost(req.headers.host)
  && (!req.headers.origin || req.headers.origin === `http://${req.headers.host}`);

async function body(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 10_000) throw Object.assign(new Error('Request too large'), { status: 413 });
  }
  try { return raw ? JSON.parse(raw) : {}; }
  catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
}

// Resolves once it is Claude's move, or at the timeout.
function claudeTurn(ms, req) {
  return new Promise((resolve) => {
    const done = () => { clearTimeout(t); match.off('change', check); resolve(); };
    const check = () => { if (match.toMove() === 'claude') done(); };
    const t = setTimeout(done, ms);
    match.on('change', check);
    req.on('close', done);
    check();
  });
}

const routes = {
  'POST /api/you/move': async (_, b) => { match.play('you', { from: b.from, to: b.to, promotion: b.promotion }, { game: b.game }); return match.view(); },
  'POST /api/you/resign': async (_, b) => { match.resign('you', b); return match.view(); },
  'POST /api/new': async (_, b) => { match.newGame(b.seats, b.time, b.help); return match.view(); },
  'POST /api/engine': async (_, b) => { match.configureEngine(b); return match.view(); },
  'POST /api/tournament': async (_, b) => {
    const act = { start: 'startTournament', leave: 'leaveTournament', continue: 'continueTournament' }[b.action];
    if (!act) throw Object.assign(new Error('Unknown action'), { status: 400 });
    match[act](b);
    return match.view();
  },
  'POST /api/pause': async (_, b) => { if (b.on) match.pause(); else match.resume(); return match.view(); },
  'POST /api/bar': async (_, b) => { match.showBar(b.on); return match.view(); },
  'GET /api/claude/tournaments': async () => ({ tournaments: match.tournaments }),
  'POST /api/claude/tournament': async (_, b) => {
    if (b.action === 'start') match.startTournament(b); else match.continueTournament(b);
    return match.claudeView();
  },
  'POST /api/claude/resume': async () => { match.resume(); return match.claudeView(); },
  'POST /api/claude/stopped': async (_, b) => match.sessionStopped(b),
  'GET /api/claude/state': async () => match.claudeView(),
  'GET /api/claude/wait': async (req, _, url) => {
    const ms = Math.min(Number(url.searchParams.get('ms')) || 50_000, 600_000);
    await claudeTurn(ms, req);
    return match.claudeView();
  },
  'POST /api/claude/move': async (_, b) => {
    const made = match.claudeMove({ move: String(b.move), game: b.game, model: b.model, effort: b.effort, session: b.session, toolUseId: b.toolUseId, client: b.client, comment: b.comment && String(b.comment).slice(0, 280) });
    return { played: made.san, ...match.claudeView() };
  },
  'POST /api/claude/tokens': async (_, b) => ({ updated: match.recordTokens(b.moves) }),
  'POST /api/claude/search': async (_, b) => match.claudeSearch(b),
  'POST /api/claude/resign': async (_, b) => { match.resign('claude', b); return match.claudeView(); },
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const json = (status, data) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(data));
  };
  try {
    if (!trusted(req)) return json(403, { error: 'Only local requests are allowed.' });
    const route = routes[`${req.method} ${url.pathname}`];
    if (route) {
      const data = req.method === 'POST' ? await body(req) : null;
      if (url.pathname.startsWith('/api/claude/')) { match.claudeSeen = Date.now(); match.emit('change'); }
      return json(200, await route(req, data, url));
    }
    if (req.method === 'GET' && url.pathname === '/games.pgn') {
      res.writeHead(200, { 'content-type': 'application/x-chess-pgn', 'content-disposition': 'attachment; filename="chessgambit.pgn"' });
      return res.end(match.store.allPgn(Number(url.searchParams.get('tournament')) || null));
    }
    const file = req.method === 'GET' && FILES[url.pathname];
    if (!file) return json(404, { error: 'Not found' });
    const content = await readFile(join(root, file));
    res.writeHead(200, { 'content-type': TYPES[extname(file)], 'cache-control': 'no-cache' });
    res.end(content);
  } catch (e) {
    if (!e.status) console.error(e);
    json(e.status ?? 500, { error: e.message });
  }
});

const wss = new WebSocketServer({ server, verifyClient: ({ req }) => trusted(req) });
wss.on('connection', (ws) => ws.send(JSON.stringify(match.view())));
match.on('change', () => {
  const message = JSON.stringify(match.view());
  for (const ws of wss.clients) if (ws.readyState === ws.OPEN) ws.send(message);
});

wss.on('error', () => {});
server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${port} is in use. Set PORT to another one.` : e);
  process.exit(1);
});
server.listen(port, '127.0.0.1', () => console.log(`chessgambit on http://localhost:${server.address().port}`));
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { match.close(); process.exit(0); });
