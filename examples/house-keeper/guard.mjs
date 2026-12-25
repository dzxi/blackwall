// A hook of the Agent Plugins standard: one JSON object comes in, one goes out, or nothing when there is no objection.
import { readFileSync } from 'node:fs';

let text = '';
for await (const chunk of process.stdin) text += chunk;
const { tool_profile: profile } = JSON.parse(text);

for (const { path, from } of profile?.name === 'file.modify' ? profile.input.operations : []) {
  let head = '';
  try {
    head = readFileSync(path ?? from, 'utf8').split('\n', 5).join('\n');
  } catch {
    continue; // a new file, or one that is not text
  }
  if (/@generated|do not edit/i.test(head)) {
    console.log(JSON.stringify({ decision: 'deny', reason: `${path ?? from} is generated. Change what it is made from, then generate it again.` }));
    break;
  }
}
