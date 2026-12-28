// Runs when a Claude session stops, fails (rate limit, no credit) or closes. The server pauses the
// clock if that session was the one playing, so nobody loses on time while Claude is away.
let raw = '';
for await (const chunk of process.stdin) raw += chunk;
const { session_id: session, hook_event_name: event, error, reason } = JSON.parse(raw);
await fetch(`${process.env.CHESS_URL ?? 'http://127.0.0.1:5151'}/api/claude/stopped`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session, why: error ?? reason ?? event }),
}).catch(() => {}); // no server, nothing to pause
