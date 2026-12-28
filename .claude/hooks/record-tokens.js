// Runs in the background after make_move and when Claude stops. Adds up the token counts of the
// requests behind each move and sends them to the game server. Reads counts only, never content.
import { open } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

const TAIL = 4 * 1024 * 1024;
const ZERO = { requests: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, thinking: 0 };

export function tokensPerMove(text) {
  const moves = new Map(), seen = new Set();
  let sum = { ...ZERO };
  for (const line of text.split('\n')) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const { message } = entry;
    if (entry.isSidechain || !message || !Array.isArray(message.content)) continue;
    if (entry.type === 'assistant') {
      // One request is logged as several lines that repeat the same id and usage.
      if (message.usage && !seen.has(message.id)) {
        seen.add(message.id);
        const u = message.usage;
        sum = {
          requests: sum.requests + 1, input: sum.input + (u.input_tokens ?? 0),
          cacheWrite: sum.cacheWrite + (u.cache_creation_input_tokens ?? 0), cacheRead: sum.cacheRead + (u.cache_read_input_tokens ?? 0),
          output: sum.output + (u.output_tokens ?? 0), thinking: sum.thinking + (u.output_tokens_details?.thinking_tokens ?? 0),
        };
      }
      for (const c of message.content) if (c.type === 'tool_use' && c.name === 'mcp__chessgambit__make_move') {
        moves.set(c.id, sum);
        sum = { ...ZERO };
      }
    } else for (const c of message.content) {
      // A refused move was not played: its tokens belong to the next attempt.
      if (c.type !== 'tool_result' || !c.is_error || !moves.has(c.tool_use_id)) continue;
      const lost = moves.get(c.tool_use_id);
      moves.delete(c.tool_use_id);
      for (const k in sum) sum[k] += lost[k];
    }
  }
  return [...moves].map(([toolUseId, tokens]) => ({ toolUseId, ...tokens }));
}

if (process.argv[1] === import.meta.filename) {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  const { transcript_path: path } = JSON.parse(raw);
  await sleep(700); // the log is written a moment behind the session
  const file = await open(path);
  const { size } = await file.stat();
  const start = Math.max(0, size - TAIL);
  const { buffer, bytesRead } = await file.read(Buffer.alloc(size - start), 0, size - start, start);
  await file.close();
  let moves = tokensPerMove(buffer.toString('utf8', 0, bytesRead));
  if (start) moves = moves.slice(1); // the first one may be cut off
  if (moves.length) await fetch(`${process.env.CHESS_URL ?? 'http://127.0.0.1:5151'}/api/claude/tokens`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ moves: moves.slice(-20) }),
  }).catch(() => {}); // no server, nothing to record
}
