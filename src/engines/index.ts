import { findCli } from '../proc.ts';
import type { Engine, EngineConfig } from '../types.ts';
import { anthropicProvider, DEFAULT_MODEL } from './anthropic.ts';
import { claudeEngine } from './claude.ts';
import { codexEngine } from './codex.ts';
import { nativeEngine } from './native.ts';
import { openaiProvider } from './openai.ts';
import { scriptedEngine, type ScriptStep } from './scripted.ts';

export { scriptedEngine, type ScriptStep };

const scripts = new Map<string, Engine>();

/** Makes the engine with this id (kind 'scripted') replay these steps. */
export function registerScript(id: string, steps: ScriptStep[], delayMs?: number): void {
  scripts.set(id, scriptedEngine(steps, delayMs));
}

export function getEngine(config: EngineConfig): Engine {
  switch (config.kind) {
    case 'claude':
      return claudeEngine();
    case 'codex':
      return codexEngine();
    case 'anthropic':
      return nativeEngine(anthropicProvider(config));
    case 'openai':
      return nativeEngine(openaiProvider(config));
    case 'scripted': {
      const engine = scripts.get(config.id);
      if (!engine) throw new Error(`No script is registered for the engine "${config.id}".`);
      return engine;
    }
    default:
      throw new Error(`The engine "${(config as EngineConfig).id}" has an unknown kind: ${(config as EngineConfig).kind}.`);
  }
}

/** One engine per model that a local server offers; none when it does not answer within a second. */
export async function localModels(id: string, label: string, baseUrl: string): Promise<EngineConfig[]> {
  try {
    const res = await fetch(`${baseUrl}/models`, { signal: AbortSignal.timeout(1000) });
    const { data } = (await res.json()) as { data?: { id?: unknown }[] | null };
    return (data ?? []).flatMap(({ id: model }) =>
      typeof model === 'string' && !/embed/i.test(model) ? [{ id: `${id}:${model}`, kind: 'openai' as const, label: `${label}: ${model}`, model, baseUrl }] : [],
    );
  } catch {
    return []; // not running, or something else listens on that port
  }
}

/** Why this engine cannot start on this computer, as far as that can be seen without starting it. */
export function blocker(e: EngineConfig): string | undefined {
  if (e.kind === 'claude' || e.kind === 'codex') return findCli(e.kind) ? undefined : `${e.kind === 'claude' ? 'Claude Code' : 'Codex'} is not installed, or not on the PATH.`;
  const names = e.apiKeyEnv ? [e.apiKeyEnv] : e.kind === 'anthropic' ? ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'] : [];
  return names.length && !names.some((n) => process.env[n]) ? `${names[0]} is not set.` : undefined;
}

export async function detectEngines(): Promise<EngineConfig[]> {
  const local = Promise.all([localModels('ollama', 'Ollama', 'http://127.0.0.1:11434/v1'), localModels('lmstudio', 'LM Studio', 'http://127.0.0.1:1234/v1')]);
  const found: EngineConfig[] = [];
  if (findCli('claude')) found.push({ id: 'claude', kind: 'claude', label: 'Claude Code' });
  if (findCli('codex')) found.push({ id: 'codex', kind: 'codex', label: 'Codex' });
  if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) found.push({ id: 'anthropic', kind: 'anthropic', label: 'Claude API', model: DEFAULT_MODEL });
  return [...found, ...(await local).flat()];
}
