import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resolveAapStateDbPath } from './aap-paths.mjs';

export const STATE_KERNEL_SCHEMA_VERSION = 1;
export const STATE_KERNEL_MIN_READER_VERSION = 1;
export const MAX_KERNEL_TABLES = 5;
export const RECIPE_CIRCUIT_BREAKER_THRESHOLD = 3;

export const resolveStateDbPath = resolveAapStateDbPath;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS operations (
  operation_id TEXT PRIMARY KEY,
  domain TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  binding_hash TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL,
  effect TEXT NOT NULL DEFAULT 'not_dispatched',
  trace_id TEXT NOT NULL DEFAULT '',
  late_replies_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS approvals (
  approval_id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  action_summary TEXT NOT NULL,
  snapshot_hash TEXT NOT NULL DEFAULT '',
  screenshot_path TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  decision TEXT NOT NULL DEFAULT '',
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  decided_at INTEGER
);

CREATE TABLE IF NOT EXISTS recipes (
  name TEXT PRIMARY KEY,
  domain TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  params_schema_json TEXT NOT NULL DEFAULT '{}',
  steps_json TEXT NOT NULL,
  assertions_json TEXT NOT NULL DEFAULT '[]',
  version INTEGER NOT NULL DEFAULT 1,
  success_count INTEGER NOT NULL DEFAULT 0,
  failure_streak INTEGER NOT NULL DEFAULT 0,
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS policy_rules (
  rule_id TEXT PRIMARY KEY,
  domain TEXT NOT NULL,
  match_pattern TEXT NOT NULL,
  action TEXT NOT NULL,
  risk_level TEXT NOT NULL DEFAULT 'high',
  description TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS kv_meta (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

const DEFAULT_POLICIES = [
  {
    rule_id: 'builtin:payment-guard',
    domain: 'all',
    match_pattern: '确认支付|立即支付|确认付款|pay now|place order|confirm payment|checkout.*pay',
    action: 'require_approval',
    risk_level: 'high',
    description: '高危扣款与下单确认事前拦截',
  },
  {
    rule_id: 'builtin:destructive-delete-guard',
    domain: 'all',
    match_pattern: '永久删除|彻底删除|清空全部|delete permanently|drop database|destroy all',
    action: 'require_approval',
    risk_level: 'high',
    description: '不可逆删除操作事前拦截',
  },
];

function quarantineCorruptDb(dbPath, reason = 'corrupt_sqlite') {
  if (!dbPath || dbPath === ':memory:') return null;
  const stamp = new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15) + 'Z';
  const baseTarget = `${dbPath}.corrupt.${stamp}`;
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      renameSync(`${dbPath}${suffix}`, `${baseTarget}${suffix}`);
    } catch {}
  }
  try {
    const logPath = path.join(path.dirname(dbPath), '.quarantine.jsonl');
    appendFileSync(logPath, `${JSON.stringify({ ts: new Date().toISOString(), original: dbPath, quarantined: baseTarget, reason })}\n`, 'utf8');
  } catch {}
  return baseTarget;
}

function openSqliteSafely(dbPath) {
  if (dbPath !== ':memory:') {
    mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  let recoveredFromCorruption = false;
  let db;
  try {
    db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;');
    }
    const check = db.prepare('PRAGMA quick_check(1)').get();
    const okVal = check ? Object.values(check)[0] : 'ok';
    if (String(okVal).toLowerCase() !== 'ok') {
      throw new Error(`SQLite quick_check failed: ${okVal}`);
    }
  } catch (err) {
    try { db?.close(); } catch {}
    if (dbPath === ':memory:') throw err;
    quarantineCorruptDb(dbPath, String(err?.message || err));
    recoveredFromCorruption = true;
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;');
  }
  db.exec(SCHEMA_SQL);
  const now = Date.now();
  const getMeta = db.prepare('SELECT value_json FROM kv_meta WHERE key = ?');
  const existingMin = getMeta.get('minReaderVersion');
  if (existingMin) {
    const minVer = Number(JSON.parse(existingMin.value_json));
    if (Number.isFinite(minVer) && minVer > STATE_KERNEL_SCHEMA_VERSION) {
      db.close();
      const err = new Error(`State DB requires reader >= v${minVer}, current kernel supports <= v${STATE_KERNEL_SCHEMA_VERSION}.`);
      err.code = 'SCHEMA_TOO_NEW';
      throw err;
    }
  }
  const upsertMeta = db.prepare(
    'INSERT INTO kv_meta(key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING',
  );
  upsertMeta.run('schemaVersion', JSON.stringify(STATE_KERNEL_SCHEMA_VERSION), now);
  upsertMeta.run('minReaderVersion', JSON.stringify(STATE_KERNEL_MIN_READER_VERSION), now);
  const seedRule = db.prepare(
    'INSERT OR IGNORE INTO policy_rules(rule_id, domain, match_pattern, action, risk_level, description, enabled, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)',
  );
  for (const p of DEFAULT_POLICIES) {
    seedRule.run(p.rule_id, p.domain, p.match_pattern, p.action, p.risk_level, p.description, now);
  }
  return { db, recoveredFromCorruption };
}

/**
 * 替换配方步骤中的 {{param}} 模板占位符（深拷贝，绝不修改原配方）。
 */
export function renderRecipeSteps(steps, params = {}) {
  const replaceStr = value => value.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_m, key) => {
    if (!(key in params) || params[key] === undefined || params[key] === null) {
      throw Object.assign(new Error(`Missing required recipe parameter: "${key}"`), { code: 'RECIPE_PARAM_MISSING', param: key });
    }
    return String(params[key]);
  });
  const walk = node => {
    if (typeof node === 'string') return replaceStr(node);
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(node)) out[k] = walk(v);
      return out;
    }
    return node;
  };
  return walk(steps);
}

/**
 * 从脱敏 Trace 事件流中提炼可确定性回放的 Recipe 步骤（支持 browser / desktop）。
 */
export function compileRecipeFromTraceEvents(events, { domain = 'desktop' } = {}) {
  const steps = [];
  if (domain === 'desktop') {
    for (const ev of events) {
      if (ev?.event !== 'action' && ev?.event !== 'batch_step' && ev?.event !== 'atomic_action') continue;
      if (ev.ok === false) continue;
      const action = ev.action;
      if (!action || ['wait_for_visual'].includes(action)) continue;
      const step = { action };
      if (typeof ev.x === 'number' && typeof ev.y === 'number') { step.x = ev.x; step.y = ev.y; }
      if (ev.elementId) step.elementId = ev.elementId;
      if (Array.isArray(ev.keys)) step.keys = ev.keys;
      if (ev.key) step.key = ev.key;
      if (typeof ev.durationMs === 'number' && action === 'key_hold') step.durationMs = ev.durationMs;
      if (ev.useScanCode === true) step.useScanCode = true;
      if (ev.appName) step.appName = ev.appName;
      if (action === 'type_text') step.text = '{{text}}';
      if (action === 'ax_set_value') step.text = '{{value}}';
      steps.push(step);
    }
  } else {
    for (const ev of events) {
      if (ev?.event === 'batch_step' && ev.ok !== false && ev.stepSpec) {
        steps.push(ev.stepSpec);
      } else if (ev?.event === 'page_navigated' && typeof ev.url === 'string') {
        steps.push({ op: 'goto', url: ev.url });
      }
    }
  }
  return steps;
}

export function openStateKernel({ dbPath = resolveStateDbPath(), env } = {}) {
  const resolvedPath = env ? resolveStateDbPath(env) : dbPath;
  const { db, recoveredFromCorruption } = openSqliteSafely(resolvedPath);

  // 1. Operations (Side-Effect Ledger)
  const stmtGetOp = db.prepare('SELECT * FROM operations WHERE operation_id = ?');
  const stmtUpsertOp = db.prepare(`
    INSERT INTO operations(operation_id, domain, target, binding_hash, state, effect, trace_id, late_replies_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(operation_id) DO UPDATE SET
      state = excluded.state,
      effect = excluded.effect,
      trace_id = CASE WHEN excluded.trace_id != '' THEN excluded.trace_id ELSE operations.trace_id END,
      late_replies_json = excluded.late_replies_json,
      updated_at = excluded.updated_at
  `);

  function reserveOperation({ operationId, domain, target = '', bindingHash = '', traceId = '' }) {
    const existing = stmtGetOp.get(operationId);
    if (existing) {
      if (existing.binding_hash && bindingHash && existing.binding_hash !== bindingHash) {
        return { ok: false, code: 'OPERATION_BINDING_MISMATCH', operation: formatOp(existing) };
      }
      if (existing.state === 'dispatching' || existing.state === 'cleanup_unverified' || existing.effect === 'unknown') {
        return { ok: false, code: 'RECONCILIATION_REQUIRED', operation: formatOp(existing) };
      }
      if (existing.state === 'applied' || existing.effect === 'applied') {
        return { ok: false, code: 'OPERATION_ALREADY_APPLIED', operation: formatOp(existing) };
      }
    }
    const now = Date.now();
    stmtUpsertOp.run(operationId, domain, target, bindingHash, 'reserved', 'not_dispatched', traceId, '[]', existing?.created_at ?? now, now);
    return { ok: true, operation: formatOp(stmtGetOp.get(operationId)) };
  }

  function transitionOperation(operationId, { state, effect, traceId = '', lateReply = null }) {
    const existing = stmtGetOp.get(operationId);
    if (!existing) throw Object.assign(new Error(`Unknown operation: ${operationId}`), { code: 'OPERATION_NOT_FOUND' });
    const lateReplies = JSON.parse(existing.late_replies_json || '[]');
    if (lateReply) lateReplies.push({ ts: new Date().toISOString(), ...lateReply });
    const now = Date.now();
    stmtUpsertOp.run(
      operationId,
      existing.domain,
      existing.target,
      existing.binding_hash,
      state ?? existing.state,
      effect ?? existing.effect,
      traceId || existing.trace_id,
      JSON.stringify(lateReplies),
      existing.created_at,
      now,
    );
    return formatOp(stmtGetOp.get(operationId));
  }

  function upsertOperation({ operationId, domain, target = '', bindingHash = '', state, effect, traceId = '', lateReply = null }) {
    const existing = stmtGetOp.get(operationId);
    const lateReplies = existing ? JSON.parse(existing.late_replies_json || '[]') : [];
    if (lateReply) lateReplies.push({ ts: new Date().toISOString(), ...lateReply });
    const now = Date.now();
    stmtUpsertOp.run(
      operationId,
      existing?.domain || domain,
      target || existing?.target || '',
      bindingHash || existing?.binding_hash || '',
      state ?? existing?.state ?? 'reserved',
      effect ?? existing?.effect ?? 'not_dispatched',
      traceId || existing?.trace_id || '',
      JSON.stringify(lateReplies),
      existing?.created_at ?? now,
      now,
    );
    return formatOp(stmtGetOp.get(operationId));
  }

  function getOperation(operationId) {
    const row = stmtGetOp.get(operationId);
    return row ? formatOp(row) : null;
  }

  function formatOp(row) {
    return {
      operationId: row.operation_id,
      domain: row.domain,
      target: row.target,
      bindingHash: row.binding_hash,
      state: row.state,
      effect: row.effect,
      traceId: row.trace_id,
      lateReplies: JSON.parse(row.late_replies_json || '[]'),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  // 2. Approvals (Stateless Re-entrant HITL Tickets)
  const stmtGetApr = db.prepare('SELECT * FROM approvals WHERE approval_id = ?');
  const stmtInsertApr = db.prepare(`
    INSERT INTO approvals(approval_id, operation_id, kind, action_summary, snapshot_hash, screenshot_path, status, decision, expires_at, created_at, decided_at)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', '', ?, ?, NULL)
  `);
  const stmtDecideApr = db.prepare(`
    UPDATE approvals SET status = ?, decision = ?, decided_at = ? WHERE approval_id = ? AND status = 'pending'
  `);
  const stmtConsumeApr = db.prepare(`
    UPDATE approvals SET status = 'consumed', decided_at = COALESCE(decided_at, ?) WHERE approval_id = ? AND status = 'approved'
  `);

  function issueApproval({ operationId, kind = 'sensitive_action', actionSummary, snapshotHash = '', screenshotPath = '', ttlMs = 15 * 60_000 }) {
    const approvalId = `apr_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const now = Date.now();
    stmtInsertApr.run(approvalId, operationId, kind, String(actionSummary || '').slice(0, 300), snapshotHash, screenshotPath, now + Math.max(5_000, ttlMs), now);
    return formatApproval(stmtGetApr.get(approvalId));
  }

  function decideApproval(approvalId, decision, { nowMs = Date.now() } = {}) {
    const row = stmtGetApr.get(approvalId);
    if (!row) return { ok: false, code: 'APPROVAL_NOT_FOUND' };
    if (row.status !== 'pending') {
      return { ok: false, code: 'APPROVAL_ALREADY_DECIDED', approval: formatApproval(row) };
    }
    if (nowMs > row.expires_at) {
      db.prepare("UPDATE approvals SET status = 'expired' WHERE approval_id = ? AND status = 'pending'").run(approvalId);
      return { ok: false, code: 'APPROVAL_EXPIRED', approval: formatApproval(stmtGetApr.get(approvalId)) };
    }
    const nextStatus = (decision === 'approve_once' || decision === 'completed_by_human') ? 'approved' : 'rejected';
    stmtDecideApr.run(nextStatus, decision, nowMs, approvalId);
    return { ok: true, approval: formatApproval(stmtGetApr.get(approvalId)) };
  }

  function verifyAndConsumeApproval({ operationId, approvalId, currentSnapshotHash = '', nowMs = Date.now() }) {
    const row = stmtGetApr.get(approvalId);
    if (!row || row.operation_id !== operationId) return { ok: false, code: 'APPROVAL_NOT_FOUND' };
    if (nowMs > row.expires_at) return { ok: false, code: 'APPROVAL_EXPIRED' };
    if (row.status !== 'approved') return { ok: false, code: `APPROVAL_NOT_APPROVED:${row.status}`, approval: formatApproval(row) };
    if (row.snapshot_hash && currentSnapshotHash && row.snapshot_hash !== currentSnapshotHash) {
      return { ok: false, code: 'TARGET_SNAPSHOT_DRIFTED', approval: formatApproval(row) };
    }
    const res = stmtConsumeApr.run(nowMs, approvalId);
    if (res.changes !== 1) return { ok: false, code: 'APPROVAL_ALREADY_CONSUMED' };
    return { ok: true, approval: formatApproval(stmtGetApr.get(approvalId)) };
  }

  function formatApproval(row) {
    return {
      approvalId: row.approval_id,
      operationId: row.operation_id,
      kind: row.kind,
      actionSummary: row.action_summary,
      snapshotHash: row.snapshot_hash,
      screenshotPath: row.screenshot_path,
      status: row.status,
      decision: row.decision,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      decidedAt: row.decided_at,
    };
  }

  // 3. Recipes (Deterministic Execution Compiler Store)
  const stmtGetRecipe = db.prepare('SELECT * FROM recipes WHERE name = ?');
  const stmtListRecipes = db.prepare('SELECT * FROM recipes ORDER BY updated_at DESC');
  const stmtSaveRecipe = db.prepare(`
    INSERT INTO recipes(name, domain, description, params_schema_json, steps_json, assertions_json, version, success_count, failure_streak, disabled, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, 0, 0, 0, ?, ?)
    ON CONFLICT(name) DO UPDATE SET
      domain = excluded.domain,
      description = excluded.description,
      params_schema_json = excluded.params_schema_json,
      steps_json = excluded.steps_json,
      assertions_json = excluded.assertions_json,
      version = recipes.version + 1,
      failure_streak = 0,
      disabled = 0,
      updated_at = excluded.updated_at
  `);

  function saveRecipe({ name, domain, description = '', paramsSchema = {}, steps, assertions = [] }) {
    const cleanName = String(name || '').trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}$/.test(cleanName)) {
      throw Object.assign(new Error(`Invalid recipe name: "${name}"`), { code: 'INVALID_RECIPE_NAME' });
    }
    if (!['browser', 'desktop'].includes(domain)) {
      throw Object.assign(new Error(`Invalid recipe domain: "${domain}"`), { code: 'INVALID_RECIPE_DOMAIN' });
    }
    if (!Array.isArray(steps) || steps.length === 0) {
      throw Object.assign(new Error('Recipe steps must be a non-empty array.'), { code: 'INVALID_RECIPE_STEPS' });
    }
    const now = Date.now();
    stmtSaveRecipe.run(
      cleanName,
      domain,
      String(description).slice(0, 300),
      JSON.stringify(paramsSchema),
      JSON.stringify(steps),
      JSON.stringify(assertions),
      now,
      now,
    );
    return formatRecipe(stmtGetRecipe.get(cleanName));
  }

  function getRecipe(name) {
    const row = stmtGetRecipe.get(name);
    return row ? formatRecipe(row) : null;
  }

  function listRecipes({ domain, includeDisabled = true } = {}) {
    return stmtListRecipes.all()
      .map(formatRecipe)
      .filter(r => (!domain || r.domain === domain) && (includeDisabled || !r.disabled));
  }

  function deleteRecipe(name) {
    const res = db.prepare('DELETE FROM recipes WHERE name = ?').run(name);
    return res.changes > 0;
  }

  function recordRecipeOutcome(name, ok) {
    const row = stmtGetRecipe.get(name);
    if (!row) return null;
    const now = Date.now();
    if (ok) {
      db.prepare('UPDATE recipes SET success_count = success_count + 1, failure_streak = 0, disabled = 0, updated_at = ? WHERE name = ?').run(now, name);
    } else {
      const nextStreak = row.failure_streak + 1;
      const nextDisabled = nextStreak >= RECIPE_CIRCUIT_BREAKER_THRESHOLD ? 1 : row.disabled;
      db.prepare('UPDATE recipes SET failure_streak = ?, disabled = ?, updated_at = ? WHERE name = ?').run(nextStreak, nextDisabled, now, name);
    }
    return formatRecipe(stmtGetRecipe.get(name));
  }

  function formatRecipe(row) {
    return {
      name: row.name,
      domain: row.domain,
      description: row.description,
      paramsSchema: JSON.parse(row.params_schema_json || '{}'),
      steps: JSON.parse(row.steps_json || '[]'),
      assertions: JSON.parse(row.assertions_json || '[]'),
      version: row.version,
      successCount: row.success_count,
      failureStreak: row.failure_streak,
      disabled: Boolean(row.disabled),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  // 4. Policy Rules (Declarative Zero-Exec Guardrails)
  function listPolicyRules({ domain } = {}) {
    return db.prepare('SELECT * FROM policy_rules WHERE enabled = 1 ORDER BY rule_id').all()
      .filter(r => !domain || r.domain === 'all' || r.domain === domain)
      .map(r => ({
        ruleId: r.rule_id,
        domain: r.domain,
        matchPattern: r.match_pattern,
        action: r.action,
        riskLevel: r.risk_level,
        description: r.description,
      }));
  }

  function upsertPolicyRule({ ruleId, domain = 'all', matchPattern, action = 'require_approval', riskLevel = 'high', description = '', enabled = true }) {
    db.prepare(`
      INSERT INTO policy_rules(rule_id, domain, match_pattern, action, risk_level, description, enabled, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(rule_id) DO UPDATE SET
        domain = excluded.domain,
        match_pattern = excluded.match_pattern,
        action = excluded.action,
        risk_level = excluded.risk_level,
        description = excluded.description,
        enabled = excluded.enabled,
        updated_at = excluded.updated_at
    `).run(ruleId, domain, matchPattern, action, riskLevel, description, enabled ? 1 : 0, Date.now());
  }

  function evaluatePolicy(domain, text) {
    const input = String(text || '');
    if (!input.trim()) return { action: 'allow', matchedRule: null };
    for (const rule of listPolicyRules({ domain })) {
      try {
        if (new RegExp(rule.matchPattern, 'i').test(input)) {
          return { action: rule.action, matchedRule: rule };
        }
      } catch {}
    }
    return { action: 'allow', matchedRule: null };
  }

  function inspectHealth() {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name);
    const check = db.prepare('PRAGMA quick_check(1)').get();
    const okVal = check ? Object.values(check)[0] : 'ok';
    return {
      ok: String(okVal).toLowerCase() === 'ok' && tables.length <= MAX_KERNEL_TABLES,
      dbPath: resolvedPath,
      tables,
      tableCount: tables.length,
      maxTables: MAX_KERNEL_TABLES,
      recoveredFromCorruption,
    };
  }

  return {
    dbPath: resolvedPath,
    recoveredFromCorruption,
    reserveOperation,
    transitionOperation,
    upsertOperation,
    getOperation,
    issueApproval,
    decideApproval,
    verifyAndConsumeApproval,
    saveRecipe,
    getRecipe,
    listRecipes,
    deleteRecipe,
    recordRecipeOutcome,
    listPolicyRules,
    upsertPolicyRule,
    evaluatePolicy,
    inspectHealth,
    close: () => { try { db.close(); } catch {} },
  };
}
