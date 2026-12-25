import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, delimiter, dirname, extname, isAbsolute, join } from 'node:path';

const isWindows = process.platform === 'win32';

export interface ShellResult {
  exitCode: number | null; // null when killed, timed out or not started
  output: string; // stdout and stderr in arrival order
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
}

/** Only whole paths: an empty or relative entry means the folder it works in. */
export const pathDirs = (): string[] => (process.env.PATH ?? '').split(delimiter).map((d) => d.replaceAll('"', '')).filter(isAbsolute);

/** A program by its full path. By name alone Windows takes the one in the folder it works in, and that may be somebody's repository. */
export function onPath(name: string): string {
  if (!isWindows) return name;
  const dirs = [...pathDirs(), join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')];
  const files = dirs.map((dir) => join(dir, extname(name) ? name : `${name}.exe`));
  return files.find((f) => existsSync(f)) ?? files.at(-1)!;
}

/** Git Bash when present (models write POSIX commands best), otherwise PowerShell; sh elsewhere. */
export function findShell(): { file: string; args: (command: string) => string[]; kind: 'bash' | 'powershell' } {
  if (!isWindows) return { file: '/bin/sh', args: (c) => ['-c', c], kind: 'bash' };
  const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs')];
  for (const root of roots) {
    const file = root && join(root, 'Git', 'bin', 'bash.exe');
    if (file && existsSync(file)) return { file, args: (c) => ['-c', c], kind: 'bash' };
  }
  return {
    file: onPath('powershell'),
    // RemoteSigned holds for this process only; without it npm, which is a script there, does not start. 127 says as in bash that a program is missing.
    // A RemoteException is only a line on stderr that was redirected: the program itself ended well.
    args: (c) => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-Command', `[Console]::OutputEncoding=[Text.UTF8Encoding]::new(); ${c}
$ok = $?; $e = if ($Error.Count) { $Error[0].Exception }; if (!$ok -and !$LASTEXITCODE) { if ($e -is [Management.Automation.CommandNotFoundException]) { exit 127 }; if ($null -eq $LASTEXITCODE -or $e -isnot [Management.Automation.RemoteException]) { exit 1 } }; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }`],
    kind: 'powershell',
  };
}

/** Every child is started through here: no console window, no shell, UTF-8. */
export function start(file: string, args: string[], options: SpawnOptions = {}): ChildProcess {
  return spawn(file, args, { ...options, shell: false, windowsHide: true, detached: !isWindows });
}

/** Stops a child and everything it started. */
export function killTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.pid === undefined) return;
  if (isWindows) spawnSync(onPath('taskkill'), ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  else
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
}

export async function runShell(
  command: string,
  opts: { cwd: string; timeoutMs?: number; signal?: AbortSignal; env?: Record<string, string>; onData?: (chunk: string) => void },
): Promise<ShellResult> {
  const shell = findShell();
  const began = Date.now();
  return new Promise((resolve) => {
    const child = start(shell.file, shell.args(command), {
      cwd: opts.cwd,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', ...opts.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const limit = 8 * 1024 * 1024; // keep the head and the tail of a runaway command, not all of it
    let head = '';
    let tail = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;
    const take = (chunk: string) => {
      if (head.length < limit) head += chunk;
      else tail = (tail + chunk).slice(-limit / 4);
      opts.onData?.(chunk);
    };
    child.stdout!.setEncoding('utf8').on('data', take);
    child.stderr!.setEncoding('utf8').on('data', take);
    const stop = () => {
      aborted = true;
      killTree(child);
    };
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          killTree(child);
        }, opts.timeoutMs)
      : undefined;
    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', stop);
      const output = tail ? `${head}\n[output cut here]\n${tail}` : head;
      resolve({ exitCode: timedOut || aborted ? null : exitCode, output, timedOut, aborted, durationMs: Date.now() - began });
    };
    child.on('error', (e) => {
      take(String(e.message));
      finish(null);
    });
    child.on('close', (code) => finish(code));
    // A background process can keep the pipes open after the command itself ended.
    child.on('exit', (code) => setTimeout(() => finish(code), 500));
    if (opts.signal?.aborted) stop();
    else opts.signal?.addEventListener('abort', stop, { once: true });
  });
}

/**
 * What a program named in a plugin's file means on this computer, without a shell. Windows cannot start npm's .cmd files
 * directly: npm and npx run as the scripts they are, others through cmd.exe, and only with arguments cmd.exe cannot misread.
 */
export function findProgram(command: string, args: string[] = []): { file: string; args: string[]; options?: SpawnOptions } {
  if (!isWindows) return { file: command, args };
  const dirs = /[\\/]/.test(command) ? [''] : pathDirs();
  const names = extname(command) ? [command] : ['.exe', '.com', '.cmd', '.bat'].map((x) => command + x);
  for (const dir of dirs)
    for (const name of names) {
      const file = dir ? join(dir, name) : name;
      if (!existsSync(file)) continue;
      if (!/\.(cmd|bat)$/i.test(file)) return { file, args };
      const script = join(dirname(file), 'node_modules', 'npm', 'bin', `${basename(file, extname(file)).toLowerCase()}-cli.js`);
      if (existsSync(script)) return { file: process.execPath, args: [script, ...args] };
      const odd = [file, ...args].find((a) => /["%!^&|<>\r\n]/.test(a));
      if (odd !== undefined) throw new Error(`${command} is a batch file, and cmd.exe could misread the argument ${JSON.stringify(odd)}. Name the program it starts instead.`);
      return { file: process.env.ComSpec ?? onPath('cmd'), args: ['/d', '/s', '/c', `"${[file, ...args].map((a) => `"${a}"`).join(' ')}"`], options: { windowsVerbatimArguments: true } };
    }
  return { file: /[\\/]/.test(command) ? command : onPath(command), args };
}

const SAFE_ENV = /^(path|pathext|comspec|systemroot|systemdrive|windir|temp|tmp|tmpdir|home|homedrive|homepath|userprofile|username|user|logname|appdata|localappdata|programdata|programfiles|programfiles\(x86\)|processor_architecture|os|lang|lc_all|term|shell|xdg_\w+)$/i;
/** What a program from a plugin gets to see of the environment. Keys and tokens stay out unless its own settings name them. */
export const safeEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
  ...Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => SAFE_ENV.test(e[0]) && e[1] !== undefined)), ...extra,
});

/** Resolves a CLI to something spawnable without a shell. npm shims (.cmd) are resolved to their script. */
export function findCli(name: 'claude' | 'codex'): { file: string; args: string[] } | undefined {
  for (const dir of pathDirs()) {
    if (isWindows) {
      if (existsSync(join(dir, `${name}.exe`))) return { file: join(dir, `${name}.exe`), args: [] };
      const script = name === 'codex' ? join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js') : join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
      if (existsSync(join(dir, `${name}.cmd`)) && existsSync(script)) return { file: process.execPath, args: [script] };
    } else if (existsSync(join(dir, name))) return { file: join(dir, name), args: [] };
  }
  return undefined;
}
