import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Chess } from 'chess.js';

test('MCP client plays real Stockfish through an auto-restart', { timeout: 60_000 }, async (t) => {
  const cwd = new URL('..', import.meta.url).pathname;
  const srv = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], { cwd, env: { ...process.env, PORT: 0, RESTART_MS: 100, DATA_DIR: mkdtempSync(join(tmpdir(), 'chess-')) } });
  t.after(() => srv.kill());
  const url = String((await once(srv.stdout, 'data'))[0]).match(/http\S+/)[0];
  await fetch(url + '/api/engine', { method: 'POST', body: JSON.stringify({ ms: 50 }) });
  const evil = await fetch(url + '/api/new', { method: 'POST', body: '{}', headers: { origin: 'http://evil.example' } });
  assert.equal(evil.status, 403);

  const client = new Client({ name: 't', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['mcp.js'], cwd, env: { ...process.env, CHESS_URL: url } }));
  t.after(() => client.close());
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = r.content[0].text;
    return r.isError ? { error: text } : JSON.parse(text.slice(text.lastIndexOf('\n') + 1));
  };
  await call('new_game', { white: 'claude', black: 'stockfish' });
  let s = await call('wait_for_turn', { seconds: 10 });
  assert.equal(s.claudeColor, 'w');
  assert.match((await call('make_move', { model: 'claude-test-1', effort: 'medium', game: s.game, move: 'e5' })).error, /Illegal/);
  for (let i = 0; i < 6; i++) {
    const c = new Chess(s.fen);
    s = await call('make_move', { model: 'claude-test-1', effort: 'medium', game: s.game, move: c.moves()[0] });
    assert.ok(s.claudeToMove);
  }
  const first = s.game;
  await call('resign', { game: first });
  s = await call('wait_for_turn', { seconds: 10 });
  assert.equal(s.game, first + 1);
  assert.equal(s.claudeColor, 'b');
  assert.equal(s.san.length, 1);
  assert.equal(s.lastGame.reason, 'resignation');
  assert.equal(s.scores['claude-stockfish'].stockfish, 1);
});
