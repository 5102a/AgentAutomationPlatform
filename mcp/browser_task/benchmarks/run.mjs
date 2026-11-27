#!/usr/bin/env node
/**
 * AAP Browser Use 多维度端到端评测运行器与去重守卫。
 * 用法：
 *   node mcp/browser_task/benchmarks/run.mjs --validate-only
 *   node mcp/browser_task/benchmarks/run.mjs --ids B1,B6,B7,B8 --session existing
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(BENCH_DIR, '..');
const TASKS_FILE = path.join(BENCH_DIR, 'tasks.json');
const ENTRY = path.join(ROOT, 'aap-browser.mjs');

export function validateBenchmarkRegistry(registry) {
  const errors = [];
  const seenIds = new Set();
  const seenSets = new Set();
  const maxJaccard = registry.dedupPolicy?.maxSameModeJaccard ?? 0.79;
  const tasks = Array.isArray(registry.tasks) ? registry.tasks : [];
  if (tasks.length === 0) errors.push('tasks.json must contain at least one task.');

  for (const task of tasks) {
    if (!task.id || seenIds.has(task.id)) errors.push(`Duplicate or missing task id: ${task.id}`);
    seenIds.add(task.id);
    if (!Array.isArray(task.dimensions) || task.dimensions.length === 0) {
      errors.push(`Task ${task.id} must declare non-empty dimensions.`);
      continue;
    }
    const sortedKey = `${task.mode}:${[...new Set(task.dimensions)].sort().join(',')}`;
    if (seenSets.has(sortedKey)) errors.push(`Task ${task.id} has duplicate dimension set: ${sortedKey}`);
    seenSets.add(sortedKey);
  }

  for (let i = 0; i < tasks.length; i++) {
    for (let j = i + 1; j < tasks.length; j++) {
      const a = tasks[i];
      const b = tasks[j];
      if (a.mode !== b.mode) continue;
      const setA = new Set(a.dimensions);
      const setB = new Set(b.dimensions);
      const inter = [...setA].filter(d => setB.has(d)).length;
      const union = new Set([...setA, ...setB]).size;
      const jaccard = union > 0 ? inter / union : 0;
      if (jaccard > maxJaccard) {
        errors.push(`Tasks ${a.id} and ${b.id} overlap too much in dimensions (Jaccard=${jaccard.toFixed(2)} > ${maxJaccard}).`);
      }
    }
  }

  const allDimensions = [...new Set(tasks.flatMap(t => t.dimensions ?? []))].sort();
  return { ok: errors.length === 0, errors, taskCount: tasks.length, dimensionCount: allDimensions.length, allDimensions };
}

function parseCliArgs(argv) {
  const opts = { validateOnly: false, ids: null, session: 'existing', timeoutMs: 180_000 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--validate-only') opts.validateOnly = true;
    else if (arg === '--ids' && argv[i + 1]) opts.ids = argv[++i].split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
    else if (arg === '--session' && argv[i + 1]) opts.session = argv[++i];
    else if (arg === '--timeout-ms' && argv[i + 1]) opts.timeoutMs = Number(argv[++i]) || 180_000;
  }
  return opts;
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const opts = parseCliArgs(process.argv.slice(2));
  const registry = JSON.parse(await readFile(TASKS_FILE, 'utf8'));
  const check = validateBenchmarkRegistry(registry);
  if (!check.ok) {
    console.error(JSON.stringify(check, null, 2));
    process.exit(1);
  }
  if (opts.validateOnly) {
    console.log(JSON.stringify(check, null, 2));
    process.exit(0);
  }

  const selected = opts.ids
    ? registry.tasks.filter(t => opts.ids.includes(t.id.toUpperCase()))
    : registry.tasks;

  const client = new Client({ name: 'aap-browser-benchmarks', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [ENTRY], env: { ...process.env } }));
  const results = [];
  try {
    for (const task of selected) {
      const t0 = Date.now();
      const useIsolated = Boolean(task.parallel) || opts.session === 'isolated';
      const args = {
        session: useIsolated ? 'isolated' : 'existing',
        ...(!useIsolated ? { visible: true } : {}),
        startUrl: task.startUrl,
        goal: task.goal,
        ...(task.mode === 'readonly' && !task.parallel ? { mode: 'readonly' } : {}),
        ...(task.parallel ? { parallel: task.parallel } : {}),
      };
      const res = await client.callTool({ name: 'browser_task', arguments: args }, undefined, { timeout: opts.timeoutMs });
      const sc = res.structuredContent ?? {};
      const item = {
        id: task.id,
        title: task.title,
        difficulty: task.difficulty,
        mode: task.mode,
        dimensions: task.dimensions,
        ok: !res.isError,
        elapsedMs: Date.now() - t0,
        modelRequests: sc.modelRequests ?? null,
        answerPreview: typeof sc.answer === 'string' ? sc.answer.slice(0, 220) : sc.answer ? JSON.stringify(sc.answer).slice(0, 220) : null,
        error: res.isError ? (sc.error ?? res.content?.[0]?.text?.slice(0, 260)) : null,
      };
      results.push(item);
      console.log(JSON.stringify(item));
    }
  } finally {
    await client.close();
  }

  const passed = results.filter(r => r.ok).length;
  console.log(JSON.stringify({ summary: { passed, total: results.length, passRate: `${passed}/${results.length}` } }, null, 2));
  process.exit(passed === results.length ? 0 : 1);
}
