// A small MCP server over stdio, without a library. It speaks the protocol of 2026-07-28 and the handshake of older clients.
// Its notes lie in PLUGIN_DATA, the folder that stays when the plugin is updated.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const file = join(process.env.PLUGIN_DATA ?? '.', 'notes.jsonl');
const info = { name: 'notebook', version: '1.0.0' };
const text = (description) => ({ type: 'string', description });
const tools = [
  { name: 'add_note', description: 'Keep one short note for later runs: a decision, a trap, or where something lives.', inputSchema: { type: 'object', properties: { text: text('The note.') }, required: ['text'] } },
  { name: 'find_notes', description: 'Read the notes of earlier runs, newest first. Give a word to narrow them.', inputSchema: { type: 'object', properties: { word: text('Only notes that hold this word.') } } },
];

function call(name, input) {
  if (name === 'add_note') {
    if (typeof input.text !== 'string' || !input.text.trim()) return { bad: 'A note needs a text.' };
    appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), text: input.text.trim().slice(0, 2000) })}\n`);
    return { ok: 'Noted.' };
  }
  if (name === 'find_notes') {
    const notes = existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
    const hits = notes.filter((n) => n.text.toLowerCase().includes(String(input.word ?? '').toLowerCase())).reverse().slice(0, 50);
    return { ok: hits.map((n) => `${n.at.slice(0, 10)}  ${n.text}`).join('\n') || 'There are no such notes.' };
  }
  return { bad: `There is no tool called ${name}.` };
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params = {} } = JSON.parse(line);
  if (id === undefined) return;
  const reply = (result) => console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { resultType: 'complete', ...result } }));
  if (method === 'server/discover') reply({ supportedVersions: ['2026-07-28'], capabilities: { tools: {} }, _meta: { 'io.modelcontextprotocol/serverInfo': info } });
  else if (method === 'initialize') reply({ protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: info });
  else if (method === 'tools/list') reply({ tools });
  else if (method === 'tools/call') {
    const r = call(params.name, params.arguments ?? {});
    reply({ content: [{ type: 'text', text: r.ok ?? r.bad }], isError: !r.ok });
  } else if (method === 'ping') reply({});
  else console.log(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Not offered.' } }));
});
