import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export interface MemoryEntry {
  readonly id: string;
  readonly scope: string;
  readonly pattern: string;
  readonly guidance: string;
  readonly tags: readonly string[];
  readonly hitCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface MemoryStoreFile {
  readonly schemaVersion: 1;
  readonly entries: readonly MemoryEntry[];
}

const MAX_ENTRIES = 200;

export function defaultMemoryFile(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AAP_MEMORY_FILE?.trim();
  if (override) return resolve(override);
  return join(homedir(), '.local', 'share', 'aap', 'memory', 'entries.json');
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[\s,.;:!?/\\()[\]{}"'`，。；：！？、（）【】_-]+/)
    .map(s => s.trim())
    .filter(s => s.length >= 2);
}

async function readStore(env: NodeJS.ProcessEnv = process.env): Promise<MemoryStoreFile> {
  const file = defaultMemoryFile(env);
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as Partial<MemoryStoreFile>;
    const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
    return { schemaVersion: 1, entries };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { schemaVersion: 1, entries: [] };
    }
    throw error;
  }
}

async function writeStore(entries: readonly MemoryEntry[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const file = defaultMemoryFile(env);
  await mkdir(dirname(file), { recursive: true });
  const payload: MemoryStoreFile = { schemaVersion: 1, entries: entries.slice(0, MAX_ENTRIES) };
  await writeFile(file, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

export async function listMemories(
  options: { readonly scope?: string; readonly tag?: string; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<readonly MemoryEntry[]> {
  const store = await readStore(options.env);
  let entries = [...store.entries];
  if (options.scope) {
    const target = options.scope.trim().toLowerCase();
    entries = entries.filter(e => e.scope.toLowerCase() === target);
  }
  if (options.tag) {
    const targetTag = options.tag.trim().toLowerCase();
    entries = entries.filter(e => e.tags.some(t => t.toLowerCase() === targetTag));
  }
  return entries.sort((a, b) => b.hitCount - a.hitCount || b.updatedAt.localeCompare(a.updatedAt));
}

export async function addMemory(
  input: {
    readonly pattern: string;
    readonly guidance: string;
    readonly scope?: string;
    readonly tags?: readonly string[];
  },
  env: NodeJS.ProcessEnv = process.env,
): Promise<MemoryEntry> {
  const pattern = input.pattern.trim();
  const guidance = input.guidance.trim();
  if (!pattern || !guidance) {
    throw new Error('经验条目必须同时提供非空的 pattern 与 guidance。');
  }
  const scope = input.scope?.trim() || 'global';
  const tags = [...new Set((input.tags ?? []).map(t => t.trim().toLowerCase()).filter(Boolean))];
  const now = new Date().toISOString();
  const store = await readStore(env);
  const existingIdx = store.entries.findIndex(
    e => e.scope.toLowerCase() === scope.toLowerCase() && e.pattern.toLowerCase() === pattern.toLowerCase(),
  );
  const next = [...store.entries];
  let saved: MemoryEntry;
  if (existingIdx >= 0) {
    const prev = next[existingIdx]!;
    saved = {
      ...prev,
      guidance,
      tags: tags.length > 0 ? tags : prev.tags,
      updatedAt: now,
    };
    next[existingIdx] = saved;
  } else {
    saved = {
      id: `mem_${randomUUID().replaceAll('-', '').slice(0, 12)}`,
      scope,
      pattern,
      guidance,
      tags,
      hitCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    next.unshift(saved);
  }
  await writeStore(next, env);
  return saved;
}

export async function removeMemory(id: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const trimmed = id.trim();
  const store = await readStore(env);
  const next = store.entries.filter(e => e.id !== trimmed);
  if (next.length === store.entries.length) return false;
  await writeStore(next, env);
  return true;
}

export async function matchRelevantMemories(
  query: string,
  options: { readonly scope?: string; readonly limit?: number; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<readonly (MemoryEntry & { readonly score: number })[]> {
  const store = await readStore(options.env);
  if (store.entries.length === 0) return [];
  const queryLower = query.trim().toLowerCase();
  const tokens = new Set(tokenize(queryLower));
  const targetScope = options.scope?.trim().toLowerCase();
  const limit = options.limit ?? 3;

  const scored: Array<MemoryEntry & { score: number }> = [];
  for (const entry of store.entries) {
    const entryScope = entry.scope.toLowerCase();
    if (targetScope && entryScope !== 'global' && entryScope !== targetScope) continue;

    let score = 0;
    const hay = `${entry.pattern} ${entry.guidance} ${entry.tags.join(' ')}`.toLowerCase();
    for (const token of tokens) {
      if (hay.includes(token)) score += 10;
    }
    for (const tag of entry.tags) {
      if (queryLower.includes(tag.toLowerCase())) score += 15;
    }
    if (score === 0) continue;
    if (targetScope && entryScope === targetScope) score += 8;
    score += Math.min(10, entry.hitCount);
    scored.push({ ...entry, score });
  }

  scored.sort((a, b) => b.score - a.score || b.hitCount - a.hitCount);
  return scored.slice(0, limit);
}

export async function recordMemoryHits(ids: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (ids.length === 0) return;
  const idSet = new Set(ids);
  const store = await readStore(env);
  const now = new Date().toISOString();
  let changed = false;
  const next = store.entries.map(e => {
    if (!idSet.has(e.id)) return e;
    changed = true;
    return { ...e, hitCount: e.hitCount + 1, updatedAt: now };
  });
  if (changed) await writeStore(next, env);
}
