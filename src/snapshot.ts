import { hash as digest, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { chmod, lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setImmediate as breathe, setTimeout as sleep } from 'node:timers/promises';
import { deflateSync, inflateSync } from 'node:zlib';
import type { Change, FileEntry, Manifest, RestoreItem, Snapshots } from './types.ts';

const isWindows = process.platform === 'win32';
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_FILES = 20_000;
const REST = '*'; // stands for every file past MAX_FILES
const SKIP = new Set(
  '.git .hg .svn node_modules .venv venv __pycache__ .next .turbo .cache target dist build out coverage .gradle'.split(' '),
);
const UNITY = new Set(['Library', 'Temp']); // made by Unity beside its ProjectSettings; elsewhere these are ordinary folders
const DEPENDENCIES = ['node_modules', '.venv', 'venv'];

/** What was on disk when the item was planned (null = no file), so an edit made after the preview is noticed. */
export type Planned<T> = T & { disk?: string | null };

interface CacheEntry extends FileEntry {
  ctimeMs: number;
  readAt: number;
}

const codeOf = (e: unknown): string => (e as NodeJS.ErrnoException).code ?? '';
const isGone = (e: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes(codeOf(e));
/** Paths that Windows and macOS treat as one file get one key. */
export const foldCase = (path: string): string => (process.platform === 'linux' ? path : path.toLowerCase());

// Virus scanners and editors hold files for a moment on Windows.
const WAITS = [20, 40, 80, 160];
const isBusy = (e: unknown): boolean => ['EPERM', 'EACCES', 'EBUSY'].includes(codeOf(e));

async function patient<T>(work: () => Promise<T>): Promise<T> {
  for (const ms of WAITS) {
    try {
      return await work();
    } catch (e) {
      if (!isBusy(e)) throw e;
      await sleep(ms);
    }
  }
  return work();
}

function renamePatiently(from: string, to: string): void {
  for (const ms of WAITS) {
    try {
      return renameSync(from, to);
    } catch (e) {
      if (!isBusy(e)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    }
  }
  renameSync(from, to);
}

/** For Blackwall's own files: whole or not there at all. */
export function writeWhole(file: string, data: string | Buffer): void {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(temp, data);
    renamePatiently(temp, file);
  } catch (e) {
    rmSync(temp, { force: true });
    throw e;
  }
}

/** For the person's files: written beside the target, flushed, then renamed over it. */
async function replaceFile(file: string, data: Buffer): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const old = await lstat(file).catch(() => undefined);
  const mode = old?.isFile() ? old.mode : undefined;
  const locked = isWindows && mode !== undefined && !(mode & 0o200); // Windows refuses a rename over a read-only file
  const temp = join(dirname(file), `.blackwall-${randomBytes(6).toString('hex')}.tmp`);
  try {
    await writeFile(temp, data, { flag: 'wx', flush: true, mode });
    if (locked) await chmod(file, 0o666);
    await patient(() => rename(temp, file));
  } catch (e) {
    if (locked) await chmod(file, mode).catch(() => undefined);
    await rm(temp, { force: true });
    throw e;
  }
}

export function realFolder(path: string): string {
  try {
    const real = realpathSync.native(path);
    if (statSync(real).isDirectory()) return real;
  } catch {
    // the message below says it
  }
  throw new Error(`The folder ${path} does not exist or cannot be opened.`);
}

/** The absolute path of a project file. Throws for anything that is not a plain path below the root. */
function inside(root: string, path: string): string {
  const parts = path.split(isWindows ? /[\\/]/ : '/');
  // Only dots and spaces: Windows drops trailing ones, so ".. " could still mean the folder above.
  if (parts.some((p) => /^[. ]*$/.test(p) || p.includes('\0') || (isWindows && p.includes(':'))))
    throw new Error(`Refused: "${path}" is not a path inside the project.`);
  return join(root, ...parts);
}

/** True when a folder on the way is a link, which would carry a write out of the project. */
async function crossesLink(root: string, path: string): Promise<boolean> {
  for (let at = dirname(inside(root, path)); at.length > root.length; at = dirname(at)) {
    if ((await lstat(at).catch(() => undefined))?.isSymbolicLink()) return true;
  }
  return false;
}

/** Hash of the file on disk, null when there is none, or a word when it cannot equal anything stored. */
async function onDisk(root: string, path: string): Promise<string | null> {
  const file = inside(root, path);
  if (await crossesLink(root, path)) return 'link';
  try {
    const s = await lstat(file);
    if (s.isDirectory()) return null;
    if (!s.isFile()) return 'link';
    if (s.size > MAX_BYTES) return 'large';
    return digest('sha256', await patient(() => readFile(file)));
  } catch (e) {
    return isGone(e) ? null : 'unreadable';
  }
}

function succeeds(work: () => unknown): boolean {
  try {
    work();
    return true;
  } catch {
    return false;
  }
}

async function pool<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await work(items[i]);
      }
    }),
  );
  return out;
}

/** The order of walk(): level by level, and by name inside a level. */
function byLevel(a: string, b: string): number {
  const [x, y] = [a.split('/'), b.split('/')];
  if (x.length !== y.length) return x.length - y.length;
  const i = x.findIndex((part, at) => part !== y[at]);
  return i < 0 ? 0 : x[i] < y[i] ? -1 : 1;
}

/** Tells for a path whether the snapshot stopped before it came there, so that it says nothing about it. */
function beyond(m: Manifest): (path: string) => boolean {
  if (!m.uncovered.some((u) => u.path === REST)) return () => false;
  const last = [...Object.keys(m.files), ...m.uncovered.map((u) => u.path)].reduce((a, b) => (b === REST || byLevel(a, b) > 0 ? a : b), '');
  return (path) => byLevel(path, last) > 0;
}

/** What a snapshot knows of a path: its hash, or the reason it has no copy, or undefined when nothing was there. */
export function lookup(m: Manifest): (path: string) => string | undefined {
  const reasons = new Map(m.uncovered.map((u) => [u.path, u.reason]));
  const past = beyond(m);
  return (path) => {
    const hash = m.files[path]?.hash;
    if (hash) return hash;
    for (let at = path; ; at = at.slice(0, at.lastIndexOf('/'))) {
      if (reasons.has(at)) return reasons.get(at);
      if (!at.includes('/')) return past(path) ? reasons.get(REST) : undefined;
    }
  };
}

/** Deletes a folder by hand: following a junction here would empty the project's real node_modules. */
async function erase(folder: string): Promise<void> {
  const entries = await readdir(folder, { withFileTypes: true });
  for (const e of entries.sort((a, b) => Number(a.isDirectory()) - Number(b.isDirectory()))) {
    const path = join(folder, e.name);
    if (e.isDirectory()) await erase(path); // false for links and junctions
    else await patient(() => unlink(path));
  }
  await patient(() => rmdir(folder));
}

export function openSnapshots(dir: string): Snapshots {
  mkdirSync(dir, { recursive: true });
  const home = foldCase(realFolder(dir));
  const caches = new Map<string, Map<string, CacheEntry>>(); // per root
  const saved = new Set<string>(); // blobs known to be in the store
  const loose = new Set<string>(); // from put(): in no snapshot, so prune must be told

  const known = (kind: string, id: string): string => {
    if (!/^[0-9a-f]{64}$/.test(id)) throw new Error(`"${id}" is not a ${kind} id.`);
    return id;
  };
  const blobFile = (hash: string) => join(dir, 'blobs', hash.slice(0, 2), known('content', hash));
  const treeFile = (id: string) => join(dir, 'trees', known('snapshot', id));
  const copyMark = (dest: string) => join(dir, 'copies', digest('sha256', foldCase(resolve(dest))));

  // A prune between "this blob is already stored" and "the snapshot is written" would lose content.
  let turn: Promise<unknown> = Promise.resolve();
  const alone = <T>(work: () => Promise<T>): Promise<T> => {
    const mine = turn.then(work);
    turn = mine.catch(() => undefined);
    return mine;
  };

  const save = (content: Buffer): string => {
    const hash = digest('sha256', content);
    if (saved.has(hash)) return hash;
    const file = blobFile(hash);
    // A power cut can leave a damaged copy behind. The good bytes are at hand here, so repair it.
    if (!existsSync(file) || !succeeds(() => read(hash))) writeWhole(file, deflateSync(content, { level: 1 }));
    saved.add(hash);
    return hash;
  };

  const read = (hash: string): Buffer => {
    const file = blobFile(hash);
    let content: Buffer;
    try {
      content = inflateSync(readFileSync(file));
    } catch (e) {
      throw new Error(`The saved copy ${hash.slice(0, 12)} is ${isGone(e) ? 'missing' : 'damaged'}.`);
    }
    if (digest('sha256', content) !== hash) throw new Error(`The saved copy ${hash.slice(0, 12)} is damaged.`);
    return content;
  };

  const load = (id: string): Manifest => {
    const file = treeFile(id);
    try {
      return JSON.parse(inflateSync(readFileSync(file)).toString());
    } catch (e) {
      throw new Error(`The snapshot ${id.slice(0, 12)} is ${isGone(e) ? 'missing' : 'damaged'}.`);
    }
  };

  /** Level by level, so that when a huge tree hits the limit the files near the root are the covered ones. */
  const walk = async (root: string) => {
    const files: string[] = [];
    const uncovered: Manifest['uncovered'] = [];
    for (let level = ['']; level.length; ) {
      const next: string[] = [];
      const listed = await pool(level, async (folder) => {
        try {
          return await patient(() => readdir(join(root, folder), { withFileTypes: true }));
        } catch (e) {
          if (!folder) throw new Error(`The project folder ${root} cannot be read (${codeOf(e)}).`);
          if (!isGone(e)) uncovered.push({ path: folder, reason: `could not be read (${codeOf(e)})` });
          return [];
        }
      });
      for (const [i, entries] of listed.entries()) {
        for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
          const path = level[i] ? `${level[i]}/${e.name}` : e.name;
          const abs = join(root, path);
          if (e.name === '.git') continue; // also as a file: in a copy it would point back at the real repository
          // Cloud folders are listed as links too; lstat knows better.
          const kind = e.isSymbolicLink() ? await lstat(abs).catch(() => e) : e;
          if (kind.isFile()) {
            if (files.length === MAX_FILES) {
              uncovered.push({ path: REST, reason: `the project has more than ${MAX_FILES} files` });
              return { files, uncovered };
            }
            files.push(path);
          } else if (SKIP.has(e.name) || foldCase(abs) === home || (UNITY.has(e.name) && entries.some((x) => x.name === 'ProjectSettings'))) continue;
          else if (kind.isDirectory()) next.push(path);
          else if (kind.isSymbolicLink()) uncovered.push({ path, reason: 'is a link' });
        }
      }
      level = next;
    }
    return { files, uncovered };
  };

  const take = async (root: string): Promise<{ id: string; manifest: Manifest }> => {
    root = realFolder(root);
    const old = caches.get(foldCase(root));
    const cache = new Map<string, CacheEntry>();
    const { files, uncovered } = await walk(root);
    await pool(files, async (path) => {
      const abs = join(root, path);
      let content: Buffer;
      let entry: CacheEntry;
      try {
        const { size, mtimeMs, ctimeMs } = await lstat(abs);
        const last = old?.get(path);
        const quiet = last && last.readAt - Math.max(mtimeMs, ctimeMs) > 2000; // file times are too coarse to trust sooner
        if (quiet && last.size === size && last.mtimeMs === mtimeMs && last.ctimeMs === ctimeMs) {
          cache.set(path, last);
          return;
        }
        if (size > MAX_BYTES) {
          uncovered.push({ path, reason: `is larger than 5 MB (${size} bytes)` });
          return;
        }
        const readAt = Date.now();
        content = await patient(() => readFile(abs));
        entry = { hash: '', size: content.length, mtimeMs, ctimeMs, readAt };
      } catch (e) {
        if (!isGone(e)) uncovered.push({ path, reason: `could not be read (${codeOf(e)})` });
        return;
      }
      entry.hash = save(content); // outside the try: a full disk must stop the snapshot, not hide the file
      cache.set(path, entry);
    });
    caches.set(foldCase(root), cache);

    const paths = [...cache.keys()].sort();
    uncovered.sort((a, b) => (a.path < b.path ? -1 : 1));
    const manifest: Manifest = {
      // fromEntries, because assigning to a file called __proto__ would lose it
      files: Object.fromEntries(
        paths.map((path) => {
          const { hash, size, mtimeMs } = cache.get(path)!;
          return [path, { hash, size, mtimeMs }];
        }),
      ),
      uncovered,
    };
    const id = digest('sha256', JSON.stringify([paths.map((p) => [p, cache.get(p)!.hash]), uncovered.map((u) => [u.path, u.reason])]));
    if (!succeeds(() => load(id))) writeWhole(treeFile(id), deflateSync(JSON.stringify(manifest), { level: 1 }));
    return { id, manifest };
  };

  const undoOne = async (root: string, item: Planned<RestoreItem>, forced: boolean): Promise<string | undefined> => {
    const file = inside(root, item.path);
    if (item.action === 'write' && !item.hash) return 'There is no saved copy of the earlier file.';
    if (await crossesLink(root, item.path)) return 'Its folder is now a link to another place.';
    if (!forced && (item.conflict || (item.disk !== undefined && (await onDisk(root, item.path)) !== item.disk)))
      return 'It was changed after the run, so it was left alone.';
    try {
      if (item.action === 'write') await replaceFile(file, read(item.hash!));
      else {
        await patient(() => unlink(file)).catch((e) => {
          if (!isGone(e)) throw e;
        });
        try {
          for (let at = dirname(file); at.length > root.length; at = dirname(at)) await rmdir(at);
        } catch {
          // the folder still holds something, so it stays
        }
      }
    } catch (e) {
      return `It could not be ${item.action === 'write' ? 'written' : 'deleted'}: ${(e as Error).message}`;
    }
    return undefined;
  };

  const stored = async (folder: 'blobs' | 'trees'): Promise<{ file: string; name: string; size: number }[]> => {
    const entries = await readdir(join(dir, folder), { withFileTypes: true, recursive: true }).catch((e) => {
      if (isGone(e)) return [];
      throw e;
    });
    return pool(
      entries.filter((e) => e.isFile()),
      async (e) => {
        const file = join(e.parentPath, e.name);
        return { file, name: e.name, size: (await stat(file).catch(() => undefined))?.size ?? 0 };
      },
    );
  };

  return {
    take: (root) => alone(() => take(root)),
    load,
    read,

    diff(from, to) {
      if (from === to) return [];
      const [a, b] = [load(from), load(to)];
      const [was, is] = [lookup(a), lookup(b)];
      const [unseen, unseenNow] = [beyond(a), beyond(b)];
      const paths = new Set([a, b].flatMap((m) => [...Object.keys(m.files), ...m.uncovered.map((u) => u.path)]));
      paths.delete(REST);
      const changes: Change[] = [];
      for (const path of [...paths].sort()) {
        if (unseen(path) || unseenNow(path)) continue; // it only moved over the edge
        const [x, y] = [was(path), is(path)];
        // A side without a stored copy keeps its hash empty, so nothing downstream mistakes it for "no file".
        if (x !== y)
          changes.push({ path, kind: !x ? 'add' : !y ? 'delete' : 'modify', before: a.files[path]?.hash, after: b.files[path]?.hash });
      }
      return changes;
    },

    put(content) {
      const hash = save(content);
      loose.add(hash);
      return hash;
    },

    async planRestore(root, changes) {
      root = realFolder(root);
      // Foo.ts renamed to foo.ts is a delete and an add of one and the same file on Windows.
      const added = new Map(changes.filter((c) => c.kind === 'add').map((c) => [foldCase(c.path), c]));
      const deleted = new Set(changes.filter((c) => c.kind === 'delete' && c.before).map((c) => foldCase(c.path)));
      const items = await pool(changes, async (c): Promise<Planned<RestoreItem> | undefined> => {
        const disk = await onDisk(root, c.path);
        if (c.kind === 'add') {
          if (disk === null || deleted.has(foldCase(c.path))) return undefined;
          return { path: c.path, action: 'delete', conflict: disk !== c.after, disk };
        }
        if (!c.before) return { path: c.path, action: 'write', conflict: true, disk };
        const renamed = c.kind === 'delete' ? added.get(foldCase(c.path)) : undefined;
        if (disk === c.before && !renamed) return undefined; // already as it was
        return { path: c.path, action: 'write', hash: c.before, conflict: disk !== (c.after ?? renamed?.after ?? null), disk };
      });
      return items.filter((i) => i !== undefined);
    },

    async restore(root, items, force = []) {
      root = realFolder(root);
      for (const item of items) inside(root, item.path); // refuse a bad list before touching anything
      const restored: string[] = [];
      const skipped: { path: string; reason: string }[] = [];
      // Deletes first: a file can only come back where the agent's folder of the same name is gone.
      for (const action of ['delete', 'write']) {
        for (const item of items.filter((i) => i.action === action)) {
          const reason = await undoOne(root, item, force.includes(item.path));
          if (reason) skipped.push({ path: item.path, reason });
          else restored.push(item.path);
        }
      }
      return { restored, skipped };
    },

    async materialize(id, dest, linkFrom) {
      const { files } = load(id);
      dest = resolve(dest);
      await mkdir(dest, { recursive: true });
      if ((await readdir(dest)).length) throw new Error(`The folder ${dest} is not empty, so no copy was made there.`);
      writeWhole(copyMark(dest), dest);
      const folders = new Set(['']);
      for (const path of Object.keys(files)) {
        for (let at = path.lastIndexOf('/'); at > 0 && !folders.has(path.slice(0, at)); at = path.lastIndexOf('/', at - 1)) folders.add(path.slice(0, at));
      }
      for (const folder of folders) if (folder) await mkdir(inside(dest, folder), { recursive: true });
      await pool(Object.entries(files), ([path, entry]) => writeFile(inside(dest, path), read(entry.hash), { flag: 'wx' }));
      if (!linkFrom) return;
      await pool([...folders], async (folder) => {
        for (const name of DEPENDENCIES) {
          const real = await realpath(join(linkFrom, folder, name)).catch(() => undefined);
          if (real && (await stat(real)).isDirectory()) await symlink(real, join(dest, folder, name), 'junction');
        }
      });
    },

    async discard(dest) {
      const mark = copyMark(dest);
      const s = await lstat(dest).catch((e) => {
        if (isGone(e)) return undefined;
        throw e;
      });
      if (s) {
        if (!s.isDirectory() || !statSync(mark, { throwIfNoEntry: false }))
          throw new Error(`Refused to delete ${dest}: it is not a copy that Blackwall made.`);
        await erase(resolve(dest));
      }
      await rm(mark, { force: true });
      caches.delete(foldCase(resolve(dest)));
    },

    prune: (keep) =>
      alone(async () => {
        const used = new Set(loose);
        const trees = await stored('trees');
        // Read every kept snapshot before deleting anything: a damaged one must stop the prune.
        for (const t of trees) if (keep.has(t.name)) for (const entry of Object.values(load(t.name).files)) used.add(entry.hash);
        saved.clear();
        caches.clear();
        let freedBytes = 0;
        for (const f of [...trees.filter((t) => !keep.has(t.name)), ...(await stored('blobs')).filter((b) => !used.has(b.name))]) {
          await patient(async () => {
            if (loose.has(f.name)) return; // put() stored it again since; checked and deleted in one go
            rmSync(f.file, { force: true });
            freedBytes += f.size;
          });
          await breathe(); // the server answers in between
        }
        return { freedBytes };
      }),

    async diskUsage() {
      return [...(await stored('blobs')), ...(await stored('trees'))].reduce((sum, f) => sum + f.size, 0);
    },
  };
}
