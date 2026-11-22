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
// **美元引号不是掩码盲区**：`DO $$ ... $$` 与 `CREATE [OR REPLACE] FUNCTION ... AS $$ ... $$`
// 的块体在迁移执行时**立即运行**（匿名块）或被后续触发器调用（函数体），因此掩码之后还要
// 把块体提取出来按 PL/pgSQL 口径再扫一遍危险 DDL。只掩码不递归等于给 `DO $$ DROP TABLE $$`
// 留了一条静默旁路（M4 Wave 2C 评审 P0-1）。
//
// 阻断项对应滚动升级的真实破坏面：任一旧版 v(N-1) Worker 仍在跑时，这些 DDL 都会立刻
// 打断在途任务，或让单事务迁移（`src/postgres/migrate.ts`）直接失败：
//   1. DROP TABLE                            —— 旧版读表立刻失败
//   2. DROP COLUMN（含 `ALTER TABLE ... DROP <col>` 简写）—— 旧版 SELECT/INSERT 列不匹配
//   3. RENAME COLUMN / RENAME [COLUMN] <col> TO / RENAME TO —— 旧版按原名读表/列立刻失败
//   4. ALTER COLUMN ... TYPE / SET DATA TYPE —— 重写表并加锁，旧版读取类型不符
//   5. ADD COLUMN ... NOT NULL 且无安全 DEFAULT —— 旧版不含该列的 INSERT 立刻失败
//   6. ADD COLUMN ... DEFAULT 为 NULL 或非字面量表达式 —— 默认值不可静态证明安全
//      （`DEFAULT NULL` 会让旧版插入违反 NOT NULL；`DEFAULT (1/0)` / `DEFAULT nextval(...)`
//      等非常量默认不是「确定的非 NULL 常量」，同样拒绝）
//   7. ALTER COLUMN ... SET NOT NULL        —— 旧版写入 NULL 立刻被拒（P1-5）
//   8. TRUNCATE [TABLE]                      —— 清空数据，旧版读到空表
//   9. ALTER TABLE ... SET SCHEMA            —— 表从旧版搜索路径消失
//  10. DROP TRIGGER / POLICY / RULE          —— 静默摘掉只追加表的防篡改触发器
//      （例如 `auto_release_audit` 的 append-only 触发器）
//  11. ALTER TABLE ... ADD CONSTRAINT ... CHECK (...) 缺 NOT VALID
//      —— 全表扫描并持强锁阻塞在途 Worker；新建表内联 CHECK 与 `NOT VALID` 放行
//  12. CREATE/DROP INDEX CONCURRENTLY        —— 不能在事务块内执行，迁移必报错
//  13. 顶层 BEGIN / COMMIT / ROLLBACK / START TRANSACTION —— 迁移本身已由 migrate.ts
//      包在单个事务里，显式事务控制会破坏摘要登记与回滚语义
//  14. 动态 EXECUTE（DO 块 / 函数体内）      —— 无法静态判定其 DDL，一律 fail-closed
//
// 没有注释式豁免后门：`-- aap-migration-allow: ...` 之类标记完全无效（有测试钉死）。
// 唯一例外是「历史基线」：门禁上线前已经应用到生产、且被 `schema_migrations` 摘要钉死的
// 迁移文件（当前 `002_generic_plans.sql` 的 `DROP COLUMN` + `SET NOT NULL` 与
// `012_rsi_scope_layers.sql` 的 `ADD CONSTRAINT ... CHECK` 缺 `NOT VALID`）。例外按
// **文件名 + LF 归一后的 SHA-256 + 违例码白名单**三重锁定，改动其中任何一个字节都会让
// 例外失效，该文件随即按新迁移的严格规则重新判定。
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
  ADD_COLUMN_DEFAULT_NULL: 'add-column-default-null',
  ADD_COLUMN_DEFAULT_UNSAFE: 'add-column-default-unsafe',
  SET_NOT_NULL: 'set-not-null',
  SET_SCHEMA: 'set-schema',
  TRUNCATE_TABLE: 'truncate-table',
  DROP_GUARD_OBJECT: 'drop-guard-object',
  CONSTRAINT_WITHOUT_NOT_VALID: 'constraint-without-not-valid',
  DYNAMIC_EXECUTE: 'dynamic-execute-forbidden',
  CONCURRENT_INDEX: 'concurrent-index',
  TRANSACTION_CONTROL: 'transaction-control',
  LEXICAL: 'sql-lex-incomplete',
  SEQUENCE: 'migration-sequence',
  GRANDFATHER_HASH: 'grandfather-hash-mismatch',
});

// 历史基线：门禁上线前已应用、且被生产 `schema_migrations` 摘要钉死的一次性例外。
// 只允许列出的违规码，且只在文件字节完全等于当初应用的那一份时生效。
// 002：`ALTER COLUMN delivery_step SET NOT NULL` 与两处 `DROP COLUMN` 都是当日上线的
//      一次性回填迁移；012：`ADD CONSTRAINT ... CHECK` 未标 `NOT VALID`，同样已上线。
// 绝不新增第三条：任何新迁移都必须按当前严格规则写。
export const GRANDFATHERED_MIGRATIONS = Object.freeze({
  '002_generic_plans.sql': Object.freeze({
    sha256: 'c604bc081d76ab50026adef0739952760be0a0393fb18721aa60f6f99b7e37f5',
    codes: Object.freeze([
      MIGRATION_SAFETY_CODES.DROP_COLUMN,
      MIGRATION_SAFETY_CODES.SET_NOT_NULL,
    ]),
  }),
  '012_rsi_scope_layers.sql': Object.freeze({
    sha256: '42f74f1e21ce300263c9f12ef39bcdf2cafc3907998e11641c6e2b02adc10891',
    codes: Object.freeze([MIGRATION_SAFETY_CODES.CONSTRAINT_WITHOUT_NOT_VALID]),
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
  [MIGRATION_SAFETY_CODES.ADD_COLUMN_DEFAULT_NULL]:
    '新列的 DEFAULT 不能是 NULL：旧版不写该列时默认值仍是 NULL，会立刻违反 NOT NULL。'
    + '请给出确定的非 NULL 常量默认值。',
  [MIGRATION_SAFETY_CODES.ADD_COLUMN_DEFAULT_UNSAFE]:
    '新列的 DEFAULT 只放行明确的非 NULL 常量字面量（数字、单引号字符串、true/false、'
    + 'now()/current_timestamp 或 \'{}\'::jsonb 这类确定安全默认）；表达式与函数调用无法静态证明安全，'
    + '请改为常量默认值，再由回填补数据。',
  [MIGRATION_SAFETY_CODES.SET_NOT_NULL]:
    '对既有列 SET NOT NULL 会让旧版写入 NULL 立刻失败，并触发表扫描；'
    + '请先加 DEFAULT 与回填，确认全部旧版停止写 NULL 后再单独收紧。',
  [MIGRATION_SAFETY_CODES.SET_SCHEMA]:
    '移动表所属 schema 会让旧版按搜索路径找不到表；请改为新增视图或在新 schema 建新表后切换。',
  [MIGRATION_SAFETY_CODES.TRUNCATE_TABLE]:
    '零停机迁移不得 TRUNCATE：旧版会读到空表。请用新表/新列承载数据修正。',
  [MIGRATION_SAFETY_CODES.DROP_GUARD_OBJECT]:
    '不得在迁移里删除触发器/策略/规则：这会静默摘掉只追加表的防篡改约束'
    + '（例如 auto_release_audit 的 append-only 触发器）。',
  [MIGRATION_SAFETY_CODES.CONSTRAINT_WITHOUT_NOT_VALID]:
    '对既有表新增 CHECK 约束必须带 NOT VALID：否则会对全表加锁扫描并阻塞在途 Worker；'
    + '回填后另用 VALIDATE CONSTRAINT 收口。',
  [MIGRATION_SAFETY_CODES.DYNAMIC_EXECUTE]:
    'DO 块或函数体内的动态 EXECUTE 无法静态判定其 DDL，门禁一律拒绝；'
    + '请把要执行的 DDL 写成可静态审查的字面语句。',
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
// TRIGGER / POLICY / RULE 明确**不在**豁免之列：迁移不得静默摘掉防篡改触发器（P1-5）。
const DROP_SAFE_OBJECTS =
  /^(?:COLUMN|CONSTRAINT|DEFAULT|NOT\s+NULL|IDENTITY|EXPRESSION|STATISTICS|PUBLICATION)\b/i;
// 专注防止「删数据完整性护栏」的独立类别：`DROP TRIGGER|POLICY|RULE`。
const DROP_GUARD_OBJECT = /^(?:TRIGGER|POLICY|RULE)\b/i;
const IDENTIFIER = /[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_$\u0080-\uFFFF]*/;
// 新列 DEFAULT 表达式在这里结束（列定义的后续约束关键字）。
const DEFAULT_STOP_WORDS = new Set([
  'NOT', 'CHECK', 'UNIQUE', 'PRIMARY', 'REFERENCES', 'CONSTRAINT',
  'GENERATED', 'COLLATE', 'DEFERRABLE', 'INITIALLY', 'USING',
]);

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

/** 去掉注释（行注释与嵌套块注释）但保留字符串常量与其余字节；用于判定语句前缀。 */
function stripComments(text) {
  let out = '';
  let index = 0;
  const total = text.length;
  while (index < total) {
    const ch = text[index];
    const next = text[index + 1];
    if (ch === '-' && next === '-') {
      while (index < total && text[index] !== '\n') index += 1;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      let depth = 0;
      while (index < total) {
        if (text[index] === '/' && text[index + 1] === '*') { depth += 1; index += 2; continue; }
        if (text[index] === '*' && text[index + 1] === '/') {
          depth -= 1;
          index += 2;
          if (depth === 0) break;
          continue;
        }
        index += 1;
      }
      out += ' ';
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += ch;
      index += 1;
      while (index < total) {
        if (text[index] === quote) {
          out += quote;
          index += 1;
          if (text[index] === quote) { out += quote; index += 1; continue; }
          break;
        }
        out += text[index];
        index += 1;
      }
      continue;
    }
    out += ch;
    index += 1;
  }
  return out;
}

/**
 * 把不可判定的词法区域替换成空格（保留换行与偏移）。
 * 返回 { masked, problems, bodies }：
 * - `masked` 是用于结构判定的视图；
 * - `problems` 用原始偏移描述未闭合结构；
 * - `bodies` 记录美元引号块体的原始区间与判定出的种类（do / function / null），
 *   供调用方对「迁移期立即执行的匿名块」与「函数体」递归扫描危险 DDL。
 *
 * `options.keepStrings` 为 true 时保留单引号常量的原始字节（注释与美元引号仍然掩码），
 * 供 DEFAULT 字面量判定使用；两种视图长度与换行位置完全一致，偏移可以直接互换。
 */
export function maskSql(sql, options = {}) {
  const keepStrings = options.keepStrings === true;
  // 按 UTF-16 码元切分（等价于 sql[i] 下标），保证掩码视图与原始文本偏移一致；
  // 用 Array.from 会按码点切分，遇到非 BMP 字符（emoji）后所有偏移都会错位。
  const chars = sql.split('');
  const problems = [];
  const bodies = [];
  const total = sql.length;
  const blank = (from, to) => {
    for (let cursor = from; cursor < to; cursor += 1) {
      const ch = chars[cursor];
      if (ch !== '\n' && ch !== '\r') chars[cursor] = ' ';
    }
  };
  let index = 0;
  // 顶层语句起点：只在美元引号块的开头回溯「这条语句是不是 DO / CREATE FUNCTION」。
  let statementStart = 0;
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
      // keepStrings 视图保留原始常量（DEFAULT 字面量判定要用），普通视图整段抹平。
      if (!keepStrings) blank(start, index);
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
          const bodyStart = index + delimiter.length;
          const kind = classifyDollarBody(stripComments(sql.slice(statementStart, start)));
          bodies.push({ kind, bodyStart, bodyEnd: close, delimiter });
          index = close + delimiter.length;
        }
        blank(start, index);
        continue;
      }
    }
    if (ch === ';') {
      statementStart = index + 1;
      index += 1;
      continue;
    }
    index += 1;
  }
  return { masked: chars.join(''), problems, bodies };
}

// 美元引号块是否会在迁移期立即执行（DO 匿名块）或作为函数体被后续调用。
// 只认这两种：`DO ...` 与 `CREATE [OR REPLACE] FUNCTION|PROCEDURE ... AS $tag$`。
// 其余（例如列 DEFAULT 里的 $$...$$ 常量）按普通常量处理，不递归扫描。
function classifyDollarBody(prefix) {
  const text = prefix.trim();
  if (/^DO\b/i.test(text)) return 'do';
  if (/\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE)\b/i.test(text)
      && /(?:^|\s)AS\s*$/i.test(text)) {
    return 'function';
  }
  return null;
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
 * 从 `DEFAULT` 之后读取默认值表达式，返回规范化后的原文（注释已抹平、字符串保留）。
 * 遇到列定义的后续约束关键字（NOT / CHECK / REFERENCES ...）或动作边界即停止。
 */
function readDefaultExpression(text, from) {
  let index = from;
  let depth = 0;
  let started = false;
  let end = from;
  while (index < text.length) {
    const ch = text[index];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') { index += 1; continue; }
    if (ch === ',' || ch === ';') break;
    if (ch === '(') { depth += 1; index += 1; end = index; continue; }
    if (ch === ')') {
      if (depth === 0) break;
      depth -= 1;
      index += 1;
      end = index;
      continue;
    }
    if (ch === "'") {
      let cursor = index + 1;
      while (cursor < text.length) {
        if (text[cursor] === "'") {
          if (text[cursor + 1] === "'") { cursor += 2; continue; }
          cursor += 1;
          break;
        }
        cursor += 1;
      }
      index = cursor;
      started = true;
      end = index;
      continue;
    }
    if (ch === '"') {
      let cursor = index + 1;
      while (cursor < text.length) {
        if (text[cursor] === '"') {
          if (text[cursor + 1] === '"') { cursor += 2; continue; }
          cursor += 1;
          break;
        }
        cursor += 1;
      }
      index = cursor;
      started = true;
      end = index;
      continue;
    }
    if (/[A-Za-z_\u0080-\uFFFF]/.test(ch)) {
      let cursor = index + 1;
      while (cursor < text.length && /[A-Za-z0-9_$\u0080-\uFFFF]/.test(text[cursor])) cursor += 1;
      const word = text.slice(index, cursor);
      if (depth === 0 && started && DEFAULT_STOP_WORDS.has(word.toUpperCase())) break;
      started = true;
      index = cursor;
      end = index;
      continue;
    }
    index += 1;
    end = index;
  }
  return text.slice(from, end).replace(/\s+/g, ' ').trim();
}

// 允许出现在新列 DEFAULT 里的「确定安全常量」：数字、单引号字符串、true/false、
// 少数零参数时间函数；可带 `::type` 后缀。其余一律视为无法静态证明安全。
function isSafeDefault(value) {
  const text = value.replace(/\s+/g, ' ').trim();
  if (text === '') return false;
  if (/^null$/i.test(text)) return false;
  let core = text;
  // 剥掉尾部的类型转换（可能有多级，例如 '{}'::jsonb::text）。
  for (let guard = 0; guard < 4; guard += 1) {
    const withoutCast = core
      .replace(/::\s*[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_\u0080-\uFFFF .]*(\[\])?$/i, '')
      .trim();
    if (withoutCast === core) break;
    core = withoutCast;
  }
  if (/^[-+]?\d+(?:\.\d+)?$/.test(core)) return true;
  if (/^(?:true|false)$/i.test(core)) return true;
  if (/^'(?:[^']|'')*'$/.test(core)) return true;
  if (/^(?:now|clock_timestamp|statement_timestamp|transaction_timestamp)\s*\(\s*\)$/i.test(core)) {
    return true;
  }
  if (/^current_(?:timestamp|date|time)$/i.test(core)) return true;
  return false;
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
  const { masked, problems, bodies } = maskSql(source);
  // DEFAULT 字面量判定需要保留字符串常量；两种视图偏移完全一致。
  const literals = maskSql(source, { keepStrings: true }).masked;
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
  // 删除数据完整性护栏：触发器、行级安全策略、重写规则。
  for (const match of masked.matchAll(/\bDROP\s+(?:TRIGGER|POLICY|RULE)\b/gi)) {
    report(MIGRATION_SAFETY_CODES.DROP_GUARD_OBJECT, match.index);
  }
  for (const match of masked.matchAll(/\bRENAME\s+COLUMN\b/gi)) {
    report(MIGRATION_SAFETY_CODES.RENAME_OBJECT, match.index);
  }
  for (const match of masked.matchAll(/\bRENAME\s+TO\b/gi)) {
    report(MIGRATION_SAFETY_CODES.RENAME_OBJECT, match.index);
  }
  // 简写 `ALTER TABLE t RENAME [COLUMN] <col> TO <new>`（COLUMN 可省略，P1-5）：
  // 既要覆盖 `RENAME COLUMN x TO y`，也要覆盖 `RENAME x TO y`。
  for (const match of masked.matchAll(/\bRENAME\s+(?!TO\b)(?:COLUMN\s+)?\S+\s+TO\b/gi)) {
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
    // TRUNCATE 只在语句起始位置判定：`CREATE TRIGGER ... BEFORE TRUNCATE ...` 是
    // 触发器事件声明，不是清表语句，不能误报。
    if (/^\s*TRUNCATE\b/i.test(text)) {
      report(MIGRATION_SAFETY_CODES.TRUNCATE_TABLE, statement.start);
      continue;
    }
    if (!/^\s*ALTER\s+TABLE\b/i.test(text)) continue;
    // 先把语句前缀 `ALTER TABLE [IF EXISTS] [ONLY] <表名>` 抹成空白，
    // 否则「表名恰好叫 type」会被误当成改类型的动作。
    const body = text.replace(
      /^\s*ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?\S+/i,
      prefix => ' '.repeat(prefix.length),
    );
    // 移动表 schema 会让旧版按搜索路径找不到表。
    for (const match of text.matchAll(/\bSET\s+SCHEMA\b/gi)) {
      report(MIGRATION_SAFETY_CODES.SET_SCHEMA, statement.start + match.index);
    }
    // ALTER [COLUMN] <列> [SET DATA] TYPE ...：改类型会重写表并持有强锁，
    // 且旧版读取的类型与语义立刻不符。列名先占一个词元，因此列名本身叫
    // type 的 `SET NOT NULL` 不会被误判。
    for (const match of body.matchAll(/\bALTER\s+(?:COLUMN\s+)?\S+\s+(?:SET\s+DATA\s+)?TYPE\b/gi)) {
      report(MIGRATION_SAFETY_CODES.ALTER_COLUMN_TYPE, statement.start + match.index);
    }
    // ALTER [COLUMN] <列> SET NOT NULL：旧版写入 NULL 立刻被拒（P1-5）。
    for (const match of body.matchAll(/\bALTER\s+(?:COLUMN\s+)?\S+\s+SET\s+NOT\s+NULL\b/gi)) {
      report(MIGRATION_SAFETY_CODES.SET_NOT_NULL, statement.start + match.index);
    }
    const actions = splitActions(text);
    actions.forEach(action => {
      const base = statement.start + action.start;
      // ADD [COLUMN] <列> ...：NOT NULL 无默认、或默认值不是安全的非 NULL 常量。
      for (const match of action.text.matchAll(/\bADD\b/gi)) {
        const after = action.text.slice(match.index + 3);
        const token = nextToken(after);
        if (ADD_NON_COLUMN.has(token)) {
          // ADD CONSTRAINT ... CHECK (...) 缺 NOT VALID：全表扫描并加锁阻塞在途 Worker。
          if ((token === 'CONSTRAINT' || token === 'CHECK') && /\bCHECK\b/i.test(after)
              && !/\bNOT\s+VALID\b/i.test(action.text)) {
            report(MIGRATION_SAFETY_CODES.CONSTRAINT_WITHOUT_NOT_VALID, base + match.index);
          }
          continue;
        }
        const definition = after.replace(/^\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:COLUMN\s+)?/i, '');
        const hasDefault = /\bDEFAULT\b/i.test(definition);
        if (/\bNOT\s+NULL\b/i.test(definition) && !hasDefault && !/\bGENERATED\b/i.test(definition)) {
          report(MIGRATION_SAFETY_CODES.ADD_COLUMN_NOT_NULL, base + match.index);
        }
        if (hasDefault) {
          const defaultMatch = /\bDEFAULT\b/i.exec(definition);
          // definition 与 after 的偏移差：definition 去掉了前导空白与可选 COLUMN。
          const definitionOffset = action.text.indexOf(definition, match.index + 3);
          const valueStart = (definitionOffset < 0 ? base + match.index : base + definitionOffset)
            + defaultMatch.index + 'DEFAULT'.length;
          const value = readDefaultExpression(literals, valueStart);
          if (/^null$/i.test(value)) {
            report(MIGRATION_SAFETY_CODES.ADD_COLUMN_DEFAULT_NULL, base + match.index);
          } else if (!isSafeDefault(value)) {
            report(MIGRATION_SAFETY_CODES.ADD_COLUMN_DEFAULT_UNSAFE, base + match.index);
          }
        }
      }
      // DROP：显式 DROP COLUMN / DROP TRIGGER 等已由全文件级判定覆盖；这里补
      // `ALTER TABLE t DROP <列>` 简写。删除约束、默认值、NOT NULL 等子对象不在禁止之列。
      for (const match of action.text.matchAll(/\bDROP\b/gi)) {
        const after = action.text.slice(match.index + 4).replace(/^\s+/, '');
        if (DROP_GUARD_OBJECT.test(after)) {
          report(MIGRATION_SAFETY_CODES.DROP_GUARD_OBJECT, base + match.index);
          continue;
        }
        if (DROP_SAFE_OBJECTS.test(after)) continue;
        if (after === '' || IDENTIFIER.test(after)) {
          report(MIGRATION_SAFETY_CODES.DROP_COLUMN, base + match.index);
        }
      }
    });
  }

  // ---- 美元引号块体：DO 匿名块与 CREATE FUNCTION 函数体 ----
  for (const body of bodies) {
    if (body.kind === null) continue;
    scanCodeBody(source.slice(body.bodyStart, body.bodyEnd), body.bodyStart, report);
  }

  return finish(found, filename, source);
}

// PL/pgSQL 块体扫描。掩码后：

// - `BEGIN ... END` 与触发器里的 RETURN NEW / RAISE EXCEPTION 都合法，不会被当成顶层事务控制；
// - 危险 DDL（删表/删列/改名/改类型/清表/移动 schema/收紧 NOT NULL/摘触发器）一律拦截；
// - 动态 EXECUTE 无法静态判定，直接报 `dynamic-execute-forbidden`（P0-1）。
function scanCodeBody(bodyText, offsetBase, report) {
  const { masked } = maskSql(bodyText);
  const at = index => offsetBase + index;
  for (const match of masked.matchAll(/\bDROP\s+(?:FOREIGN\s+)?TABLE\b/gi)) {
    report(MIGRATION_SAFETY_CODES.DROP_TABLE, at(match.index));
  }
  for (const match of masked.matchAll(/\bDROP\s+COLUMN\b/gi)) {
    report(MIGRATION_SAFETY_CODES.DROP_COLUMN, at(match.index));
  }
  for (const match of masked.matchAll(/\bDROP\s+(?:TRIGGER|POLICY|RULE)\b/gi)) {
    report(MIGRATION_SAFETY_CODES.DROP_GUARD_OBJECT, at(match.index));
  }
  // 块体内的 `DROP <x>`：去掉合法的子对象删除后，其余按删列处理。
  for (const match of masked.matchAll(/\bDROP\b/gi)) {
    const after = masked.slice(match.index + 4).replace(/^\s+/, '');
    const lead = nextToken(after);
    if (lead === 'TABLE' || lead === 'FOREIGN' || lead === 'COLUMN'
        || lead === 'TRIGGER' || lead === 'POLICY' || lead === 'RULE') continue;
    if (DROP_SAFE_OBJECTS.test(after)) continue;
    if (after === '' || IDENTIFIER.test(after)) {
      report(MIGRATION_SAFETY_CODES.DROP_COLUMN, at(match.index));
    }
  }
  for (const match of masked.matchAll(/\bRENAME\s+COLUMN\b/gi)) {
    report(MIGRATION_SAFETY_CODES.RENAME_OBJECT, at(match.index));
  }
  for (const match of masked.matchAll(/\bRENAME\s+TO\b/gi)) {
    report(MIGRATION_SAFETY_CODES.RENAME_OBJECT, at(match.index));
  }
  for (const match of masked.matchAll(/\bRENAME\s+(?!TO\b)(?:COLUMN\s+)?\S+\s+TO\b/gi)) {
    report(MIGRATION_SAFETY_CODES.RENAME_OBJECT, at(match.index));
  }
  for (const match of masked.matchAll(/\bALTER\s+(?:COLUMN\s+)?\S+\s+(?:SET\s+DATA\s+)?TYPE\b/gi)) {
    report(MIGRATION_SAFETY_CODES.ALTER_COLUMN_TYPE, at(match.index));
  }
  for (const match of masked.matchAll(/\bSET\s+NOT\s+NULL\b/gi)) {
    report(MIGRATION_SAFETY_CODES.SET_NOT_NULL, at(match.index));
  }
  for (const match of masked.matchAll(/\bSET\s+SCHEMA\b/gi)) {
    report(MIGRATION_SAFETY_CODES.SET_SCHEMA, at(match.index));
  }
  // 触发器事件声明里的 `BEFORE TRUNCATE` 不是清表语句；其余 TRUNCATE 均拦截。
  for (const match of masked.matchAll(/\bTRUNCATE\b/gi)) {
    const before = masked.slice(0, match.index).trimEnd();
    if (/\b(?:BEFORE|AFTER)\s*$/i.test(before)) continue;
    report(MIGRATION_SAFETY_CODES.TRUNCATE_TABLE, at(match.index));
  }
  for (const match of masked.matchAll(/\bEXECUTE\b/gi)) {
    report(MIGRATION_SAFETY_CODES.DYNAMIC_EXECUTE, at(match.index));
  }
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
  [MIGRATION_SAFETY_CODES.RENAME_OBJECT]:
    '禁止 RENAME COLUMN / RENAME [COLUMN] <col> TO / RENAME TO：旧版按原名访问会立刻失败。',
  [MIGRATION_SAFETY_CODES.ALTER_COLUMN_TYPE]: '禁止 ALTER COLUMN ... TYPE / SET DATA TYPE：重写表锁且旧版读取类型不符。',
  [MIGRATION_SAFETY_CODES.ADD_COLUMN_NOT_NULL]:
    '禁止无 DEFAULT 的 ADD COLUMN ... NOT NULL：旧版不含该列的 INSERT 会失败。',
  [MIGRATION_SAFETY_CODES.ADD_COLUMN_DEFAULT_NULL]:
    '禁止 ADD COLUMN ... DEFAULT NULL：默认值仍是 NULL，旧版插入会违反 NOT NULL。',
  [MIGRATION_SAFETY_CODES.ADD_COLUMN_DEFAULT_UNSAFE]:
    '禁止 ADD COLUMN 使用非字面量 DEFAULT：只能是确定的非 NULL 常量默认值。',
  [MIGRATION_SAFETY_CODES.SET_NOT_NULL]:
    '禁止对既有列 SET NOT NULL：旧版写入 NULL 立刻被拒，并触发表扫描加锁。',
  [MIGRATION_SAFETY_CODES.SET_SCHEMA]:
    '禁止 ALTER TABLE ... SET SCHEMA：旧版按搜索路径找不到表。',
  [MIGRATION_SAFETY_CODES.TRUNCATE_TABLE]: '禁止 TRUNCATE：会清空数据，旧版读到空表。',
  [MIGRATION_SAFETY_CODES.DROP_GUARD_OBJECT]:
    '禁止 DROP TRIGGER / POLICY / RULE：会静默摘掉只追加表的防篡改护栏。',
  [MIGRATION_SAFETY_CODES.CONSTRAINT_WITHOUT_NOT_VALID]:
    '禁止对既有表 ADD CONSTRAINT ... CHECK 缺少 NOT VALID：全表扫描加锁阻塞在途 Worker。',
  [MIGRATION_SAFETY_CODES.DYNAMIC_EXECUTE]:
    '禁止 DO 块/函数体内的动态 EXECUTE：无法静态判定其 DDL。',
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
    + '无默认 NOT NULL/不安全 DEFAULT/SET NOT NULL/SET SCHEMA/TRUNCATE/'
    + '摘护栏对象/缺 NOT VALID 的 CHECK/动态 EXECUTE/CONCURRENTLY/顶层事务控制违规。',
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
