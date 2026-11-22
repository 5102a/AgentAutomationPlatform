#!/usr/bin/env node
// 零停机滚动升级（Expand-Contract）迁移静态安全门禁。
//
// 只使用 node:* 标准库，零第三方依赖；既可作 CLI（`node scripts/check-migration-safety.mjs`），
// 也可作为纯函数被测试与 `check-harness.mjs` 复用。
//
// 判定对象是迁移 SQL 的**词法掩码视图**：单行注释、块注释（支持 PostgreSQL 的嵌套写法）、
// 单引号常量（含 E'...' 转义串）与美元引号函数体都先替换成空格；双引号标识符替换成
// 等长的中性词元（保留「这里是一个标识符」的位置信息）。换行与字符偏移保持一致。这样：
// - 注释或字符串里写着 `DROP TABLE` 不会误报（触发器提示文案常这么写）；
// - `DROP/**/TABLE`、`DROP\nTABLE` 这类注释/换行插入绕不过 `\s+` 匹配；
// - PL/pgSQL 函数体里合法的 `BEGIN ... END;` 不会被当成顶层事务控制；
// - 列名或表名恰好叫 `type` / `drop`（`ALTER COLUMN "type" SET NOT NULL`）不会误判。
//
// 七类阻断项对应滚动升级的真实破坏面：任一旧版 v(N-1) Worker 仍在跑时，这些 DDL 都会
// 立刻打断在途任务，或让单事务迁移（`src/postgres/migrate.ts`）直接失败：
//   1. DROP TABLE                            —— 旧版读表立刻失败
//   2. DROP COLUMN（含 `ALTER TABLE ... DROP <col>` 简写）—— 旧版 SELECT/INSERT 列不匹配
//   3. RENAME COLUMN / RENAME TO             —— 旧版按原名读表/列立刻失败
//   4. ALTER COLUMN ... TYPE / SET DATA TYPE —— 重写表并加锁，旧版读取类型不符
//   5. ADD COLUMN ... NOT NULL 且无 DEFAULT  —— 旧版不含该列的 INSERT 立刻失败
//   6. CREATE/DROP INDEX CONCURRENTLY        —— 不能在事务块内执行，迁移必报错
//   7. 顶层 BEGIN / COMMIT / ROLLBACK / START TRANSACTION —— 迁移本身已由 migrate.ts
//      包在单个事务里，显式事务控制会破坏摘要登记与回滚语义
//
// 没有注释式豁免后门：`-- aap-migration-allow: ...` 之类标记完全无效（有测试钉死）。
// 唯一例外是「历史基线」：门禁上线前已经应用到生产、且被 `schema_migrations` 摘要钉死的
// 迁移文件（当前只有 `002_generic_plans.sql` 的 `DROP COLUMN`）。例外按**文件名 + LF 归一
// 后的 SHA-256** 双重锁定，改动其中任何一个字节都会让例外失效，该文件随即按新迁移的
// 严格规则重新判定。
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const DEFAULT_ROOT = fileURLToPath(new URL('../', import.meta.url));

export const MIGRATION_SAFETY_CODES = Object.freeze({
  DROP_TABLE: 'drop-table',
  DROP_COLUMN: 'drop-column',
  RENAME_OBJECT: 'rename-object',
  ALTER_COLUMN_TYPE: 'alter-column-type',
  ADD_COLUMN_NOT_NULL: 'add-column-not-null-without-default',
  CONCURRENT_INDEX: 'concurrent-index',
  TRANSACTION_CONTROL: 'transaction-control',
  LEXICAL: 'sql-lex-incomplete',
  SEQUENCE: 'migration-sequence',
  GRANDFATHER_HASH: 'grandfather-hash-mismatch',
});

// 历史基线：门禁上线前已应用、且被生产 `schema_migrations` 摘要钉死的一次性例外。
// 只允许列出的违规码，且只在文件字节完全等于当初应用的那一份时生效。
export const GRANDFATHERED_MIGRATIONS = Object.freeze({
  '002_generic_plans.sql': Object.freeze({
    sha256: 'c604bc081d76ab50026adef0739952760be0a0393fb18721aa60f6f99b7e37f5',
    codes: Object.freeze([MIGRATION_SAFETY_CODES.DROP_COLUMN]),
  }),
});

const SUGGESTIONS = Object.freeze({
  [MIGRATION_SAFETY_CODES.DROP_TABLE]:
    '零停机迁移不得删表；先停止所有旧版读取路径，再在后续 contract 阶段单独删除。',
  [MIGRATION_SAFETY_CODES.DROP_COLUMN]:
    '零停机迁移不得删列；先让新版本停止写入与读取该列，再在后续 contract 阶段单独删除。',
  [MIGRATION_SAFETY_CODES.RENAME_OBJECT]:
    '改名会立刻打断仍在运行的旧版 Worker；应新增对象、双写回填，再在后续版本切换并删除旧对象。',
  [MIGRATION_SAFETY_CODES.ALTER_COLUMN_TYPE]:
    '改类型会重写表并持有强锁，且旧版读取类型不符；应新增同义列、双写回填后切换。',
  [MIGRATION_SAFETY_CODES.ADD_COLUMN_NOT_NULL]:
    '新增 NOT NULL 列必须带 DEFAULT（或先用可空列 + 回填 + 后续 SET NOT NULL 分步完成），'
    + '否则旧版不含该列的 INSERT 会失败。',
  [MIGRATION_SAFETY_CODES.CONCURRENT_INDEX]:
    'migrate.ts 在单个事务内执行全部迁移，CONCURRENTLY 会直接报错；请在事务外单独建索引，'
    + '或改为普通 CREATE INDEX。',
  [MIGRATION_SAFETY_CODES.TRANSACTION_CONTROL]:
    '迁移已由 migrate.ts 包在单个事务中，不要写显式事务控制语句。',
  [MIGRATION_SAFETY_CODES.LEXICAL]:
    '词法结构未闭合会让后续内容被整体掩码，门禁无法证明安全；请修正 SQL 词法结构。',
});

// 合法的 ADD 动作（不是新增列）关键字；用于区分 `ADD CONSTRAINT ...` 与新增列。
const ADD_NON_COLUMN = new Set(['CONSTRAINT', 'CHECK', 'UNIQUE', 'PRIMARY', 'FOREIGN', 'EXCLUDE']);
// `ALTER TABLE ... DROP <x>` 简写里属于合法删除子对象的写法（删列简写才是危险项）。
const DROP_SAFE_OBJECTS = /^(?:COLUMN|CONSTRAINT|DEFAULT|NOT\s+NULL|IDENTITY|EXPRESSION|POLICY|TRIGGER|RULE|STATISTICS|PUBLICATION)\b/i;
const IDENTIFIER = /[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_$\u0080-\uFFFF]*/;

function lineColumn(text, index) {
  let line = 1;
  let lineStart = 0;
  for (let cursor = 0; cursor < index && cursor < text.length; cursor += 1) {
    if (text[cursor] === '\n') {
      line += 1;
      lineStart = cursor + 1;
    }
  }
  return { line, column: index - lineStart + 1 };
}

function excerpt(text, index, length = 160) {
  const start = Math.max(0, index - 24);
  const body = text.slice(start, start + length).replace(/\s+/g, ' ').trim();
  return start > 0 ? `…${body}` : body;
}

// 迁移文件的摘要口径必须与 migrate.ts 完全一致：先按 UTF-8 读取，再把 CRLF 归一为 LF，
// 最后对字节算 SHA-256；否则基线例外与 schema_migrations 会对不上。
export function migrationDigest(sql) {
  return createHash('sha256').update(String(sql).replace(/\r\n/g, '\n')).digest('hex');
}

/**
 * 把不可判定的词法区域替换成空格（保留换行与偏移）。
 * 返回 { masked, problems }；problems 用原始偏移描述未闭合结构。
 */
export function maskSql(sql) {
  // 按 UTF-16 码元切分（等价于 sql[i] 下标），保证掩码视图与原始文本偏移一致；
  // 用 Array.from 会按码点切分，遇到非 BMP 字符（emoji）后所有偏移都会错位。
  const chars = sql.split('');
  const problems = [];
  const total = sql.length;
  const blank = (from, to) => {
    for (let cursor = from; cursor < to; cursor += 1) {
      const ch = chars[cursor];
      if (ch !== '\n' && ch !== '\r') chars[cursor] = ' ';
    }
  };
  let index = 0;
  while (index < total) {
    const ch = sql[index];
    const next = sql[index + 1];
    if (ch === '-' && next === '-') {
      const start = index;
      index += 2;
      while (index < total && sql[index] !== '\n') index += 1;
      blank(start, index);
      continue;
    }
    if (ch === '/' && next === '*') {
      const start = index;
      let depth = 0;
      while (index < total) {
        if (sql[index] === '/' && sql[index + 1] === '*') {
          depth += 1;
          index += 2;
          continue;
        }
        if (sql[index] === '*' && sql[index + 1] === '/') {
          depth -= 1;
          index += 2;
          if (depth === 0) break;
          continue;
        }
        index += 1;
      }
      if (depth !== 0) problems.push({ index: start, message: '块注释 /* 未闭合' });
      blank(start, index);
      continue;
    }
    if (ch === "'") {
      // 只有独立词元 E'/e' 前缀才启用反斜杠转义；普通字符串按标准只认 '' 双写，
      // 这样 `'C:\\'` 这类路径常量不会把后面的内容一起吞掉造成误判。
      const escapeStyle = /[Ee]/.test(sql[index - 1] ?? '') && !/[A-Za-z0-9_$]/.test(sql[index - 2] ?? '');
      const start = index;
      index += 1;
      let closed = false;
      while (index < total) {
        if (escapeStyle && sql[index] === '\\') {
          index += 2;
          continue;
        }
        if (sql[index] === "'") {
          if (sql[index + 1] === "'") {
            index += 2;
            continue;
          }
          index += 1;
          closed = true;
          break;
        }
        index += 1;
      }
      if (!closed) {
        problems.push({ index: start, message: '单引号字符串常量未闭合' });
        index = total;
      }
      blank(start, index);
      continue;
    }
    if (ch === '"') {
      // 双引号标识符保留一个占位词元（长度与换行位置不变），而不是整段抹平：
      // `ALTER COLUMN "type" SET NOT NULL` 与 `ALTER COLUMN c TYPE bigint` 只有在
      // 「列名先占一个词元」时才能区分，否则列名恰好叫 type 的合法语句会被误判。
      const start = index;
      index += 1;
      let closed = false;
      while (index < total) {
        if (sql[index] === '"') {
          if (sql[index + 1] === '"') {
            index += 2;
            continue;
          }
          index += 1;
          closed = true;
          break;
        }
        index += 1;
      }
      if (!closed) {
        problems.push({ index: start, message: '双引号标识符未闭合' });
        index = total;
      }
      for (let cursor = start; cursor < index; cursor += 1) {
        if (chars[cursor] !== '\n' && chars[cursor] !== '\r') chars[cursor] = 'x';
      }
      continue;
    }
    if (ch === '$') {
      // 美元引号：$tag$ ... $tag$，tag 不得以数字开头；$1 之类的占位参数不会匹配，
      // 因为开标签后面必须紧跟同名的闭标签。
      const match = /^\$([A-Za-z_\u0080-\uFFFF][A-Za-z0-9_\u0080-\uFFFF]*)?\$/
        .exec(sql.slice(index, index + 200));
      if (match) {
        const delimiter = match[0];
        const start = index;
        const close = sql.indexOf(delimiter, index + delimiter.length);
        if (close < 0) {
          problems.push({ index: start, message: `美元引号 ${delimiter} 未闭合` });
          index = total;
        } else {
          index = close + delimiter.length;
        }
        blank(start, index);
        continue;
      }
    }
    index += 1;
  }
  return { masked: chars.join(''), problems };
}

// 顶层语句切分：掩码后字符串/注释里的 `;` 已不存在，只剩真实语句分隔符。
function splitStatements(masked) {
  const statements = [];
  let start = 0;
  let depth = 0;
  for (let index = 0; index < masked.length; index += 1) {
    const ch = masked[index];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ';' && depth === 0) {
      statements.push({ start, end: index, text: masked.slice(start, index) });
      start = index + 1;
    }
  }
  if (masked.slice(start).trim() !== '') {
    statements.push({ start, end: masked.length, text: masked.slice(start) });
  }
  return statements.filter(statement => statement.text.trim() !== '');
}

// 一条 ALTER TABLE 语句里可以有多个逗号分隔的动作；只在括号外切分。
function splitActions(text) {
  const actions = [];
  let start = 0;
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      actions.push({ start, end: index, text: text.slice(start, index) });
      start = index + 1;
    }
  }
  actions.push({ start, end: text.length, text: text.slice(start) });
  return actions;
}

function nextToken(text) {
  const match = /^\s*([A-Za-z_\u0080-\uFFFF][A-Za-z0-9_$\u0080-\uFFFF]*)/.exec(text);
  return match ? match[1].toUpperCase() : '';
}

/**
 * 检查单份迁移 SQL。
 * @param {string} sql 迁移文件原始文本
 * @param {string} filename 迁移文件名（用于报告与历史基线匹配）
 * @returns {Array<{filename:string, code:string, line:number, column:number, message:string, suggestion:string, excerpt:string}>}
 */
export function checkMigrationSql(sql, filename) {
  if (typeof sql !== 'string') throw new TypeError('迁移 SQL 必须是字符串。');
  if (typeof filename !== 'string' || filename.trim() === '') {
    throw new TypeError('迁移文件名必须是非空字符串。');
  }
  // \u4E0D\u5728\u63A9\u7801\u524D\u6539\u5199\u4EFB\u4F55\u5B57\u8282\uFF1Amigrate.ts \u5BF9\u539F\u59CB\u6587\u672C\uFF08\u542B BOM\uFF09\u7B97\u6458\u8981\uFF0C\u95E8\u7981\u5FC5\u987B\u7528\u540C\u4E00\u4EFD
  // \u6587\u672C\u5224\u5B9A\uFF0C\u5426\u5219\u300C\u6539\u4E86\u5B57\u8282\u5374\u4ECD\u843D\u5728\u5386\u53F2\u57FA\u7EBF\u4F8B\u5916\u91CC\u300D\u4F1A\u6210\u4E3A\u4E00\u6761\u9759\u9ED8\u65C1\u8DEF\u3002
  const source = sql;
  const { masked, problems } = maskSql(source);
  const found = [];
  const report = (code, index) => {
    const { line, column } = lineColumn(masked, index);
    found.push({
      filename,
      code,
      line,
      column,
      message: MESSAGES[code],
      suggestion: SUGGESTIONS[code] ?? '',
      excerpt: excerpt(masked, index),
    });
  };

  for (const problem of problems) report(MIGRATION_SAFETY_CODES.LEXICAL, problem.index);
  // 词法未闭合意味着后续整段被掩码，结构类判定已不可信；只报词法问题。
  if (problems.length > 0) return finish(found, filename, source);

  // ---- 全文件级词法模式（掩码视图下注释与字符串已消失） ----
  for (const match of masked.matchAll(/\bDROP\s+(?:FOREIGN\s+)?TABLE\b/gi)) {
    report(MIGRATION_SAFETY_CODES.DROP_TABLE, match.index);
  }
  for (const match of masked.matchAll(/\bDROP\s+COLUMN\b/gi)) {
    report(MIGRATION_SAFETY_CODES.DROP_COLUMN, match.index);
  }
  for (const match of masked.matchAll(/\bRENAME\s+COLUMN\b/gi)) {
    report(MIGRATION_SAFETY_CODES.RENAME_OBJECT, match.index);
  }
  for (const match of masked.matchAll(/\bRENAME\s+TO\b/gi)) {
    report(MIGRATION_SAFETY_CODES.RENAME_OBJECT, match.index);
  }
  for (const match of masked.matchAll(/\b(?:CREATE|DROP)\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\b/gi)) {
    report(MIGRATION_SAFETY_CODES.CONCURRENT_INDEX, match.index);
  }

  // ---- 语句级判定 ----
  for (const statement of splitStatements(masked)) {
    const text = statement.text;
    // 顶层显式事务控制。函数体已被美元引号掩码剔除，所以这里命中就是真正的顶层语句。
    if (/^\s*(?:BEGIN|COMMIT|ROLLBACK)\b/i.test(text) || /^\s*START\s+TRANSACTION\b/i.test(text)) {
      report(MIGRATION_SAFETY_CODES.TRANSACTION_CONTROL, statement.start);
      continue;
    }
    if (!/^\s*ALTER\s+TABLE\b/i.test(text)) continue;
    // 先把语句前缀 `ALTER TABLE [IF EXISTS] [ONLY] <表名>` 抹成空白，
    // 否则「表名恰好叫 type」会被误当成改类型的动作。
    const body = text.replace(
      /^\s*ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?\S+/i,
      prefix => ' '.repeat(prefix.length),
    );
    // ALTER [COLUMN] <列> [SET DATA] TYPE ...：改类型会重写表并持有强锁，
    // 且旧版读取的类型与语义立刻不符。列名先占一个词元，因此列名本身叫
    // type 的 `SET NOT NULL` 不会被误判。
    for (const match of body.matchAll(/\bALTER\s+(?:COLUMN\s+)?\S+\s+(?:SET\s+DATA\s+)?TYPE\b/gi)) {
      report(MIGRATION_SAFETY_CODES.ALTER_COLUMN_TYPE, statement.start + match.index);
    }
    const actions = splitActions(text);
    actions.forEach(action => {
      const base = statement.start + action.start;
      // ADD [COLUMN] <列> ... NOT NULL 且整个列定义没有 DEFAULT / GENERATED：
      // 旧版不含该列的 INSERT 会失败。生成列与 DEFAULT 一样由 PostgreSQL 填充，
      // 因此同等豁免。先跳过 ADD CONSTRAINT / CHECK / PRIMARY KEY 等非列动作。
      for (const match of action.text.matchAll(/\bADD\b/gi)) {
        const after = action.text.slice(match.index + 3);
        if (ADD_NON_COLUMN.has(nextToken(after))) continue;
        const definition = after.replace(/^\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:COLUMN\s+)?/i, '');
        if (/\bNOT\s+NULL\b/i.test(definition) && !/\b(?:DEFAULT|GENERATED)\b/i.test(definition)) {
          report(MIGRATION_SAFETY_CODES.ADD_COLUMN_NOT_NULL, base + match.index);
        }
      }
      // DROP：显式 DROP COLUMN 已由全文件级判定覆盖；这里补 `ALTER TABLE t DROP <列>`
      // 简写。删除约束、默认值、NOT NULL 等子对象不在禁止之列。
      for (const match of action.text.matchAll(/\bDROP\b/gi)) {
        const after = action.text.slice(match.index + 4).replace(/^\s+/, '');
        if (DROP_SAFE_OBJECTS.test(after)) continue;
        if (after === '' || IDENTIFIER.test(after)) {
          report(MIGRATION_SAFETY_CODES.DROP_COLUMN, base + match.index);
        }
      }
    });
  }

  return finish(found, filename, source);
}

function finish(found, filename, source) {
  const grandfathered = GRANDFATHERED_MIGRATIONS[filename];
  let violations = found;
  if (grandfathered) {
    const digest = migrationDigest(source);
    if (digest !== grandfathered.sha256) {
      // 基线例外只对当初应用的那份字节生效；文件被改过就按新迁移严格判定。
      violations = [
        ...found,
        {
          filename,
          code: MIGRATION_SAFETY_CODES.GRANDFATHER_HASH,
          line: 1,
          column: 1,
          message: `历史基线 ${filename} 的摘要已变化（实际 ${digest}），例外失效`,
          suggestion: '已应用的迁移文件不可修改；请改用新的迁移文件完成变更。',
          excerpt: filename,
        },
      ];
    } else {
      const allowed = new Set(grandfathered.codes);
      violations = found.filter(violation => {
        if (allowed.has(violation.code)) return false;
        // 历史基线里的词法/序号类问题从不豁免，只豁免明确列出的结构类违规。
        return true;
      });
    }
  }
  // 同一位置同一类只报一次（例如 DROP COLUMN 与简写判定可能重合）。
  const seen = new Set();
  return violations
    .filter(violation => {
      const key = `${violation.code}:${violation.line}:${violation.column}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => a.line - b.line || a.column - b.column);
}

const MESSAGES = Object.freeze({
  [MIGRATION_SAFETY_CODES.DROP_TABLE]: '禁止 DROP TABLE：运行中的旧版 Worker 会立刻读不到表。',
  [MIGRATION_SAFETY_CODES.DROP_COLUMN]: '禁止删除列（含 ALTER TABLE ... DROP <col> 简写）：旧版 SELECT/INSERT 列不匹配。',
  [MIGRATION_SAFETY_CODES.RENAME_OBJECT]: '禁止 RENAME COLUMN / RENAME TO：旧版按原名访问会立刻失败。',
  [MIGRATION_SAFETY_CODES.ALTER_COLUMN_TYPE]: '禁止 ALTER COLUMN ... TYPE / SET DATA TYPE：重写表锁且旧版读取类型不符。',
  [MIGRATION_SAFETY_CODES.ADD_COLUMN_NOT_NULL]:
    '禁止无 DEFAULT 的 ADD COLUMN ... NOT NULL：旧版不含该列的 INSERT 会失败。',
  [MIGRATION_SAFETY_CODES.CONCURRENT_INDEX]: '禁止 CREATE/DROP INDEX CONCURRENTLY：单事务迁移中会直接报错。',
  [MIGRATION_SAFETY_CODES.TRANSACTION_CONTROL]: '禁止顶层 BEGIN / COMMIT / ROLLBACK / START TRANSACTION。',
  [MIGRATION_SAFETY_CODES.LEXICAL]: '迁移 SQL 词法结构未闭合，无法完成静态安全判定。',
  [MIGRATION_SAFETY_CODES.SEQUENCE]: '迁移文件名序号必须从 001 起连续递增。',
  [MIGRATION_SAFETY_CODES.GRANDFATHER_HASH]: '历史基线迁移摘要不符。',
});

/**
 * 检查 `<root>/migrations` 下全部 SQL 迁移：文件名序号连续递增 + 逐份结构判定。
 * @param {string} [root] 仓库根目录
 */
export async function checkMigrationsDirectory(root = DEFAULT_ROOT) {
  const base = resolve(root, 'migrations');
  const violations = [];
  let entries;
  try {
    entries = await readdir(base, { withFileTypes: true });
  } catch {
    return {
      root: resolve(root),
      directory: base,
      files: [],
      violations: [{
        filename: 'migrations',
        code: MIGRATION_SAFETY_CODES.SEQUENCE,
        line: 1,
        column: 1,
        message: 'migrations 目录不存在。',
        suggestion: '在仓库根建立 migrations/ 并登记迁移文件。',
        excerpt: base,
      }],
    };
  }
  const files = entries
    .filter(entry => entry.isFile() && entry.name.endsWith('.sql'))
    .map(entry => entry.name)
    .sort();
  // 序号必须同时满足两条：位置对齐（第 n 份是 00n）与全序严格递增。
  // 只看其中一条会放过「跳号 + 重号互相抵消」的组合（如 001、003、003、004）。
  const seenVersions = new Set();
  let previousVersion = 0;
  files.forEach((name, index) => {
    const match = /^(\d+)_(.+)\.sql$/.exec(name);
    const report = message => violations.push({
      filename: name,
      code: MIGRATION_SAFETY_CODES.SEQUENCE,
      line: 1,
      column: 1,
      message,
      suggestion: '版本号取自 migrate.ts 的 files 数组下标 + 1，跳号、重号或改宽度都会让既有数据库摘要冲突。',
      excerpt: name,
    });
    if (!match) {
      report(`migrations/${name} 缺少数字序号前缀。`);
      return;
    }
    const prefix = match[1];
    if (prefix.length < 3) {
      report(`migrations/${name} 的序号前缀至少需要 3 位（可用 001 形式）。`);
      return;
    }
    const version = Number(prefix);
    if (seenVersions.has(version)) {
      report(`migrations/${name} 的序号 ${prefix} 与更早的迁移重号。`);
      return;
    }
    seenVersions.add(version);
    if (version !== previousVersion + 1) {
      const hint = index === 0
        ? '第一份迁移的序号必须是 001'
        : `上一份序号是 ${String(previousVersion).padStart(prefix.length, '0')}，此处应为 `
          + `${String(previousVersion + 1).padStart(prefix.length, '0')}`;
      report(`migrations/${name} 的序号 ${prefix} 不连续（${hint}）。`);
    }
    previousVersion = version;
  });
  for (const name of files) {
    let sql;
    try {
      sql = await readFile(resolve(base, name), 'utf8');
    } catch (error) {
      violations.push({
        filename: name,
        code: MIGRATION_SAFETY_CODES.LEXICAL,
        line: 1,
        column: 1,
        message: `migrations/${name} 无法读取：${error?.message ?? error}`,
        suggestion: '确保迁移文件是可读的普通 UTF-8 文本。',
        excerpt: name,
      });
      continue;
    }
    violations.push(...checkMigrationSql(sql, name));
  }
  return { root: resolve(root), directory: base, files, violations };
}

function parseRoot(argv) {
  let root = DEFAULT_ROOT;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--root') {
      const value = argv[index + 1];
      if (!value) throw new Error('--root 需要目录参数');
      root = value;
      index += 1;
    } else if (arg.startsWith('--root=')) {
      const value = arg.slice('--root='.length);
      if (!value) throw new Error('--root 需要目录参数');
      root = value;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return resolve(root);
}

function shown(violation) {
  return `migrations/${violation.filename}:${violation.line}:${violation.column} `
    + `[${violation.code}] ${violation.message}`;
}

async function main() {
  const root = parseRoot(process.argv.slice(2));
  const result = await checkMigrationsDirectory(root);
  if (result.violations.length) {
    console.error(`迁移安全门禁失败：${result.violations.length} 项违规（${result.files.length} 份迁移）。`);
    for (const violation of result.violations) console.error(`- ${shown(violation)}`);
    process.exitCode = 1;
    return;
  }
  console.log(
    `迁移安全门禁通过：${result.files.length} 份迁移，零删除表/删列/改名/改类型/`
    + '无默认 NOT NULL/CONCURRENTLY/顶层事务控制违规。',
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
