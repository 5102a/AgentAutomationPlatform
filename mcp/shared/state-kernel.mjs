import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resolveAapStateDbPath } from './aap-paths.mjs';
import {
  assessRecipeQuality,
  compileRecipeArtifactFromTraceEvents,
  computeRecipeSkeleton,
  evaluateRecipeAssertions,
  extractRecipePlaceholders,
  inferRecipeOrigin,
  normalizeRouteTemplate,
  sanitizeReplayUrl,
} from './recipe-compiler.mjs';

export {
  assessRecipeQuality,
  compileRecipeArtifactFromTraceEvents,
  computeRecipeSkeleton,
  evaluateRecipeAssertions,
  extractRecipePlaceholders,
  inferRecipeOrigin,
  normalizeRouteTemplate,
  sanitizeReplayUrl,
};

export const STATE_KERNEL_SCHEMA_VERSION = 1;
export const STATE_KERNEL_MIN_READER_VERSION = 1;
export const MAX_KERNEL_TABLES = 5;
export const RECIPE_CIRCUIT_BREAKER_THRESHOLD = 3;
export const RECIPE_RECENT_WINDOW_SIZE = 10;
export const RECIPE_DEFAULT_ARCHIVE_DAYS = 30;
export const RECIPE_DEFAULT_DELETE_DISABLED_DAYS = 14;
export const RECIPE_DEFAULT_DELETE_ARCHIVED_DAYS = 90;
export const RECIPE_DEFAULT_MAX_ACTIVE_PER_ORIGIN = 10;
export const RECIPE_DEFAULT_MAX_TOTAL_ACTIVE = 50;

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
  grant_scope_json TEXT NOT NULL DEFAULT '{}',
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
  origin TEXT NOT NULL DEFAULT '',
  skeleton_hash TEXT NOT NULL DEFAULT '',
  recent_outcomes_json TEXT NOT NULL DEFAULT '[]',
  last_used_at INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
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

const CONTROL_LOOKUP = /^(?:查看|查找|读取|检查|定位|显示|识别|查询|find|locate|read|inspect|show)\s*(?:the\s+)?[“"「]?(.+?)[”"」]?\s*(?:按钮|控件|文案|选项|提示|button|label)(?:是否可见|是否存在|的位置|的状态)?[？?。.]?$/i;

const CORRUPT_SQLITE_ERR_RE = /SQLITE_CORRUPT|SQLITE_NOTADB|quick_check failed|file is not a database|malformed/i;
const BUSY_SQLITE_ERR_RE = /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database is busy/i;
const MAX_POLICY_PATTERN_LEN = 500;
const SLEEP_WAIT_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms) {
  try {
    Atomics.wait(SLEEP_WAIT_ARRAY, 0, 0, Math.max(1, ms));
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* fallback spin */ }
  }
}

function formatSqliteErrText(err) {
  return [err?.code, err?.errstr, err?.message, String(err || '')].filter(Boolean).join(' ');
}

function quarantineCorruptDb(dbPath, reason = 'corrupt_sqlite') {
  if (!dbPath || dbPath === ':memory:') return null;
  const stamp = new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15) + 'Z';
  const baseTarget = `${dbPath}.corrupt.${stamp}.${randomUUID().slice(0, 6)}`;
  let primaryMoved = false;
  let lastPrimaryErr = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      renameSync(dbPath, baseTarget);
      primaryMoved = true;
      break;
    } catch (err) {
      if (err?.code === 'ENOENT') {
        primaryMoved = true;
        break;
      }
      lastPrimaryErr = err;
      if (attempt < 3) sleepSyncMs(30 * (attempt + 1));
    }
  }
  if (!primaryMoved) {
    throw lastPrimaryErr ?? new Error(`Failed to quarantine corrupt SQLite DB at ${dbPath}`);
  }
  for (const suffix of ['-wal', '-shm']) {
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
  const maxBusyAttempts = 4;
  for (let attempt = 0; attempt < maxBusyAttempts; attempt += 1) {
    try {
      db = new DatabaseSync(dbPath);
      if (dbPath !== ':memory:') {
        db.exec('PRAGMA busy_timeout = 5000;');
        db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
      }
      const check = db.prepare('PRAGMA quick_check(1)').get();
      const okVal = check ? Object.values(check)[0] : 'ok';
      if (String(okVal).toLowerCase() !== 'ok') {
        throw new Error(`SQLite quick_check failed: ${okVal}`);
      }
      break;
    } catch (err) {
      try { db?.close(); } catch {}
      db = null;
      if (dbPath === ':memory:') throw err;
      const errText = formatSqliteErrText(err);
      if (BUSY_SQLITE_ERR_RE.test(errText)) {
        if (attempt + 1 < maxBusyAttempts) {
          sleepSyncMs(50 * (2 ** attempt));
          continue;
        }
        throw err;
      }
      if (!CORRUPT_SQLITE_ERR_RE.test(errText)) {
        throw err;
      }
      quarantineCorruptDb(dbPath, String(err?.message || err));
      recoveredFromCorruption = true;
      db = new DatabaseSync(dbPath);
      db.exec('PRAGMA busy_timeout = 5000;');
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
      break;
    }
  }
  // 先只读检查已存在 kv_meta.minReaderVersion，避免旧版本核对前先执行建表或 ALTER TABLE 改动新版本库
  const hasKvMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'kv_meta'").get();
  if (hasKvMeta) {
    const existingMin = db.prepare('SELECT value_json FROM kv_meta WHERE key = ?').get('minReaderVersion');
    if (existingMin) {
      let minVer = NaN;
      try { minVer = Number(JSON.parse(existingMin.value_json)); } catch {}
      if (Number.isFinite(minVer) && minVer > STATE_KERNEL_SCHEMA_VERSION) {
        db.close();
        const err = new Error(`State DB requires reader >= v${minVer}, current kernel supports <= v${STATE_KERNEL_SCHEMA_VERSION}.`);
        err.code = 'SCHEMA_TOO_NEW';
        throw err;
      }
    }
  }
  const extraRecipeCols = [
    ['origin', "TEXT NOT NULL DEFAULT ''"],
    ['skeleton_hash', "TEXT NOT NULL DEFAULT ''"],
    ['recent_outcomes_json', "TEXT NOT NULL DEFAULT '[]'"],
    ['last_used_at', 'INTEGER NOT NULL DEFAULT 0'],
    ['archived', 'INTEGER NOT NULL DEFAULT 0'],
  ];
  for (let migAttempt = 0; migAttempt < 4; migAttempt += 1) {
    let inTx = false;
    try {
      db.exec('BEGIN IMMEDIATE');
      inTx = true;
      db.exec(SCHEMA_SQL);
      // 幂等无损扩展 recipes JIT 生命周期列（不增加表数，老版本 aap.db 自动升级且保持向下兼容）
      const recipeCols = new Set(db.prepare('PRAGMA table_info(recipes)').all().map(c => c.name));
      for (const [col, def] of extraRecipeCols) {
        if (!recipeCols.has(col)) {
          try {
            db.exec(`ALTER TABLE recipes ADD COLUMN ${col} ${def}`);
          } catch (alterErr) {
            if (!/duplicate column name/i.test(formatSqliteErrText(alterErr))) throw alterErr;
          }
        }
      }
      // 幂等无损扩展 approvals 点位授权列（不增加表数，老版本 aap.db 自动升级且保持向下兼容）
      const approvalCols = new Set(db.prepare('PRAGMA table_info(approvals)').all().map(c => c.name));
      if (!approvalCols.has('grant_scope_json')) {
        try {
          db.exec("ALTER TABLE approvals ADD COLUMN grant_scope_json TEXT NOT NULL DEFAULT '{}'");
        } catch (alterErr) {
          if (!/duplicate column name/i.test(formatSqliteErrText(alterErr))) throw alterErr;
        }
      }
      const now = Date.now();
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
      db.exec('COMMIT');
      break;
    } catch (migErr) {
      if (inTx) { try { db.exec('ROLLBACK'); } catch {} }
      if (BUSY_SQLITE_ERR_RE.test(formatSqliteErrText(migErr)) && migAttempt + 1 < 4) {
        sleepSyncMs(50 * (2 ** migAttempt));
        continue;
      }
      try { db.close(); } catch {}
      throw migErr;
    }
  }
  return { db, recoveredFromCorruption };
}

/**
 * 替换配方步骤中的 {{param}} 模板占位符（深拷贝，绝不修改原配方）。
 */
export function renderRecipeSteps(steps, params = {}) {
  const safeParams = params && typeof params === 'object' ? params : {};
  const replaceStr = value => value.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_m, key) => {
    if (!Object.hasOwn(safeParams, key) || safeParams[key] === undefined || safeParams[key] === null) {
      throw Object.assign(new Error(`Missing required recipe parameter: "${key}"`), { code: 'RECIPE_PARAM_MISSING', param: key });
    }
    return String(safeParams[key]);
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

const ALLOWED_WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const ALLOWED_ACTION_OPS = new Set(['click', 'dblclick', 'right_click', 'press', 'upload', 'drag', 'submit']);
const ALLOWED_POLICY_DOMAINS = new Set(['all', 'browser', 'desktop']);
const ALLOWED_POLICY_ACTIONS = new Set(['allow', 'require_approval', 'require_human_approval', 'deny']);
const ALLOWED_POLICY_RISKS = new Set(['low', 'medium', 'high', 'critical']);

function parseExactHttpOrigin(raw, fieldName) {
  const text = String(raw ?? '').trim();
  if (!text || text.includes('*')) {
    throw Object.assign(new Error(`Invalid ${fieldName}: wildcard or empty origin is forbidden ("${text}").`), { code: 'INVALID_GRANT_SCOPE' });
  }
  let u;
  try {
    u = new URL(text);
  } catch {
    throw Object.assign(new Error(`Invalid ${fieldName}: must be a valid http(s) origin ("${text}").`), { code: 'INVALID_GRANT_SCOPE' });
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) {
    throw Object.assign(new Error(`Invalid ${fieldName}: only credential-free http(s) origins are allowed.`), { code: 'INVALID_GRANT_SCOPE' });
  }
  return u.origin;
}

function parseExactPathname(raw, fieldName) {
  const text = String(raw ?? '').trim();
  if (!text || !text.startsWith('/') || text.includes('*')) {
    throw Object.assign(new Error(`Invalid ${fieldName}: must be an exact pathname starting with "/" without wildcards ("${text}").`), { code: 'INVALID_GRANT_SCOPE' });
  }
  return text.slice(0, 512);
}

function clampGrantCount(raw, defaultVal = 1, maxVal = 5) {
  if (raw === undefined || raw === null) return defaultVal;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > maxVal) {
    throw Object.assign(new Error(`Invalid maxCount: must be an integer between 1 and ${maxVal}.`), { code: 'INVALID_GRANT_SCOPE' });
  }
  return n;
}

/**
 * 规范化并严格校验点位授权范围（Fail-Closed：严禁通配符、严禁无限次放行）。
 */
export function normalizeGrantScope(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw Object.assign(new Error('grantScope must be a plain object.'), { code: 'INVALID_GRANT_SCOPE' });
  }
  const allowedWrites = [];
  if (Array.isArray(raw.allowedWrites)) {
    if (raw.allowedWrites.length > 10) {
      throw Object.assign(new Error('grantScope.allowedWrites supports at most 10 exact endpoints.'), { code: 'INVALID_GRANT_SCOPE' });
    }
    for (const item of raw.allowedWrites) {
      if (!item || typeof item !== 'object') {
        throw Object.assign(new Error('Invalid entry in grantScope.allowedWrites.'), { code: 'INVALID_GRANT_SCOPE' });
      }
      const method = String(item.method || '').trim().toUpperCase();
      if (!ALLOWED_WRITE_METHODS.has(method)) {
        throw Object.assign(new Error(`Invalid allowedWrites method "${item.method}".`), { code: 'INVALID_GRANT_SCOPE' });
      }
      const origin = parseExactHttpOrigin(item.origin, 'allowedWrites.origin');
      const pathname = parseExactPathname(item.pathname, 'allowedWrites.pathname');
      const operationName = typeof item.operationName === 'string' ? item.operationName.trim().slice(0, 80) : '';
      const classification = typeof item.classification === 'string' ? item.classification.trim().slice(0, 40) : '';
      const bodyKeys = Array.isArray(item.bodyKeys)
        ? [...new Set(item.bodyKeys.map(k => String(k || '').trim()).filter(Boolean))].sort().slice(0, 40)
        : [];
      const businessValueDigest = typeof item.businessValueDigest === 'string' && item.businessValueDigest.trim()
        ? item.businessValueDigest.trim().slice(0, 64)
        : '';
      const maxCount = clampGrantCount(item.maxCount, 1, 5);
      allowedWrites.push({
        method,
        origin,
        pathname,
        ...(operationName ? { operationName } : {}),
        ...(classification ? { classification } : {}),
        bodyKeys,
        ...(businessValueDigest ? { businessValueDigest } : {}),
        maxCount,
      });
    }
  }
  const allowedActions = [];
  if (Array.isArray(raw.allowedActions)) {
    if (raw.allowedActions.length > 10) {
      throw Object.assign(new Error('grantScope.allowedActions supports at most 10 exact action points.'), { code: 'INVALID_GRANT_SCOPE' });
    }
    for (const item of raw.allowedActions) {
      if (!item || typeof item !== 'object') {
        throw Object.assign(new Error('Invalid entry in grantScope.allowedActions.'), { code: 'INVALID_GRANT_SCOPE' });
      }
      const op = String(item.op || '').trim().toLowerCase();
      if (!ALLOWED_ACTION_OPS.has(op)) {
        throw Object.assign(new Error(`Invalid allowedActions op "${item.op}".`), { code: 'INVALID_GRANT_SCOPE' });
      }
      const origin = parseExactHttpOrigin(item.origin, 'allowedActions.origin');
      const pathname = item.pathname ? parseExactPathname(item.pathname, 'allowedActions.pathname') : '';
      const selector = typeof item.selector === 'string' ? item.selector.trim().slice(0, 300) : '';
      const label = typeof item.label === 'string' ? item.label.replace(/\s+/g, ' ').trim().slice(0, 160) : '';
      if (!selector && !label) {
        throw Object.assign(new Error('allowedActions entry must anchor at least selector or label.'), { code: 'INVALID_GRANT_SCOPE' });
      }
      const ruleId = typeof item.ruleId === 'string' ? item.ruleId.trim().slice(0, 120) : '';
      const maxCount = clampGrantCount(item.maxCount, 1, 5);
      allowedActions.push({
        op,
        origin,
        ...(pathname ? { pathname } : {}),
        ...(selector ? { selector } : {}),
        ...(label ? { label } : {}),
        ...(ruleId ? { ruleId } : {}),
        maxCount,
      });
    }
  }
  const allowExtraOrigins = Array.isArray(raw.allowExtraOrigins)
    ? [...new Set(raw.allowExtraOrigins.slice(0, 6).map(o => parseExactHttpOrigin(o, 'allowExtraOrigins')))]
    : [];
  const allowDownloadRedirectOrigins = Array.isArray(raw.allowDownloadRedirectOrigins)
    ? [...new Set(raw.allowDownloadRedirectOrigins.slice(0, 6).map(o => parseExactHttpOrigin(o, 'allowDownloadRedirectOrigins')))]
    : [];
  let allowWsMutations = 0;
  if (raw.allowWsMutations !== undefined && raw.allowWsMutations !== null) {
    const n = Number(raw.allowWsMutations);
    if (!Number.isInteger(n) || n < 0 || n > 5) {
      throw Object.assign(new Error('grantScope.allowWsMutations must be an integer between 0 and 5.'), { code: 'INVALID_GRANT_SCOPE' });
    }
    allowWsMutations = n;
  }
  const approvedRuleId = typeof raw.approvedRuleId === 'string' && raw.approvedRuleId.trim()
    ? raw.approvedRuleId.trim().slice(0, 120)
    : '';
  const hasAny = allowedWrites.length > 0
    || allowedActions.length > 0
    || allowExtraOrigins.length > 0
    || allowDownloadRedirectOrigins.length > 0
    || allowWsMutations > 0
    || Boolean(approvedRuleId);
  if (!hasAny) return null;
  return {
    version: 1,
    ...(allowedWrites.length > 0 ? { allowedWrites } : {}),
    ...(allowedActions.length > 0 ? { allowedActions } : {}),
    ...(allowExtraOrigins.length > 0 ? { allowExtraOrigins } : {}),
    ...(allowDownloadRedirectOrigins.length > 0 ? { allowDownloadRedirectOrigins } : {}),
    ...(allowWsMutations > 0 ? { allowWsMutations } : {}),
    ...(approvedRuleId ? { approvedRuleId } : {}),
  };
}

/**
 * 将点位授权范围渲染为简洁可读的中文摘要，供 Elicitation 确认框与人类 CLI 审批审阅。
 */
export function buildGrantScopeSummary(grantScope) {
  if (!grantScope || typeof grantScope !== 'object') return '';
  const lines = [];
  if (Array.isArray(grantScope.allowedWrites)) {
    for (const w of grantScope.allowedWrites) {
      const keys = Array.isArray(w.bodyKeys) && w.bodyKeys.length > 0 ? ` keys=[${w.bodyKeys.join(',')}]` : '';
      const opPart = w.operationName ? `#${w.operationName}` : '';
      const digestPart = w.businessValueDigest ? ` digest=${w.businessValueDigest.slice(0, 14)}` : '';
      lines.push(`写接口: ${w.method} ${w.origin}${w.pathname}${opPart}${keys}${digestPart} (限 ${w.maxCount ?? 1} 次)`);
    }
  }
  if (Array.isArray(grantScope.allowedActions)) {
    for (const a of grantScope.allowedActions) {
      const target = [a.label ? `"${a.label}"` : '', a.selector ? `[${a.selector}]` : ''].filter(Boolean).join(' ');
      lines.push(`交互点位: ${a.op} ${target} @ ${a.origin}${a.pathname || ''} (限 ${a.maxCount ?? 1} 次)`);
    }
  }
  if (Array.isArray(grantScope.allowExtraOrigins) && grantScope.allowExtraOrigins.length > 0) {
    lines.push(`单次跨源放行: ${grantScope.allowExtraOrigins.join(', ')}`);
  }
  if (Array.isArray(grantScope.allowDownloadRedirectOrigins) && grantScope.allowDownloadRedirectOrigins.length > 0) {
    lines.push(`单次下载重定向放行: ${grantScope.allowDownloadRedirectOrigins.join(', ')}`);
  }
  if (Number(grantScope.allowWsMutations) > 0) {
    lines.push(`WebSocket 出站写帧: 限 ${grantScope.allowWsMutations} 条`);
  }
  if (grantScope.approvedRuleId) {
    lines.push(`已核准规则点位: ${grantScope.approvedRuleId} (限 1 次)`);
  }
  return lines.join('\n');
}

/**
 * 计算待执行动作的确定性绑定指纹，防止审批票据被复用或篡改执行其他目标。
 */
export function computeActionFingerprint({ domain = '', target = '', text = '', steps, goal = '' } = {}) {
  const canonical = JSON.stringify({
    domain: String(domain || ''),
    target: String(target || ''),
    ...(steps !== undefined ? { steps } : {}),
    ...(goal ? { goal: String(goal) } : {}),
    ...(text && !goal && steps === undefined ? { text: String(text) } : {}),
  });
  return `act_${createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16)}`;
}

/**
 * 从脱敏 Trace 事件流中提炼可确定性回放的 Recipe 步骤（支持 browser / desktop）。
 * 保留数组返回口径向后兼容；完整产物（含 paramsSchema / assertions / warnings）请使用 compileRecipeArtifactFromTraceEvents。
 */
export function compileRecipeFromTraceEvents(events, { domain = 'desktop' } = {}) {
  return compileRecipeArtifactFromTraceEvents(events, { domain }).steps;
}

export function openStateKernel({ dbPath = resolveStateDbPath(), env } = {}) {
  const resolvedPath = env ? resolveStateDbPath(env) : dbPath;
  const { db, recoveredFromCorruption } = openSqliteSafely(resolvedPath);

  function runInTransaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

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
    return runInTransaction(() => {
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
    });
  }

  function transitionOperation(operationId, { state, effect, traceId = '', lateReply = null }) {
    return runInTransaction(() => {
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
    });
  }

  function upsertOperation({ operationId, domain, target = '', bindingHash = '', state, effect, traceId = '', lateReply = null }) {
    return runInTransaction(() => {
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
    });
  }

  function getOperation(operationId) {
    const row = stmtGetOp.get(operationId);
    return row ? formatOp(row) : null;
  }

  function operationsForTrace(traceId) {
    if (!traceId) return [];
    // Two hits suffice to reject ambiguous lookups. This query never changes ledger state.
    return db.prepare('SELECT * FROM operations WHERE trace_id = ? LIMIT 2').all(traceId).map(formatOp);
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
    INSERT INTO approvals(approval_id, operation_id, kind, action_summary, snapshot_hash, screenshot_path, grant_scope_json, status, decision, expires_at, created_at, decided_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', '', ?, ?, NULL)
  `);
  const stmtDecideApr = db.prepare(`
    UPDATE approvals SET status = ?, decision = ?, decided_at = ? WHERE approval_id = ? AND status = 'pending'
  `);
  const stmtConsumeApr = db.prepare(`
    UPDATE approvals SET status = 'consumed', decided_at = COALESCE(decided_at, ?) WHERE approval_id = ? AND status = 'approved'
  `);
  const stmtRevokeApr = db.prepare(`
    UPDATE approvals SET status = 'revoked', decision = 'revoked', decided_at = ? WHERE approval_id = ? AND status = 'approved'
  `);

  function getApprovalPolicyMode(overrideEnv = env) {
    const envMode = String(overrideEnv?.AAP_APPROVAL_POLICY_MODE || overrideEnv?.AAP_APPROVAL_MODE || '').trim().toLowerCase();
    if (envMode === 'strict' || envMode === 'standard' || envMode === 'relaxed') return envMode;
    const row = db.prepare('SELECT value_json FROM kv_meta WHERE key = ?').get('approval_policy_mode');
    if (row) {
      try {
        const parsed = JSON.parse(row.value_json);
        if (parsed === 'strict' || parsed === 'standard' || parsed === 'relaxed') return parsed;
      } catch {}
    }
    return 'standard';
  }

  function setApprovalPolicyMode(mode) {
    if (mode !== 'relaxed' && mode !== 'standard' && mode !== 'strict') {
      throw Object.assign(new Error(`Invalid approval policy mode: "${mode}". Use "relaxed", "standard", or "strict".`), { code: 'INVALID_POLICY_MODE' });
    }
    db.prepare(`
      INSERT INTO kv_meta(key, value_json, updated_at) VALUES ('approval_policy_mode', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
    `).run(JSON.stringify(mode), Date.now());
    return mode;
  }

  function issueApproval({
    operationId,
    kind = 'sensitive_action',
    actionSummary,
    snapshotHash = '',
    actionHash = '',
    screenshotPath = '',
    grantScope = null,
    riskLevel = '',
    requireHumanChannel = false,
    ttlMs = 15 * 60_000,
  }) {
    const approvalId = `apr_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const now = Date.now();
    const effectiveHash = snapshotHash || actionHash || '';
    const effectiveKind = (requireHumanChannel || riskLevel === 'critical') && !String(kind).includes(':human')
      ? `${kind}:human`
      : String(kind);
    const normalizedScope = grantScope ? normalizeGrantScope(grantScope) : null;
    const scopeJson = normalizedScope ? JSON.stringify(normalizedScope) : '{}';
    stmtInsertApr.run(approvalId, operationId, effectiveKind, String(actionSummary || '').slice(0, 300), effectiveHash, screenshotPath, scopeJson, now + Math.max(5_000, ttlMs), now);
    return formatApproval(stmtGetApr.get(approvalId));
  }

  function getApproval(approvalId) {
    const row = stmtGetApr.get(approvalId);
    return row ? formatApproval(row) : null;
  }

  function getLatestApprovalForOperation(operationId, kindPrefix = '') {
    if (!operationId) return null;
    // 同毫秒签发的票据以 rowid（插入顺序）破平局，保证"最新票据"不受 SQLite 平局排序影响。
    const row = kindPrefix
      ? db.prepare('SELECT * FROM approvals WHERE operation_id = ? AND kind LIKE ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(operationId, `${kindPrefix}%`)
      : db.prepare('SELECT * FROM approvals WHERE operation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(operationId);
    return row ? formatApproval(row) : null;
  }

  function listApprovals({ status, limit = 30 } = {}) {
    const rows = status
      ? db.prepare('SELECT * FROM approvals WHERE status = ? ORDER BY created_at DESC LIMIT ?').all(status, limit)
      : db.prepare('SELECT * FROM approvals ORDER BY created_at DESC LIMIT ?').all(limit);
    return rows.map(formatApproval);
  }

  function decideApproval(approvalId, decision, { nowMs = Date.now(), actor = 'agent', env: overrideEnv } = {}) {
    return runInTransaction(() => {
      const row = stmtGetApr.get(approvalId);
      if (!row) return { ok: false, code: 'APPROVAL_NOT_FOUND' };
      if (row.status !== 'pending') {
        return { ok: false, code: 'APPROVAL_ALREADY_DECIDED', approval: formatApproval(row) };
      }
      if (nowMs > row.expires_at) {
        db.prepare("UPDATE approvals SET status = 'expired' WHERE approval_id = ? AND status = 'pending'").run(approvalId);
        return { ok: false, code: 'APPROVAL_EXPIRED', approval: formatApproval(stmtGetApr.get(approvalId)) };
      }
      const isApproving = decision === 'approve_once' || decision === 'completed_by_human';
      const mode = getApprovalPolicyMode(overrideEnv ?? env ?? process.env);
      const requiresHuman = String(row.kind || '').includes(':human') || mode === 'strict';
      if (isApproving && requiresHuman && actor === 'agent') {
        return {
          ok: false,
          code: 'HUMAN_CHANNEL_REQUIRED',
          message: `Approval ${approvalId} requires human confirmation via host MCP elicitation or local CLI ("aap recipe approve ${approvalId}"). Self-approval by the agent is blocked to prevent prompt injection.`,
          approval: formatApproval(row),
        };
      }
      const nextStatus = isApproving ? 'approved' : 'rejected';
      const res = stmtDecideApr.run(nextStatus, decision, nowMs, approvalId);
      if (res.changes !== 1) {
        return { ok: false, code: 'APPROVAL_ALREADY_DECIDED', approval: formatApproval(stmtGetApr.get(approvalId)) };
      }
      return { ok: true, actor, approval: formatApproval(stmtGetApr.get(approvalId)) };
    });
  }

  function verifyAndConsumeApproval({ operationId, approvalId, currentSnapshotHash = '', expectedActionHash = '', nowMs = Date.now() }) {
    return runInTransaction(() => {
      const row = stmtGetApr.get(approvalId);
      if (!row || row.operation_id !== operationId) return { ok: false, code: 'APPROVAL_NOT_FOUND' };
      if (nowMs > row.expires_at) return { ok: false, code: 'APPROVAL_EXPIRED' };
      if (row.status !== 'approved') return { ok: false, code: `APPROVAL_NOT_APPROVED:${row.status}`, approval: formatApproval(row) };
      const candidateHash = currentSnapshotHash || expectedActionHash || '';
      if (row.snapshot_hash && (!candidateHash || row.snapshot_hash !== candidateHash)) {
        return { ok: false, code: 'TARGET_SNAPSHOT_DRIFTED', approval: formatApproval(row) };
      }
      const res = stmtConsumeApr.run(nowMs, approvalId);
      if (res.changes !== 1) return { ok: false, code: 'APPROVAL_ALREADY_CONSUMED' };
      return { ok: true, approval: formatApproval(stmtGetApr.get(approvalId)) };
    });
  }

  /**
   * 撤销一张已批准但尚未核销的票据（限时限次生命周期的逆向出口）：
   * - 仅 `approved` 可撤销；`pending` 请用 decideApproval(reject)，终态（rejected/expired/revoked）不可再撤销；
   * - `consumed` 票据副作用已发生，返回 APPROVAL_ALREADY_CONSUMED，绝不回滚为可消费状态；
   * - 撤销只收窄权限，不放宽权限，因此不区分 actor（代理撤销不构成提权）；
   * - 不增加列、不增加表，历史 aap.db 无需迁移。
   */
  function revokeApproval(approvalId, { nowMs = Date.now(), actor = 'agent' } = {}) {
    return runInTransaction(() => {
      const row = stmtGetApr.get(approvalId);
      if (!row) return { ok: false, code: 'APPROVAL_NOT_FOUND' };
      if (row.status === 'consumed') return { ok: false, code: 'APPROVAL_ALREADY_CONSUMED', approval: formatApproval(row) };
      if (row.status !== 'approved') return { ok: false, code: `APPROVAL_NOT_REVOCABLE:${row.status}`, approval: formatApproval(row) };
      const res = stmtRevokeApr.run(nowMs, approvalId);
      if (res.changes !== 1) {
        // 更新未命中时重读实际状态，按真实状态返回错误码（不假定是 revoked）。
        const current = stmtGetApr.get(approvalId);
        if (!current) return { ok: false, code: 'APPROVAL_NOT_FOUND' };
        const code = current.status === 'consumed' ? 'APPROVAL_ALREADY_CONSUMED' : `APPROVAL_NOT_REVOCABLE:${current.status}`;
        return { ok: false, code, approval: formatApproval(current) };
      }
      return { ok: true, actor, approval: formatApproval(stmtGetApr.get(approvalId)) };
    });
  }

  function formatApproval(row) {
    let grantScope = null;
    if (typeof row.grant_scope_json === 'string' && row.grant_scope_json.trim() && row.grant_scope_json.trim() !== '{}') {
      try {
        const parsed = JSON.parse(row.grant_scope_json);
        if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) {
          grantScope = parsed;
        }
      } catch {}
    }
    const grantScopeSummary = grantScope ? buildGrantScopeSummary(grantScope) : '';
    return {
      approvalId: row.approval_id,
      operationId: row.operation_id,
      kind: row.kind,
      actionSummary: row.action_summary,
      snapshotHash: row.snapshot_hash,
      screenshotPath: row.screenshot_path,
      ...(grantScope ? { grantScope, grantScopeSummary } : {}),
      status: row.status,
      decision: row.decision,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      decidedAt: row.decided_at,
    };
  }

  // 3. Recipes (Deterministic JIT Execution Compiler Cache)
  const stmtGetRecipe = db.prepare('SELECT * FROM recipes WHERE name = ?');
  const stmtListRecipes = db.prepare('SELECT * FROM recipes ORDER BY updated_at DESC');
  const stmtFindBySkeleton = db.prepare('SELECT * FROM recipes WHERE domain = ? AND skeleton_hash = ? ORDER BY archived ASC, updated_at DESC');
  const stmtSaveRecipe = db.prepare(`
    INSERT INTO recipes(
      name, domain, description, params_schema_json, steps_json, assertions_json,
      version, success_count, failure_streak, disabled,
      origin, skeleton_hash, recent_outcomes_json, last_used_at, archived,
      created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, 1, 0, 0, 0, ?, ?, '[]', ?, 0, ?, ?)
    ON CONFLICT(name) DO UPDATE SET
      domain = excluded.domain,
      description = excluded.description,
      params_schema_json = excluded.params_schema_json,
      steps_json = excluded.steps_json,
      assertions_json = excluded.assertions_json,
      version = recipes.version + 1,
      failure_streak = 0,
      disabled = 0,
      origin = excluded.origin,
      skeleton_hash = excluded.skeleton_hash,
      recent_outcomes_json = '[]',
      last_used_at = excluded.last_used_at,
      archived = 0,
      updated_at = excluded.updated_at
  `);

  function mergeAssertionLists(existing, incoming) {
    const merged = [];
    const seen = new Set();
    for (const item of [...(Array.isArray(existing) ? existing : []), ...(Array.isArray(incoming) ? incoming : [])]) {
      const key = JSON.stringify(item);
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(item);
      }
    }
    return merged;
  }

  function saveRecipe({
    name,
    domain,
    description = '',
    paramsSchema = {},
    steps,
    assertions = [],
    origin: explicitOrigin = '',
    mergeSimilar = false,
    nowMs = Date.now(),
  }) {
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
    const { origin, skeletonHash } = computeRecipeSkeleton(domain, steps, { origin: explicitOrigin });
    return runInTransaction(() => {
      const similarRows = skeletonHash
        ? stmtFindBySkeleton.all(domain, skeletonHash).filter(r => r.name !== cleanName)
        : [];

      let targetName = cleanName;
      let effectiveDescription = String(description).slice(0, 300);
      let effectiveParamsSchema = paramsSchema;
      let effectiveAssertions = Array.isArray(assertions) ? assertions : [];
      let mergedInto = null;

      if (mergeSimilar && !stmtGetRecipe.get(cleanName) && similarRows.length > 0) {
        const primary = similarRows[0];
        targetName = primary.name;
        mergedInto = primary.name;
        if (!effectiveDescription) effectiveDescription = primary.description || '';
        const prevSchema = JSON.parse(primary.params_schema_json || '{}');
        effectiveParamsSchema = {
          ...prevSchema,
          ...(paramsSchema || {}),
          properties: {
            ...(prevSchema?.properties || {}),
            ...(paramsSchema?.properties || {}),
          },
        };
        effectiveAssertions = mergeAssertionLists(JSON.parse(primary.assertions_json || '[]'), effectiveAssertions);
      }

      const { paramsSchema: mergedSchema } = extractRecipePlaceholders(steps, effectiveParamsSchema);
      stmtSaveRecipe.run(
        targetName,
        domain,
        effectiveDescription,
        JSON.stringify(mergedSchema),
        JSON.stringify(steps),
        JSON.stringify(effectiveAssertions),
        origin,
        skeletonHash,
        nowMs,
        nowMs,
        nowMs,
      );
      const saved = formatRecipe(stmtGetRecipe.get(targetName), { nowMs });
      return {
        ...saved,
        ...(mergedInto ? { mergedInto } : {}),
        ...(!mergedInto && similarRows.length > 0 ? { similarRecipes: similarRows.slice(0, 5).map(r => r.name) } : {}),
      };
    });
  }

  function getRecipe(name, { nowMs = Date.now() } = {}) {
    const row = stmtGetRecipe.get(name);
    return row ? formatRecipe(row, { nowMs }) : null;
  }

  function normalizeOriginFilter(raw) {
    const text = String(raw || '').trim();
    if (!text) return '';
    if (/^https?:\/\//i.test(text)) {
      try { return new URL(text).origin.toLowerCase(); } catch {}
    }
    return text.toLowerCase();
  }

  function listRecipes({
    domain,
    origin,
    query,
    includeDisabled = true,
    includeArchived = false,
    limit,
    nowMs = Date.now(),
  } = {}) {
    const originNeedle = normalizeOriginFilter(origin);
    const queryNeedle = String(query || '').trim().toLowerCase();
    let list = stmtListRecipes.all()
      .map(row => formatRecipe(row, { nowMs }))
      .filter(r => {
        if (domain && r.domain !== domain) return false;
        if (!includeDisabled && r.disabled) return false;
        if (!includeArchived && r.archived) return false;
        if (originNeedle) {
          const recOrigin = String(r.origin || '').toLowerCase();
          if (!recOrigin || (recOrigin !== originNeedle && !recOrigin.includes(originNeedle))) return false;
        }
        if (queryNeedle) {
          const hay = `${r.name} ${r.description} ${r.origin}`.toLowerCase();
          if (!hay.includes(queryNeedle)) return false;
        }
        return true;
      });
    list.sort((a, b) => (
      Number(a.archived) - Number(b.archived)
      || Number(a.disabled) - Number(b.disabled)
      || (b.healthScore - a.healthScore)
      || ((b.lastUsedAt || b.updatedAt) - (a.lastUsedAt || a.updatedAt))
    ));
    if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) {
      list = list.slice(0, Math.floor(limit));
    }
    return list;
  }

  function deleteRecipe(name) {
    const res = db.prepare('DELETE FROM recipes WHERE name = ?').run(name);
    return res.changes > 0;
  }

  function recordRecipeOutcome(name, ok, { nowMs = Date.now() } = {}) {
    return runInTransaction(() => {
      const row = stmtGetRecipe.get(name);
      if (!row) return null;
      let recent = [];
      try {
        const parsed = JSON.parse(row.recent_outcomes_json || '[]');
        if (Array.isArray(parsed)) recent = parsed.filter(v => v === 0 || v === 1);
      } catch {}
      recent.push(ok ? 1 : 0);
      if (recent.length > RECIPE_RECENT_WINDOW_SIZE) {
        recent = recent.slice(-RECIPE_RECENT_WINDOW_SIZE);
      }
      const recentJson = JSON.stringify(recent);
      if (ok) {
        db.prepare(
          'UPDATE recipes SET success_count = success_count + 1, failure_streak = 0, disabled = 0, archived = 0, recent_outcomes_json = ?, last_used_at = ?, updated_at = ? WHERE name = ?',
        ).run(recentJson, nowMs, nowMs, name);
      } else {
        const nextStreak = row.failure_streak + 1;
        const nextDisabled = nextStreak >= RECIPE_CIRCUIT_BREAKER_THRESHOLD ? 1 : row.disabled;
        db.prepare(
          'UPDATE recipes SET failure_streak = ?, disabled = ?, recent_outcomes_json = ?, last_used_at = ?, updated_at = ? WHERE name = ?',
        ).run(nextStreak, nextDisabled, recentJson, nowMs, nowMs, name);
      }
      return formatRecipe(stmtGetRecipe.get(name), { nowMs });
    });
  }

  /**
   * Recipe JIT 生命周期新陈代谢与防膨胀 GC：
   * - 熔断超过 deleteDisabledAfterDays 未修复 → 自动清理；
   * - 归档超过 deleteArchivedAfterDays 未复活 → 自动清理；
   * - 超过 archiveAfterDays 未命中 → 降入 archived 冷层（零主 Agent 上下文税）；
   * - 超过单域/全局活跃容量硬顶 → 按健康分与新鲜度淘汰尾部入冷层。
   */
  function pruneRecipes({
    archiveAfterDays = RECIPE_DEFAULT_ARCHIVE_DAYS,
    deleteDisabledAfterDays = RECIPE_DEFAULT_DELETE_DISABLED_DAYS,
    deleteArchivedAfterDays = RECIPE_DEFAULT_DELETE_ARCHIVED_DAYS,
    maxActivePerOrigin = RECIPE_DEFAULT_MAX_ACTIVE_PER_ORIGIN,
    maxTotalActive = RECIPE_DEFAULT_MAX_TOTAL_ACTIVE,
    nowMs = Date.now(),
    dryRun = false,
  } = {}) {
    const execute = () => {
      const rows = stmtListRecipes.all();
      const archiveCutoff = nowMs - Math.max(1, archiveAfterDays) * 86_400_000;
      const disabledCutoff = nowMs - Math.max(1, deleteDisabledAfterDays) * 86_400_000;
      const archivedCutoff = nowMs - Math.max(1, deleteArchivedAfterDays) * 86_400_000;

      const toDelete = [];
      const toArchive = new Set();
      const remainingActive = [];

      for (const row of rows) {
        const rec = formatRecipe(row, { nowMs, archiveAfterDays });
        const touchedAt = rec.lastUsedAt || rec.updatedAt || rec.createdAt || 0;
        if (rec.disabled && touchedAt > 0 && touchedAt < disabledCutoff) {
          toDelete.push({ name: rec.name, reason: 'disabled_expired' });
          continue;
        }
        if (rec.archived && touchedAt > 0 && touchedAt < archivedCutoff) {
          toDelete.push({ name: rec.name, reason: 'archived_expired' });
          continue;
        }
        if (!rec.archived && !rec.disabled && touchedAt > 0 && touchedAt < archiveCutoff) {
          toArchive.add(rec.name);
          continue;
        }
        if (!rec.archived && !rec.disabled) {
          remainingActive.push(rec);
        }
      }

      // 单域活跃硬顶淘汰
      const byOrigin = new Map();
      for (const rec of remainingActive) {
        const key = `${rec.domain}::${rec.origin || '_global'}`;
        const bucket = byOrigin.get(key) ?? [];
        bucket.push(rec);
        byOrigin.set(key, bucket);
      }
      const afterOriginCap = [];
      for (const bucket of byOrigin.values()) {
        bucket.sort((a, b) => (b.healthScore - a.healthScore) || ((b.lastUsedAt || b.updatedAt) - (a.lastUsedAt || a.updatedAt)));
        bucket.forEach((rec, idx) => {
          if (idx >= maxActivePerOrigin) toArchive.add(rec.name);
          else afterOriginCap.push(rec);
        });
      }

      // 全局活跃硬顶淘汰
      afterOriginCap.sort((a, b) => (b.healthScore - a.healthScore) || ((b.lastUsedAt || b.updatedAt) - (a.lastUsedAt || a.updatedAt)));
      if (afterOriginCap.length > maxTotalActive) {
        for (const rec of afterOriginCap.slice(maxTotalActive)) {
          toArchive.add(rec.name);
        }
      }

      if (!dryRun) {
        const stmtDel = db.prepare('DELETE FROM recipes WHERE name = ?');
        const stmtArch = db.prepare('UPDATE recipes SET archived = 1, updated_at = ? WHERE name = ?');
        for (const item of toDelete) stmtDel.run(item.name);
        for (const name of toArchive) stmtArch.run(nowMs, name);
      }

      const finalRows = dryRun ? rows : stmtListRecipes.all();
      const deletedNames = new Set(toDelete.map(d => d.name));
      let activeCount = 0;
      let archivedCount = 0;
      let disabledCount = 0;
      for (const row of finalRows) {
        if (dryRun && deletedNames.has(row.name)) continue;
        const isArch = Boolean(row.archived) || (dryRun && toArchive.has(row.name));
        const isDis = Boolean(row.disabled);
        if (isDis) disabledCount += 1;
        else if (isArch) archivedCount += 1;
        else activeCount += 1;
      }

      return {
        dryRun: Boolean(dryRun),
        archived: [...toArchive],
        deleted: toDelete,
        activeCount,
        archivedCount,
        disabledCount,
        totalCount: activeCount + archivedCount + disabledCount,
      };
    };
    return dryRun ? execute() : runInTransaction(execute);
  }

  function formatRecipe(row, { nowMs = Date.now(), archiveAfterDays = RECIPE_DEFAULT_ARCHIVE_DAYS } = {}) {
    const steps = JSON.parse(row.steps_json || '[]');
    const assertions = JSON.parse(row.assertions_json || '[]');
    const storedSchema = JSON.parse(row.params_schema_json || '{}');
    const { requiredParams, paramsSchema } = extractRecipePlaceholders(steps, storedSchema);
    const derived = (!row.origin || !row.skeleton_hash)
      ? computeRecipeSkeleton(row.domain, steps, { origin: row.origin || '' })
      : null;
    const origin = row.origin || derived?.origin || '';
    const skeletonHash = row.skeleton_hash || derived?.skeletonHash || '';
    let recentOutcomes = [];
    try {
      const parsed = JSON.parse(row.recent_outcomes_json || '[]');
      if (Array.isArray(parsed)) recentOutcomes = parsed.filter(v => v === 0 || v === 1);
    } catch {}
    const recentSuccessRate = recentOutcomes.length > 0
      ? Math.round((recentOutcomes.reduce((s, v) => s + v, 0) / recentOutcomes.length) * 1000) / 10
      : (row.disabled ? 0 : (row.failure_streak > 0 ? Math.max(0, 100 - row.failure_streak * 30) : 100));
    const lastUsedAt = Number(row.last_used_at || 0) || Number(row.updated_at || 0) || Number(row.created_at || 0);
    const ageDays = lastUsedAt > 0 ? Math.max(0, (nowMs - lastUsedAt) / 86_400_000) : 0;
    const stale = ageDays >= archiveAfterDays;
    const quality = assessRecipeQuality({ domain: row.domain, steps, assertions });
    // 综合健康分（0-100）：滑窗成功率占主导，叠加熔断惩罚、质量底分与新鲜度衰减
    const freshnessPenalty = Math.min(20, Math.floor(ageDays / 7) * 4);
    const baseHealth = row.disabled
      ? 0
      : Math.round(recentSuccessRate * 0.7 + quality.score * 0.3 - freshnessPenalty - (row.archived ? 15 : 0));
    const healthScore = Math.max(0, Math.min(100, baseHealth));

    return {
      name: row.name,
      domain: row.domain,
      origin,
      skeletonHash,
      description: row.description,
      requiredParams,
      paramsSchema,
      steps,
      assertions,
      version: row.version,
      successCount: row.success_count,
      failureStreak: row.failure_streak,
      recentOutcomes,
      recentSuccessRate,
      qualityScore: quality.score,
      healthScore,
      disabled: Boolean(row.disabled),
      archived: Boolean(row.archived),
      stale,
      lastUsedAt,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  // 4. Policy Rules (Declarative Zero-Exec Guardrails)
  function listPolicyRules({ domain, includeDisabled = false } = {}) {
    const sql = includeDisabled
      ? 'SELECT * FROM policy_rules ORDER BY rule_id'
      : 'SELECT * FROM policy_rules WHERE enabled = 1 ORDER BY rule_id';
    return db.prepare(sql).all()
      .filter(r => !domain || r.domain === 'all' || r.domain === domain)
      .map(r => ({
        ruleId: r.rule_id,
        domain: r.domain,
        matchPattern: r.match_pattern,
        action: r.action,
        riskLevel: r.risk_level,
        description: r.description,
        enabled: Boolean(r.enabled),
      }));
  }

  function upsertPolicyRule({ ruleId, domain = 'all', matchPattern, action = 'require_approval', riskLevel = 'high', description = '', enabled = true }) {
    const cleanRuleId = String(ruleId || '').trim();
    if (!cleanRuleId || cleanRuleId.length > 120) {
      throw Object.assign(new Error('Invalid policy ruleId: must be a non-empty string (<= 120 chars).'), { code: 'INVALID_POLICY_RULE' });
    }
    if (!ALLOWED_POLICY_DOMAINS.has(domain)) {
      throw Object.assign(new Error(`Invalid policy domain "${domain}". Use all, browser, or desktop.`), { code: 'INVALID_POLICY_RULE' });
    }
    if (!ALLOWED_POLICY_ACTIONS.has(action)) {
      throw Object.assign(new Error(`Invalid policy action "${action}". Use allow, require_approval, require_human_approval, or deny.`), { code: 'INVALID_POLICY_RULE' });
    }
    if (!ALLOWED_POLICY_RISKS.has(riskLevel)) {
      throw Object.assign(new Error(`Invalid policy riskLevel "${riskLevel}". Use low, medium, high, or critical.`), { code: 'INVALID_POLICY_RULE' });
    }
    if (typeof matchPattern !== 'string' || !matchPattern.trim() || matchPattern.length > MAX_POLICY_PATTERN_LEN) {
      throw Object.assign(
        new Error(`Invalid policy matchPattern: must be a non-empty string of length <= ${MAX_POLICY_PATTERN_LEN}.`),
        { code: 'INVALID_POLICY_PATTERN' },
      );
    }
    try {
      new RegExp(matchPattern, 'i');
    } catch (err) {
      throw Object.assign(
        new Error(`Invalid policy matchPattern regex: ${err?.message || err}`),
        { code: 'INVALID_POLICY_PATTERN' },
      );
    }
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
    `).run(cleanRuleId, domain, matchPattern, action, riskLevel, String(description || '').slice(0, 300), enabled ? 1 : 0, Date.now());
  }

  function deletePolicyRule(ruleId) {
    const res = db.prepare('DELETE FROM policy_rules WHERE rule_id = ?').run(String(ruleId || '').trim());
    return res.changes > 0;
  }

  function evaluatePolicy(domain, text) {
    const input = String(text || '');
    if (!input.trim()) return { action: 'allow', matchedRule: null };
    for (const rule of listPolicyRules({ domain })) {
      try {
        const pattern = new RegExp(rule.matchPattern, 'i');
        if (!pattern.test(input)) continue;
        // Only the original built-ins distinguish passive evidence from the requested action.
        const builtin = DEFAULT_POLICIES.some(item => item.rule_id === rule.ruleId
          && item.match_pattern === rule.matchPattern && item.action === rule.action && item.domain === rule.domain);
        const label = builtin && CONTROL_LOOKUP.exec(input.trim())?.[1];
        if (label && rule.matchPattern.split('|').includes(label.toLowerCase())) continue;
        return { action: rule.action, matchedRule: rule };
      } catch {}
    }
    return { action: 'allow', matchedRule: null };
  }

  function sweepStaleLedger({ dryRun = false, staleDispatchMs = 24 * 3600 * 1000, nowMs = Date.now() } = {}) {
    const cutoff = nowMs - Math.max(60_000, Number(staleDispatchMs) || 24 * 3600 * 1000);
    const expiredApprovalRows = db.prepare(
      "SELECT approval_id FROM approvals WHERE status = 'pending' AND expires_at <= ?",
    ).all(nowMs);
    const staleImplicitRows = db.prepare(
      "SELECT operation_id FROM operations WHERE operation_id LIKE 'browser_implicit:%' AND state = 'dispatching' AND updated_at < ?",
    ).all(cutoff);
    if (!dryRun) {
      if (expiredApprovalRows.length > 0) {
        db.prepare(
          "UPDATE approvals SET status = 'expired', decision = CASE WHEN decision = '' THEN 'expired' ELSE decision END, decided_at = COALESCE(decided_at, ?) WHERE status = 'pending' AND expires_at <= ?",
        ).run(nowMs, nowMs);
      }
      if (staleImplicitRows.length > 0) {
        db.prepare(
          "DELETE FROM operations WHERE operation_id LIKE 'browser_implicit:%' AND state = 'dispatching' AND updated_at < ?",
        ).run(cutoff);
      }
    }
    const remainingPendingRow = db.prepare("SELECT COUNT(*) AS cnt FROM approvals WHERE status = 'pending'").get();
    const unresolvedExplicitRow = db.prepare(
      "SELECT COUNT(*) AS cnt FROM operations WHERE operation_id NOT LIKE 'browser_implicit:%' AND state IN ('dispatching', 'unknown', 'cleanup_unverified')",
    ).get();
    return {
      dryRun: Boolean(dryRun),
      expiredApprovals: expiredApprovalRows.map(r => r.approval_id),
      cleanedImplicitDispatching: staleImplicitRows.map(r => r.operation_id),
      pendingApprovalsRemaining: Number(remainingPendingRow?.cnt || 0),
      unresolvedExplicitOperations: Number(unresolvedExplicitRow?.cnt || 0),
    };
  }

  /**
   * Durable monotonic counter kept in kv_meta (no new table/column).
   * Atomic read-increment-write inside one IMMEDIATE transaction so all SDK
   * instances sharing a SQLite file observe the same ordering. Fail-closed:
   * an existing key whose stored value is not a positive safe integer raises
   * MONOTONIC_SEQ_CORRUPT instead of silently resetting to 1.
   */
  function nextMonotonicSeq(key = 'sdk_monotonic_seq') {
    if (typeof key !== 'string' || !key.trim()) {
      throw Object.assign(new Error('nextMonotonicSeq requires a non-empty key.'), { code: 'INVALID_META_KEY' });
    }
    return runInTransaction(() => {
      const row = db.prepare('SELECT value_json FROM kv_meta WHERE key = ?').get(key);
      let current = 0;
      if (row) {
        let parsed;
        try {
          parsed = JSON.parse(row.value_json);
        } catch {
          throw Object.assign(new Error(`Monotonic sequence "${key}" is corrupt (unparseable stored value).`), { code: 'MONOTONIC_SEQ_CORRUPT', key, reason: 'unparseable_value' });
        }
        if (!Number.isSafeInteger(parsed) || parsed <= 0) {
          throw Object.assign(new Error(`Monotonic sequence "${key}" is corrupt (stored value must be a positive safe integer).`), { code: 'MONOTONIC_SEQ_CORRUPT', key, reason: 'invalid_value' });
        }
        current = parsed;
      }
      const next = current + 1;
      if (!Number.isSafeInteger(next)) {
        throw Object.assign(new Error(`Monotonic sequence "${key}" overflowed.`), { code: 'MONOTONIC_SEQ_CORRUPT', key, reason: 'overflow' });
      }
      db.prepare(`
        INSERT INTO kv_meta(key, value_json, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
      `).run(key, JSON.stringify(next), Date.now());
      return next;
    });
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
    operationsForTrace,
    getApprovalPolicyMode,
    setApprovalPolicyMode,
    issueApproval,
    getApproval,
    getLatestApprovalForOperation,
    listApprovals,
    decideApproval,
    revokeApproval,
    verifyAndConsumeApproval,
    saveRecipe,
    getRecipe,
    listRecipes,
    deleteRecipe,
    recordRecipeOutcome,
    pruneRecipes,
    listPolicyRules,
    upsertPolicyRule,
    deletePolicyRule,
    evaluatePolicy,
    sweepStaleLedger,
    inspectHealth,
    nextMonotonicSeq,
    close: () => { try { db.close(); } catch {} },
  };
}

/**
 * 统一跨端高危策略门禁（Browser / Desktop 共享，单一裁决点）：
 * - 命中 policy_rules 时签发绑定 actionHash 的重入审批票据；
 * - 携带 approvalId 重入时校验 actionHash 防篡改并一次性核销；
 * - 严格模式或 critical 规则自动标记 requiresHumanChannel，配合 Elicitation 或本地 CLI 防自批；
 * - 票据绑定 (operationId, actionHash)：换 operationId、换入口载荷或撤销后重入均不得复用同一票据。
 */
export function evaluatePolicyGate({
  domain,
  text,
  target = '',
  goal = '',
  steps,
  operationId,
  approvalId,
  actionSummary,
  kind = 'policy_guard',
  env = process.env,
  dbPath,
  kernel: externalKernel,
} = {}) {
  const kernel = externalKernel ?? openStateKernel({ ...(dbPath ? { dbPath } : {}), env });
  try {
    const policyText = text ?? (steps !== undefined ? JSON.stringify(steps) : goal);
    const policy = kernel.evaluatePolicy(domain, policyText);
    if (policy.action === 'deny') {
      const riskLevel = policy.matchedRule?.riskLevel || 'critical';
      return {
        allowed: false,
        code: 'POLICY_DENIED',
        riskLevel,
        matchedRule: policy.matchedRule,
        message: `Action denied by safety policy (${policy.matchedRule?.ruleId || 'policy'}): ${policy.matchedRule?.description || 'forbidden operation'}.`,
      };
    }
    if (policy.action === 'allow' || !policy.matchedRule) {
      if (approvalId) {
        const opIdForApproval = operationId || '';
        const actionHash = computeActionFingerprint({ domain, target, goal, steps, text: policyText });
        const verified = kernel.verifyAndConsumeApproval({
          operationId: opIdForApproval,
          approvalId,
          expectedActionHash: actionHash,
        });
        if (!verified.ok) {
          return {
            allowed: false,
            code: verified.code,
            operationId: opIdForApproval || undefined,
            approvalId,
            actionHash,
            message: verified.code === 'TARGET_SNAPSHOT_DRIFTED'
              ? `Approval ${approvalId} does not match the current action payload (action fingerprint drifted). Request a fresh approval.`
              : `Approval check failed for ${opIdForApproval || 'operation'} (${verified.code}).`,
          };
        }
        return {
          allowed: true,
          operationId: opIdForApproval,
          approvalId,
          actionHash,
          approvalKind: verified.approval?.kind || '',
          grantScope: verified.approval?.grantScope ?? null,
        };
      }
      if (operationId && typeof kernel.getLatestApprovalForOperation === 'function') {
        const priorTicket = kernel.getLatestApprovalForOperation(operationId);
        const gatedKinds = ['dry_run_guard', 'point_action_guard', 'origin_boundary_guard', 'download_redirect_guard'];
        const priorBaseKind = String(priorTicket?.kind || '').split(':')[0];
        if (priorTicket && gatedKinds.includes(priorBaseKind) && priorTicket.status !== 'consumed') {
          const actionHash = priorTicket.snapshotHash || computeActionFingerprint({ domain, target, goal, steps, text: policyText });
          if (priorTicket.status === 'revoked') {
            return {
              allowed: false,
              code: 'APPROVAL_REVOKED',
              operationId,
              approvalId: priorTicket.approvalId,
              actionHash,
              message: `Approval ${priorTicket.approvalId} (${priorBaseKind}) for operation ${operationId} was revoked before consumption. Request a fresh approval.`,
            };
          }
          if (priorTicket.status === 'rejected') {
            return {
              allowed: false,
              code: 'APPROVAL_REJECTED_BY_USER',
              operationId,
              approvalId: priorTicket.approvalId,
              actionHash,
              message: `Approval ${priorTicket.approvalId} (${priorBaseKind}) for operation ${operationId} was rejected by the user.`,
            };
          }
          if (priorTicket.status === 'expired' || Date.now() > priorTicket.expiresAt) {
            return {
              allowed: false,
              code: 'APPROVAL_EXPIRED',
              operationId,
              approvalId: priorTicket.approvalId,
              actionHash,
              message: `Approval ${priorTicket.approvalId} (${priorBaseKind}) for operation ${operationId} has expired. Request a fresh approval.`,
            };
          }
          const requireHumanChannel = String(priorTicket.kind || '').includes(':human')
            || kernel.getApprovalPolicyMode(env) === 'strict';
          return {
            allowed: false,
            approvalRequired: true,
            operationId,
            approvalId: priorTicket.approvalId,
            actionHash,
            ...(priorTicket.grantScope ? { grantScope: priorTicket.grantScope, grantScopeSummary: priorTicket.grantScopeSummary } : {}),
            riskLevel: 'high',
            requiresHumanChannel: requireHumanChannel,
            message: priorTicket.status === 'approved'
              ? `Operation ${operationId} has an approved ${priorBaseKind} ticket (${priorTicket.approvalId}). Pass approvalId ("${priorTicket.approvalId}") to consume and execute within its authorized point scope.`
              : `Operation ${operationId} has a pending ${priorBaseKind} approval (${priorTicket.approvalId}). Confirm and retry with both operationId ("${operationId}") and approvalId ("${priorTicket.approvalId}").`,
          };
        }
      }
      return { allowed: true };
    }
    if (policy.action !== 'require_approval' && policy.action !== 'require_human_approval') {
      return {
        allowed: false,
        code: 'POLICY_DENIED',
        riskLevel: policy.matchedRule?.riskLevel || 'high',
        matchedRule: policy.matchedRule,
        message: `Action blocked by unsupported safety policy action "${policy.action}".`,
      };
    }
    const opId = operationId || `op_${randomUUID().slice(0, 12)}`;
    const actionHash = computeActionFingerprint({ domain, target, goal, steps, text: policyText });
    const riskLevel = policy.matchedRule?.riskLevel || 'high';
    const policyMode = kernel.getApprovalPolicyMode(env);
    if (policyMode === 'relaxed' && policy.action === 'require_approval' && riskLevel !== 'critical') {
      return { allowed: true, relaxedPolicyBypass: policy.matchedRule?.ruleId || true };
    }
    const requireHumanChannel = policy.action === 'require_human_approval'
      || riskLevel === 'critical'
      || policyMode === 'strict';
    if (approvalId) {
      const verified = kernel.verifyAndConsumeApproval({
        operationId: opId,
        approvalId,
        expectedActionHash: actionHash,
      });
      if (!verified.ok) {
        return {
          allowed: false,
          code: verified.code,
          operationId: opId,
          approvalId,
          actionHash,
          message: verified.code === 'TARGET_SNAPSHOT_DRIFTED'
            ? `Approval ${approvalId} does not match the current action payload (action fingerprint drifted). Request a fresh approval.`
            : `Approval check failed for ${opId} (${verified.code}).`,
        };
      }
      return {
        allowed: true,
        operationId: opId,
        approvalId,
        actionHash,
        approvalKind: verified.approval?.kind || kind,
        grantScope: verified.approval?.grantScope
          ?? (policy.matchedRule?.ruleId ? { version: 1, approvedRuleId: policy.matchedRule.ruleId } : null),
      };
    }
    const summary = actionSummary
      || `${policy.matchedRule?.description || `高危${domain}操作`}: ${String(goal || policyText || domain).slice(0, 180)}`;
    const defaultRuleGrantScope = policy.matchedRule?.ruleId
      ? { approvedRuleId: policy.matchedRule.ruleId }
      : null;
    const ticket = kernel.issueApproval({
      operationId: opId,
      kind,
      actionSummary: summary,
      actionHash,
      grantScope: defaultRuleGrantScope,
      riskLevel,
      requireHumanChannel,
    });
    return {
      allowed: false,
      approvalRequired: true,
      operationId: opId,
      approvalId: ticket.approvalId,
      actionHash,
      ...(ticket.grantScope ? { grantScope: ticket.grantScope, grantScopeSummary: ticket.grantScopeSummary } : {}),
      riskLevel,
      requiresHumanChannel: requireHumanChannel,
      matchedRule: policy.matchedRule,
      message: requireHumanChannel
        ? `Action intercepted by high-risk safety policy. Confirm via host elicitation or run "aap recipe approve ${ticket.approvalId}", then retry with both operationId ("${opId}") and approvalId ("${ticket.approvalId}").`
        : `Action intercepted by safety policy. Ask the user to confirm in chat, then approve via aap_resume and retry with both operationId ("${opId}") and approvalId ("${ticket.approvalId}").`,
    };
  } finally {
    if (!externalKernel) kernel.close();
  }
}
