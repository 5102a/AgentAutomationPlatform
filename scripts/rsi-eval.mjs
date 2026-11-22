import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { appendFile, copyFile, lstat, mkdir, mkdtemp, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

// Independent, supervisor-owned evaluation. argv is fixed by the Runner; the
// Runner has already verified the exact expected bytes and change scope in a
// clean independent checkout whose parent is the known stage baseline. This
// script only reports real check results. Binding fields (recipe, work order,
// baseline, candidate SHA, stage, attempt) are added by the trusted evaluator
// wrapper from its persisted input, never from candidate output. A candidate
// readable nonce is therefore not treated as a security boundary.
const [candidate, stage, id, cursorText, versionText, previewText] = process.argv.slice(2);
const cursor = Number(cursorText);
assert.ok(Number.isInteger(cursor) && cursor >= 0, 'trace cursor must be a non-negative integer');
assert.ok(id, 'trace task id is required');
const marker = 'RSI_RESULT ';
const emit = checks => console.log(marker + JSON.stringify({ checks }));

// ---------------------------------------------------------------------------
// Trusted harness evaluators. They run inside this supervisor-owned script and
// never execute or trust a candidate-provided checker. Missing files mean a
// false check, never a crash: the same script must evaluate a baseline that
// lacks the harness artifacts and a candidate that has them.
// ---------------------------------------------------------------------------
const exists = async path => lstat(path).then(() => true).catch(() => false);
const textOf = async path => readFile(path, 'utf8').catch(() => null);

// Markdown files that must be readable, and the ones whose links get validated.
async function markdownIn(directory) {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const found = await Promise.all(entries.map(async entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return markdownIn(path);
    return entry.isFile() && entry.name.endsWith('.md') ? [path] : [];
  }));
  return found.flat();
}

function proseLines(source) {
  let fenced = false;
  return source.split(/\r?\n/).flatMap((line, index) => {
    if (/^\s*(?:```|~~~)/.test(line)) {
      fenced = !fenced;
      return [];
    }
    return fenced ? [] : [{ line, number: index + 1 }];
  });
}

function headingSlugs(source) {
  const seen = new Map();
  return new Set(proseLines(source).flatMap(({ line }) => {
    const heading = /^#{1,6}\s+(.+?)\s*$/.exec(line)?.[1];
    if (!heading) return [];
    const slug = heading.toLowerCase().replace(/[^\p{L}\p{M}\p{N} _-]/gu, '').replace(/\s/g, '-');
    const previous = seen.get(slug) ?? 0;
    seen.set(slug, previous + 1);
    return [previous === 0 ? slug : `${slug}-${previous}`];
  }));
}

const linkPattern = /\[[^\]\n]+\]\((<[^>\n]+>|[^)\s]+)(?:\s+"[^"\n]*")?\)/g;
function linkTargets(source) {
  return proseLines(source).flatMap(({ line, number }) => [...line.matchAll(linkPattern)]
    .map(match => ({ target: match[1].replace(/^<|>$/g, ''), number })));
}

// Resolve a link inside the candidate. Absolute paths, drive letters and anything
// escaping the candidate root are invalid. A local Markdown target must exist and
// its #fragment, when present, must match a real heading slug.
async function checkLinks(candidate, files) {
  const root = resolve(candidate);
  const known = new Map(await Promise.all(files.map(async file =>
    [resolve(file), await readFile(file, 'utf8').catch(() => '')])));
  for (const [file, body] of known) {
    for (const { target, number } of linkTargets(body)) {
      if (/^(?:https?:\/\/|mailto:)/i.test(target)) continue;
      try {
        const [pathname, fragment] = target.split('#', 2).map(decodeURIComponent);
        if (isAbsolute(pathname) || /^[a-z]:|^\\/i.test(pathname)) throw new Error('需要仓库相对链接');
        const destination = pathname ? resolve(dirname(file), pathname) : file;
        const fromRoot = relative(root, destination);
        if (fromRoot === '..' || fromRoot.startsWith('..' + sep) || isAbsolute(fromRoot)) {
          throw new Error('链接超出仓库');
        }
        await lstat(destination).catch(() => { throw new Error('目标不存在'); });
        if (fragment && destination.endsWith('.md')) {
          const markdown = known.get(destination) ?? await readFile(destination, 'utf8');
          if (!headingSlugs(markdown).has(fragment)) throw new Error('标题锚点不存在');
        }
      } catch (error) {
        throw new Error(`${relative(root, file)}:${number} ${target}（${error.message}）`);
      }
    }
  }
}

async function documentLinksValid(candidate, { skills = false } = {}) {
  try {
    const root = resolve(candidate);
    const base = [join(root, 'README.md'), join(root, 'AGENTS.md'), ...await markdownIn(join(root, 'docs'))];
    const extra = skills ? await markdownIn(join(root, '.agents', 'skills')) : [];
    const files = [...new Set([...base, ...extra])];
    const present = [];
    for (const file of files) if (await exists(file)) present.push(file);
    await checkLinks(root, present);
    return true;
  } catch {
    return false;
  }
}

// Parse the top --- ... --- block as minimal YAML: name and description only.
function frontmatter(source) {
  const lines = source.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return null;
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---');
  if (end < 1) return null;
  const fields = {};
  for (const line of lines.slice(1, end)) {
    const match = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (match) fields[match[1]] = match[2].trim().replace(/^['"]|['"]$/g, '');
  }
  return fields;
}

// A Skill is valid when the header names its own directory, describes it in at
// least 10 characters, and its body links at least one real relative file.
async function skillValid(file, dirName) {
  try {
    const source = await textOf(file);
    if (source === null) return false;
    const fields = frontmatter(source);
    if (!fields || fields.name !== dirName) return false;
    if (typeof fields.description !== 'string' || fields.description.trim().length < 10) return false;
    const root = resolve(file, '..', '..', '..', '..');
    for (const { target } of linkTargets(source)) {
      if (/^(?:https?:\/\/|mailto:|#)/i.test(target)) continue;
      const [pathname] = target.split('#', 1).map(decodeURIComponent);
      if (!pathname || isAbsolute(pathname) || /^[a-z]:|^\\/i.test(pathname)) continue;
      const destination = resolve(dirname(file), pathname);
      const fromRoot = relative(root, destination);
      if (fromRoot === '..' || fromRoot.startsWith('..' + sep)) continue;
      if (await exists(destination)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function skillDirectories(candidate) {
  const base = join(candidate, '.agents', 'skills');
  const entries = await readdir(base, { withFileTypes: true }).catch(() => []);
  return entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
}

async function allSkillsValid(candidate) {
  try {
    const dirs = await skillDirectories(candidate);
    if (!dirs.length) return false;
    for (const dir of dirs) {
      if (!await skillValid(join(candidate, '.agents', 'skills', dir, 'SKILL.md'), dir)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

const CORE_SKILLS = ['add-workflow', 'add-rsi-topic', 'release-and-rollback', 'db-migration'];

async function coreSkillsComplete(candidate) {
  try {
    for (const dir of CORE_SKILLS) {
      if (!await skillValid(join(candidate, '.agents', 'skills', dir, 'SKILL.md'), dir)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

// A Markdown file links to every SKILL.md through a relative link, not a bare mention.
async function linksToSkills(source, file) {
  if (!source) return false;
  try {
    const root = resolve(candidate);
    const linked = new Set();
    for (const { target } of linkTargets(source)) {
      if (/^(?:https?:\/\/|mailto:|#)/i.test(target)) continue;
      const [pathname] = target.split('#', 1).map(decodeURIComponent);
      if (!pathname || isAbsolute(pathname) || /^[a-z]:|^\\/i.test(pathname)) continue;
      const destination = resolve(dirname(file), pathname);
      const fromRoot = relative(root, destination);
      if (fromRoot === '..' || fromRoot.startsWith('..' + sep)) continue;
      linked.add(destination.replaceAll('\\', '/'));
    }
    return CORE_SKILLS.every(dir =>
      linked.has(resolve(candidate, '.agents', 'skills', dir, 'SKILL.md').replaceAll('\\', '/')));
  } catch {
    return false;
  }
}

function runFile(program, args, options) {
  return new Promise(resolvePromise => {
    execFile(program, args, { ...options, windowsHide: true }, (error, stdout, stderr) =>
      resolvePromise({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr }));
  });
}

async function copyTree(source, target, skip) {
  const entries = await readdir(source, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (skip(entry.name)) continue;
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    const info = await lstat(from).catch(() => null);
    if (!info || info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      await mkdir(to, { recursive: true });
      await copyTree(from, to, skip);
    } else if (info.isFile()) {
      await mkdir(dirname(to), { recursive: true });
      await copyFile(from, to);
    }
  }
}

// Never copy local runtime state or any environment/credential file into the
// temporary control copy: the guardrail only needs source, docs and metadata.
const COPY_SKIP = name => name === 'node_modules' || name === '.git' || name === '.local' ||
  name === 'dist' || name === 'test-results' || name === '__pycache__' ||
  name === '.env' || name.startsWith('.env.');

// ---------------------------------------------------------------------------
// 受控护栏检查器（P0-3 修复的核心）
//
// 这里是本文件唯一允许执行的工程检查器：随本脚本一起随发行冻结的主仓副本。
// 候选自带的 `scripts/check-harness.mjs` 一律不执行、不导入、不拷进控制副本
// 当判据用——否则候选只要把 `check-harness.mjs` 改成「永远 exit 0」，自评就通过。
//
// 用法固定为 `node <主仓副本> --root <目录>`：检查器对 `--root` 指向的目录做
// 静态检查，自身代码永远来自受控副本。
// ---------------------------------------------------------------------------
const CONTROLLED_HARNESS_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'check-harness.mjs');

function runControlledHarness(rootDir) {
  return runFile(process.execPath, [CONTROLLED_HARNESS_SCRIPT, '--root', rootDir],
    { cwd: rootDir, timeout: 25000 });
}

async function guardrailCatchesViolations(candidate) {
  // 候选必须交付了自己的检查器：这是选题 15 的交付物本身。但它只被拿来
  // 「确认存在」，绝不作为判据执行。
  const candidateScript = join(candidate, 'scripts', 'check-harness.mjs');
  if (!await exists(candidateScript)) return false;

  const temporary = await mkdtemp(join(tmpdir(), 'aap-rsi-harness-'));
  try {
    // Copy the whole tree (minus heavy/ignored directories) so every document link
    // the guardrail validates still has a real target inside the copy. 候选自带的
    // scripts/check-harness.mjs 会随树一起拷过来，但这不影响判据：控制副本使用
    // CONTROLLED_HARNESS_SCRIPT，落在临时目录之外。
    await copyTree(candidate, temporary, COPY_SKIP);
    const run = () => runControlledHarness(temporary);
    // The untouched copy must be clean, otherwise a later non-zero proves nothing.
    if ((await run()).code !== 0) return false;

    const violation = join(temporary, 'packages', 'core', 'src', '__rsi_violation.ts');
    await mkdir(dirname(violation), { recursive: true });
    await writeFile(violation, "import pg from 'pg'; export const x = pg;\n");
    const injected = await run();
    await rm(violation, { force: true });
    if (injected.code === 0) return false;

    const skill = join(temporary, '.agents', 'skills', 'add-workflow', 'SKILL.md');
    const body = await textOf(skill);
    if (body === null) return false;
    // Remove the leading frontmatter block: the guardrail must reject it.
    await writeFile(skill, body.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, ''));
    const broken = await run();
    if (broken.code === 0) return false;
    return true;
  } catch {
    return false;
  } finally {
    await rm(temporary, { recursive: true, force: true }).catch(() => {});
  }
}

async function launcherAndPkgWired(candidate) {
  try {
    const pkg = JSON.parse(await readFile(join(candidate, 'package.json'), 'utf8'));
    const scripts = pkg?.scripts;
    if (!scripts || scripts['check:harness'] !== 'node scripts/check-harness.mjs') return false;
    if (typeof scripts.test !== 'string' || !scripts.test.includes('tests/harness.test.ts')) return false;
    const launcher = await textOf(join(candidate, 'scripts', 'windows.pyw'));
    return launcher !== null && launcher.includes('harness-check') && launcher.includes('check-harness.mjs');
  } catch {
    return false;
  }
}

async function harnessTestPasses(candidate) {
  try {
    const test = join(candidate, 'tests', 'harness.test.ts');
    if (!await exists(test)) return false;
    // The candidate test file exists, so it runs under the same Node interpreter.
    const result = await runFile(process.execPath, ['--test', 'tests/harness.test.ts'],
      { cwd: candidate, timeout: 25000 });
    return result.code === 0;
  } catch {
    return false;
  }
}

const harnessDocPresent = async () => {
  const doc = await textOf(join(candidate, 'docs', 'harness.md'));
  return doc !== null && doc.trim().length >= 400;
};

const MODULE_PATHS = [
  'packages/core/src/index.ts', 'packages/sdk/src/index.ts', 'apps/uig/src/main.tsx',
  'src/postgres/tasks.ts', 'src/rsi/runner.ts', 'src/server/http.ts',
];
// A module boundary is covered when the doc both names the path and links it, and
// the doc states the Windows and migration contracts the harness relies on.
function moduleBoundariesCovered(doc) {
  if (!doc) return false;
  const linked = new Set(linkTargets(doc).map(({ target }) => target.split('#', 1)[0]));
  const allLinked = MODULE_PATHS.every(path => [...linked].some(link =>
    link === path || link.endsWith(`/${path}`) || link === `./${path}`));
  const subsystems = ['src/postgres', 'src/rsi', 'src/server'];
  return allLinked && /Windows/.test(doc) && /迁移/.test(doc) &&
    /packages\/core/.test(doc) && /packages\/sdk/.test(doc) && /apps\/uig/.test(doc) &&
    subsystems.every(prefix => [...linked].some(link => link.includes(prefix)));
}

async function contextNavigationLinked() {
  const agents = await textOf(join(candidate, 'AGENTS.md'));
  const docs = await textOf(join(candidate, 'docs', 'README.md'));
  const claude = await textOf(join(candidate, 'CLAUDE.md'));
  const linked = (source, dir) => {
    if (source === null) return false;
    try {
      return linkTargets(source).some(({ target }) => {
        const [pathname] = target.split('#');
        if (!pathname || isAbsolute(pathname) || /^[a-z]:|^\\/i.test(pathname)) return false;
        return resolve(dir, decodeURIComponent(pathname)) === resolve(candidate, 'docs', 'harness.md');
      });
    } catch {
      return false;
    }
  };
  return linked(agents, candidate) && linked(docs, join(candidate, 'docs')) &&
    claude !== null && claude.includes('@AGENTS.md');
}

async function existingContractsIntact() {
  try {
    const pkg = JSON.parse(await readFile(join(candidate, 'package.json'), 'utf8'));
    if (!pkg || typeof pkg !== 'object' || typeof pkg.name !== 'string') return false;
  } catch {
    return false;
  }
  return await exists(join(candidate, 'src','server','http.ts')) &&
    await exists(join(candidate, 'packages','core','src','index.ts')) &&
    (await readdir(join(candidate, 'migrations')).catch(() => [])).some(file => file.endsWith('.sql'));
}

async function skillsIndexed() {
  const agents = join(candidate, 'AGENTS.md');
  const docs = join(candidate, 'docs', 'harness.md');
  return linksToSkills(await textOf(agents), agents) && linksToSkills(await textOf(docs), docs);
}

// 候选自己的检查器只被「确认交付」，绝不作为判据执行（见上方
// CONTROLLED_HARNESS_SCRIPT 的说明）：`--root` 指向候选，判据代码来自受控副本。
async function guardrailRunsClean() {
  try {
    return (await runControlledHarness(candidate)).code === 0;
  } catch {
    return false;
  }
}

async function skillsFrontmatterValid() {
  return allSkillsValid(candidate);
}

if (stage === '13-harness-context') {
  // Baseline comparison: a base without docs/harness.md still yields a stable
  // receipt here, so the improving candidate can prove the delta.
  const doc = await textOf(join(candidate, 'docs', 'harness.md'));
  emit({
    docsLinksValid: await documentLinksValid(candidate),
    existingContractsIntact: await existingContractsIntact(),
    harnessDocPresent: await harnessDocPresent(),
    contextNavigationLinked: await contextNavigationLinked(),
    moduleBoundariesCovered: moduleBoundariesCovered(doc),
  });
} else if (stage === '14-harness-skills') {
  emit({
    docsLinksValid: await documentLinksValid(candidate, { skills: true }),
    harnessDocPresent: await harnessDocPresent(),
    skillsFrontmatterValid: await skillsFrontmatterValid(),
    coreSkillsComplete: await coreSkillsComplete(candidate),
    skillsIndexed: await skillsIndexed(),
  });
} else if (stage === '15-harness-guardrails') {
  emit({
    docsLinksValid: await documentLinksValid(candidate, { skills: true }),
    skillsFrontmatterValid: await skillsFrontmatterValid(),
    guardrailRunsClean: await guardrailRunsClean(),
    guardrailCatchesViolations: await guardrailCatchesViolations(candidate),
    launcherAndPkgWired: await launcherAndPkgWired(candidate),
    harnessTestPasses: await harnessTestPasses(candidate),
  });
} else if (stage === '07-aap-phase-05') {
  // Registered recipe for phase 5. The candidate is never imported or executed
  // here: the proof is read statically from the frozen source files.
  const review = await readFile(join(candidate, 'src/rsi/review.ts'), 'utf8');
  const store = await readFile(join(candidate, 'src/rsi/store.ts'), 'utf8');
  const runner = await readFile(join(candidate, 'src/rsi/runner.ts'), 'utf8');
  const traceRetained = review.includes('workOrderKey') &&
    review.includes('traceReference') && store.includes('dedupe_key');
  const pathBound = review.includes('verifyReview') &&
    review.includes('baseSha') && review.includes('candidateSha') &&
    store.includes('review_id') && store.includes('rsi_reviews');
  const receiptBound = store.includes('promoteRsi') && review.includes('finishReview') &&
    runner.includes('claimReview') && store.includes("state='review'");
  emit({ traceRetained, pathBound, receiptBound });
} else if (stage === '12-preview-cache') {
  const recorded = JSON.parse(previewText);
  assert.match(recorded.artifactId, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
  assert.match(recorded.sha256, /^[0-9a-f]{64}$/);
  assert.match(recorded.cacheControl, /\bpublic\b/i);
  const artifactRoot = process.env.AAP_RSI_REPLAY_ARTIFACTS;
  assert.ok(artifactRoot && isAbsolute(artifactRoot));
  const { createApi } = await import(pathToFileURL(join(candidate, 'src/server/http.ts')));
  const version = Number(versionText);
  const json = recorded.workflow === 'local.jsonl-summary.v1';
  const filename = recorded.artifactId + (json ? '.json' : '.mp4');
  const temporary = await mkdtemp(join(tmpdir(), 'aap-preview-review-'));
  let app;
  try {
    // Replay uses a disposable copy of the exact artifact bound to the real Trace.
    const copy = join(temporary, filename);
    await copyFile(join(artifactRoot, filename), copy);
    const { size } = await stat(copy);
    assert.ok(size > 0);
    const length = Math.min(size, 16);
    const file = await open(copy, 'r');
    const expected = Buffer.alloc(length);
    try {
      assert.equal((await file.read(expected, 0, length, 0)).bytesRead, length);
    } finally {
      await file.close();
    }
    const store = { artifact: async (task, rev) =>
      task === id && rev === version ? recorded : null };
    const port = 8786;
    app = await createApi(store, null, { port, artifactDir: temporary, uiDir: resolve('dist/uig') });
    const prefix = `/api/v1/tasks/${id}/preview/`;
    const host = '127.0.0.1:' + port;
    const header = await app.inject({ method: 'HEAD', url: prefix + version, headers: { host } });
    const range = await app.inject({
      method: 'GET', url: prefix + version, headers: { host, range: `bytes=0-${length - 1}` },
    });
    const missing = await app.inject({ method: 'HEAD', url: prefix + (version + 1), headers: { host } });
    await appendFile(copy, Buffer.from([0]));
    const tampered = await app.inject({ method: 'HEAD', url: prefix + version, headers: { host } });
    const noStore = response => String(response.headers['cache-control']).split(',').map(v => v.trim().toLowerCase()).includes('no-store');
    const type = response => String(response.headers['content-type']).split(';')[0] ===
      (json ? 'application/json' : 'video/mp4');
    emit({
      headNoStore: noStore(header),
      rangeNoStore: noStore(range),
      headContract: header.statusCode === 200 && type(header) && Number(header.headers['content-length']) === size &&
        header.rawPayload.length === 0 && header.headers['accept-ranges'] === 'bytes',
      rangeContract: range.statusCode === 206 && type(range) && range.rawPayload.equals(expected) &&
        range.headers['content-range'] === `bytes 0-${length - 1}/${size}`,
      missingVersion: missing.statusCode === 404,
      integrityGuard: tampered.statusCode === 409,
    });
  } finally {
    await app?.close();
    await rm(temporary, { recursive: true, force: true });
  }
} else {
  // The two existing SSE recipes stay exactly as before. Real checks are emitted;
  // the wrapping evaluator binds them to the persisted run row.
  const { PgTasks, TaskMissing } = await import(pathToFileURL(join(candidate, 'src/postgres/tasks.ts')));
  const { createApi } = await import(pathToFileURL(join(candidate, 'src/server/http.ts')));
  assert.ok(cursor > 0);
  const queries = [];
  const pg = new PgTasks({
    query: async (query, params) => {
      queries.push(query);
      assert.equal(query, 'SELECT event_seq FROM tasks WHERE id=$1');
      assert.deepEqual(params, [id]);
      return { rows: [{ event_seq: cursor }] };
    },
  });
  assert.equal(await pg.eventCursor(id), cursor);
  assert.equal(queries.length, 1);
  await assert.rejects(new PgTasks({ query: async () => ({ rows: [] }) }).eventCursor(id), TaskMissing);

  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise(done => socket.close(done));
  const visits = [];
  const heartbeat = stage === '11-sse-heartbeat';
  const total = heartbeat ? 0 : stage === '02-drain-backlog' ? 103 : 3;
  const store = {
    eventCursor: async taskId => {
      if (taskId !== id) throw new TaskMissing('任务不存在。');
      return cursor + total;
    },
    eventsAfter: async (taskId, after) => {
      assert.equal(taskId, id);
      visits.push({ after, at: performance.now() });
      if (heartbeat) return after < cursor ? [{ seq: cursor, version: Number(versionText), kind: 'task.review' }] : [];
      return Array.from({ length: Math.max(0, Math.min(100, cursor + total - after)) }, (_, i) => ({ seq: after + i + 1 }));
    },
  };
  const app = await createApi(store, {}, { port, artifactDir: candidate, uiDir: resolve('dist/uig') });
  const stop = new AbortController();
  try {
    await app.listen({ host: '127.0.0.1', port });
    const url = `http://127.0.0.1:${port}/api/v1/tasks`;
    const get = (taskId, after, headers) => fetch(`${url}/${taskId}/events?after=${after}`, { headers, signal: AbortSignal.any([stop.signal, AbortSignal.timeout(heartbeat ? 7500 : 6000)]) });
    assert.equal((await get('00000000-0000-4000-8000-000000000000', 0)).status, 404);
    assert.equal((await get(id, cursor + total + 1)).status, 400);
    if (heartbeat) {
      const capture = async (after) => {
        const start = performance.now();
        const response = await get(id, 0, { 'last-event-id': String(after) });
        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-type'), /^text\/event-stream/);
        let data = '';
        let idleHeartbeat = false;
        try {
          for await (const chunk of response.body) {
            data += Buffer.from(chunk).toString('utf8');
            if (!data.includes(': heartbeat\n\n')) continue;
            const elapsed = performance.now() - start;
            idleHeartbeat = elapsed >= 4500 && elapsed < 7500;
            break;
          }
        } catch (error) {
          if (error.name !== 'TimeoutError' && error.name !== 'AbortError') throw error;
        }
        return { data, idleHeartbeat, ids: [...data.matchAll(/^id: (\d+)$/gm)].map(match => Number(match[1])) };
      };
      const [replayed, idle] = await Promise.all([capture(cursor - 1), capture(cursor)]);
      emit({
        replayed: replayed.ids.length === 1 && replayed.ids[0] === cursor && replayed.data.includes('"kind":"task.review"'),
        idleHeartbeat: idle.idleHeartbeat && replayed.idleHeartbeat,
        heartbeatIsComment: idle.ids.length === 0 && idle.data.includes('\n: heartbeat\n\n'),
        missingStatus: true,
        invalidCursorStatus: true,
      });
    } else {
      // Last-Event-ID overrides the query cursor during reconnection.
      const replay = await get(id, 0, { 'last-event-id': String(cursor) });
      assert.equal(replay.status, 200);
      let data = '';
      for await (const chunk of replay.body) {
        data += Buffer.from(chunk).toString('utf8');
        if (data.includes(`id: ${cursor + total}\n`)) break;
      }
      assert.deepEqual([...data.matchAll(/^id: (\d+)$/gm)].map(m => +m[1]), Array.from({ length: total }, (_, i) => cursor + i + 1));
      assert.equal(visits[0].after, cursor);
      if (total > 100) {
        assert.equal(visits[1].after, cursor + 100);
        assert.ok(visits[1].at - visits[0].at < 400, '完整积压页不应等待空闲轮询间隔');
      }
      emit({
        cursorQueries: queries.length === 1,
        replayed: total === cursor + total - cursor,
        missingStatus: true,
        invalidCursorStatus: true,
        traceCursor: true,
      });
    }
  } finally {
    stop.abort();
    await app.close();
  }
}
