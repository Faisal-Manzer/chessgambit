// Call one MCP tool from the shell: node scripts/mcp-call.js make_move '{"game":1,"move":"e4"}'
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';

const [name, args = '{}'] = process.argv.slice(2);
const client = new Client({ name: 'shell', version: '1.0.0' });
await client.connect(new StdioClientTransport({
  command: process.execPath, args: [fileURLToPath(new URL('../mcp.js', import.meta.url))], env: { ...process.env },
}));
const result = name
  ? await client.callTool({ name, arguments: JSON.parse(args) }, undefined, { timeout: 610_000 })
  : { content: [{ text: (await client.listTools()).tools.map((t) => `${t.name}: ${t.description}`).join('\n') }] };
console.log(result.content[0].text);
await client.close();
process.exit(result.isError ? 1 : 0);
