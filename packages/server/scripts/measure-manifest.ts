/**
 * Print what each profile costs a client in `tools/list` (chars and ~tokens),
 * per tool for the default one. Usage: npx tsx scripts/measure-manifest.ts [profile]
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/mcp-server.js';
import { DEFAULT_TOOL_PROFILE } from '../src/lib/tool-profile.js';

const profile = process.argv[2] ?? DEFAULT_TOOL_PROFILE;
const server = createServer({ profile, searchFetch: false });
const client = new Client({ name: 'measure-manifest', version: '0.0.0' });
const [a, b] = InMemoryTransport.createLinkedPair();
await server.connect(b);
await client.connect(a);

const { tools } = await client.listTools();
const rows = tools.map((t) => ({ name: t.name, chars: JSON.stringify(t).length })).sort((x, y) => y.chars - x.chars);
for (const r of rows) console.log(String(r.chars).padStart(6), r.name);
const total = JSON.stringify({ tools }).length;
console.log(`${profile}: ${tools.length} tools, ${total} chars, ~${Math.round(total / 4)} tokens`);
process.exit(0);
