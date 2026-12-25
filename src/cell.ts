import { isBinary, merge3 } from './diff.ts';
import { lookup, type Planned } from './snapshot.ts';
import type { Change, ReturnItem, Snapshots } from './types.ts';

/** How to bring what the cell changed since `baseline` into the project as it is in `projectTree`. */
export async function planReturn(snap: Snapshots, baseline: string, cellTree: string, projectTree: string): Promise<ReturnItem[]> {
  const project = snap.load(projectTree);
  const inProject = lookup(project);
  const items: Planned<ReturnItem>[] = [];
  for (const c of snap.diff(baseline, cellTree)) {
    if (c.kind === 'delete' && !c.before) continue; // never copied into the cell (too large, a link), so not deleted by it
    const action = c.kind === 'delete' ? 'delete' : 'write';
    const disk = project.files[c.path]?.hash ?? null;
    const add = (how: ReturnItem['how'], hash = c.after) => items.push({ path: c.path, action, hash, how, disk });
    if (action === 'write' && !c.after) add('conflict'); // the cell's file has no stored copy to bring
    else if (inProject(c.path) === c.after) continue; // the project already has it
    else if (inProject(c.path) === c.before) add('clean');
    else if (!c.after || !c.before || !disk) add('conflict'); // one side deleted it, or both added it
    else {
      const [base, ours, theirs] = [c.before, disk, c.after].map((hash) => snap.read(hash));
      if ([base, ours, theirs].some(isBinary)) add('conflict');
      else {
        const merged = merge3(base.toString(), ours.toString(), theirs.toString());
        if (merged.conflicts) add('conflict');
        else if (merged.text !== ours.toString()) add('merged', snap.put(Buffer.from(merged.text)));
      }
    }
  }
  return items;
}

/** Writes a plan into the project. Nothing is written if an item conflicts or the project moved on since the plan. */
export async function applyReturn(snap: Snapshots, projectRoot: string, items: ReturnItem[]): Promise<string[]> {
  const refuse = (paths: string[], why: string) => {
    if (paths.length) throw new Error(`Nothing was brought back. ${why}: ${paths.join(', ')}`);
  };
  refuse(items.filter((i) => i.how === 'conflict').map((i) => i.path), 'These files were changed on both sides');
  // Bringing a file in is an undo towards the cell's version, so the same guards and the same writer apply.
  const changes = items.map((i: Planned<ReturnItem>): Change => {
    const kind = i.action === 'delete' ? 'add' : i.disk ? 'modify' : 'delete';
    return { path: i.path, kind, before: i.hash, after: i.disk ?? undefined };
  });
  const plan = await snap.planRestore(projectRoot, changes);
  refuse(plan.filter((p) => p.conflict).map((p) => p.path), 'These files changed in the project since the plan was made');
  const { restored, skipped } = await snap.restore(projectRoot, plan);
  if (skipped.length)
    throw new Error(
      `${restored.length} files were brought back and ${skipped.length} were not. ${skipped.map((s) => `${s.path}: ${s.reason}`).join(' ')}`,
    );
  return restored;
}
