#!/usr/bin/env node
const [major] = process.versions.node.split('.').map(Number);
if (major < 24) {
  console.error(`Blackwall needs Node 24 or newer. This is ${process.version}.`);
  process.exit(1);
}
process.removeAllListeners('warning');
process.on('warning', (w) => w.name !== 'ExperimentalWarning' && console.error(`${w.name}: ${w.message}`));
// Node reads no TypeScript under node_modules, and that is where "npm install -g" puts this.
const src = new URL('../src/', import.meta.url).href;
if (src.includes('/node_modules/')) {
  const { registerHooks, stripTypeScriptTypes } = await import('node:module');
  const { readFileSync } = await import('node:fs');
  registerHooks({ load: (url, context, next) => (url.startsWith(src) && url.endsWith('.ts') ? { format: 'module', source: stripTypeScriptTypes(readFileSync(new URL(url), 'utf8')), shortCircuit: true } : next(url, context)) });
}
await import('../src/cli.ts');
