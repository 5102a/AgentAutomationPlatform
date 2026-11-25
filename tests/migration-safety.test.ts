import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  activateRelease, packRelease, packUigRelease, readActive, releasesRoot, rollbackRelease, verifyRelease,
} from '../scripts/aap-release.mjs';
import { resolveWindowsLauncher } from '../src/server/main.ts';

// 门禁脚本是零依赖 `.mjs`，没有随附声明文件；用局部接口描述被测的两个导出，
// 静态 import 会因缺少类型声明触发 TS7016，因此经动态 import 取模块。
interface Violation {
  filename: string;
  code: string;
  line: number;
  column: number;
  message: string;
  suggestion: string;
  excerpt: string;
}
interface MigrationSafety {
  checkMigrationSql(sql: string, filename: string): Violation[];
  checkMigrationsDirectory(root: string): Promise<{
    root: string;
    directory: string;
    files: string[];
    violations: Violation[];
  }>;
  maskSql(sql: string): { masked: string; problems: Array<{ index: number; message: string }> };
  migrationDigest(sql: string): string;
  MIGRATION_SAFETY_CODES: Record<string, string>;
  GRANDFATHERED_MIGRATIONS: Record<string, { sha256: string; codes: readonly string[] }>;
}

const safety = (await import(
  new URL('../scripts/check-migration-safety.mjs', import.meta.url).href
)) as MigrationSafety;
const checkerScript = fileURLToPath(new URL('../scripts/check-migration-safety.mjs', import.meta.url));
const launcherSource = fileURLToPath(new URL('../scripts/windows.pyw', import.meta.url));
const repoRoot = fileURLToPath(new URL('../', import.meta.url));

const codes = (violations: Violation[]) => violations.map(violation => violation.code).sort();
const ONLY = (code: string) => [code];

// ---------------------------------------------------------------------------
// 一、仓库现状：全部真实迁移 0 违规，CLI 退出码 0
// ---------------------------------------------------------------------------

test('仓库全部真实迁移通过安全门禁，且 CLI 以 0 退出', async () => {
  const result = await safety.checkMigrationsDirectory(repoRoot);
  assert.deepEqual(result.violations, []);
  assert.ok(result.files.length >= 13, `至少应覆盖现有 13 份迁移，实际 ${result.files.length}`);
  assert.deepEqual(result.files, [...result.files].sort());
  assert.ok(result.files.every(name => /^\d{3}_.+\.sql$/.test(name)));
  assert.equal(result.files[0], '001_tasks.sql');

  const run = await runChecker(repoRoot);
  assert.equal(run.code, 0, run.output);
  assert.match(run.output, /迁移安全门禁通过/);
});

function runChecker(target: string): Promise<{ code: number; output: string }> {
  return new Promise(resolve => {
    execFile(process.execPath, [checkerScript, '--root', target], {
      windowsHide: true, encoding: 'utf8',
    }, (error, stdout, stderr) => {
      const output = `${stdout}${stderr}`;
      if (!error) return resolve({ code: 0, output });
      const code = typeof error.code === 'number' ? error.code : 1;
      resolve({ code, output: `${output}${error.message}` });
    });
  });
}

// ---------------------------------------------------------------------------
// 二、七类危险 DDL 全部拦截（表驱动），含注释/换行插入的绕过写法
// ---------------------------------------------------------------------------

const BLOCKED: Array<{ title: string; sql: string; code: string }> = [
  {
    title: '1a DROP TABLE',
    sql: 'DROP TABLE tasks;',
    code: safety.MIGRATION_SAFETY_CODES.DROP_TABLE,
  },
  {
    title: '1b DROP TABLE IF EXISTS CASCADE',
    sql: 'DROP TABLE IF EXISTS tasks CASCADE;',
    code: safety.MIGRATION_SAFETY_CODES.DROP_TABLE,
  },
  {
    title: '1c DROP TABLE 夹注释与换行',
    sql: 'DROP/**/TABLE\n  tasks;',
    code: safety.MIGRATION_SAFETY_CODES.DROP_TABLE,
  },
  {
    title: '2a DROP COLUMN 显式写法',
    sql: 'ALTER TABLE tasks DROP COLUMN title;',
    code: safety.MIGRATION_SAFETY_CODES.DROP_COLUMN,
  },
  {
    title: '2b DROP 简写删列',
    sql: 'ALTER TABLE tasks DROP title;',
    code: safety.MIGRATION_SAFETY_CODES.DROP_COLUMN,
  },
  {
    title: '2c DROP 简写删引号标识符列',
    sql: 'ALTER TABLE tasks DROP "Title";',
    code: safety.MIGRATION_SAFETY_CODES.DROP_COLUMN,
  },
  {
    title: '2d DROP COLUMN 夹块注释',
    sql: 'ALTER TABLE tasks DROP /* 退役列 */ COLUMN title;',
    code: safety.MIGRATION_SAFETY_CODES.DROP_COLUMN,
  },
  {
    title: '2e 多动作语句里的删列',
    sql: 'ALTER TABLE tasks ADD COLUMN a int, DROP COLUMN b, ADD COLUMN c int DEFAULT 0;',
    code: safety.MIGRATION_SAFETY_CODES.DROP_COLUMN,
  },
  {
    title: '3a RENAME COLUMN',
    sql: 'ALTER TABLE tasks RENAME COLUMN title TO name;',
    code: safety.MIGRATION_SAFETY_CODES.RENAME_OBJECT,
  },
  {
    title: '3b RENAME TO 表',
    sql: 'ALTER TABLE tasks RENAME TO work_items;',
    code: safety.MIGRATION_SAFETY_CODES.RENAME_OBJECT,
  },
  {
    title: '3c RENAME 夹换行与小写',
    sql: 'alter table tasks\n  rename\n  to work_items;',
    code: safety.MIGRATION_SAFETY_CODES.RENAME_OBJECT,
  },
  {
    title: '4a ALTER COLUMN TYPE',
    sql: 'ALTER TABLE tasks ALTER COLUMN title TYPE varchar(200);',
    code: safety.MIGRATION_SAFETY_CODES.ALTER_COLUMN_TYPE,
  },
  {
    title: '4b ALTER COLUMN SET DATA TYPE',
    sql: 'ALTER TABLE tasks ALTER COLUMN title SET DATA TYPE varchar(200) USING title::varchar(200);',
    code: safety.MIGRATION_SAFETY_CODES.ALTER_COLUMN_TYPE,
  },
  {
    title: '4c 多动作里的改类型',
    sql: 'ALTER TABLE tasks ALTER COLUMN a SET DEFAULT 1, ALTER COLUMN b TYPE bigint;',
    code: safety.MIGRATION_SAFETY_CODES.ALTER_COLUMN_TYPE,
  },
  {
    title: '5a ADD COLUMN NOT NULL 无 DEFAULT',
    sql: 'ALTER TABLE tasks ADD COLUMN owner text NOT NULL;',
    code: safety.MIGRATION_SAFETY_CODES.ADD_COLUMN_NOT_NULL,
  },
  {
    title: '5b ADD NOT NULL 无 COLUMN 关键字',
    sql: 'ALTER TABLE tasks ADD owner text NOT NULL;',
    code: safety.MIGRATION_SAFETY_CODES.ADD_COLUMN_NOT_NULL,
  },
  {
    title: '5c 多动作里仅一个违规列',
    sql: 'ALTER TABLE tasks ADD COLUMN a int NOT NULL, ADD COLUMN b int NOT NULL DEFAULT 0;',
    code: safety.MIGRATION_SAFETY_CODES.ADD_COLUMN_NOT_NULL,
  },
  {
    title: '6a CREATE INDEX CONCURRENTLY',
    sql: 'CREATE INDEX CONCURRENTLY tasks_owner ON tasks(owner);',
    code: safety.MIGRATION_SAFETY_CODES.CONCURRENT_INDEX,
  },
  {
    title: '6b CREATE UNIQUE INDEX CONCURRENTLY',
    sql: 'CREATE UNIQUE INDEX CONCURRENTLY tasks_uq ON tasks(owner);',
    code: safety.MIGRATION_SAFETY_CODES.CONCURRENT_INDEX,
  },
  {
    title: '6c DROP INDEX CONCURRENTLY',
    sql: 'DROP INDEX CONCURRENTLY tasks_owner;',
    code: safety.MIGRATION_SAFETY_CODES.CONCURRENT_INDEX,
  },
  {
    title: '7a 顶层 BEGIN',
    sql: 'BEGIN;',
    code: safety.MIGRATION_SAFETY_CODES.TRANSACTION_CONTROL,
  },
  {
    title: '7b 顶层 COMMIT',
    sql: 'CREATE TABLE t (id int);\nCOMMIT;',
    code: safety.MIGRATION_SAFETY_CODES.TRANSACTION_CONTROL,
  },
  {
    title: '7c 顶层 ROLLBACK',
    sql: 'ROLLBACK;',
    code: safety.MIGRATION_SAFETY_CODES.TRANSACTION_CONTROL,
  },
  {
    title: '7d 顶层 START TRANSACTION',
    sql: 'START TRANSACTION;',
    code: safety.MIGRATION_SAFETY_CODES.TRANSACTION_CONTROL,
  },
  {
    title: '7e 顶层 begin transaction 小写',
    sql: 'begin transaction;\n',
    code: safety.MIGRATION_SAFETY_CODES.TRANSACTION_CONTROL,
  },
  // ---- P0-1：美元引号块体不是掩码盲区 ----
  {
    title: '8a DO 匿名块里 DROP TABLE',
    sql: 'DO $$ BEGIN DROP TABLE tasks; END $$;',
    code: safety.MIGRATION_SAFETY_CODES.DROP_TABLE,
  },
  {
    title: '8b DO 匿名块带标签里 DROP COLUMN',
    sql: 'DO $body$ BEGIN EXECUTE format(\'%s\', \'x\'); END $body$;',
    code: safety.MIGRATION_SAFETY_CODES.DYNAMIC_EXECUTE,
  },
  {
    title: '8c DO 匿名块里 RENAME',
    sql: 'DO $$ BEGIN ALTER TABLE t RENAME COLUMN a TO b; END $$;',
    code: safety.MIGRATION_SAFETY_CODES.RENAME_OBJECT,
  },
  {
    title: '8d DO 匿名块里 TRUNCATE',
    sql: 'DO $$ BEGIN TRUNCATE auto_release_audit; END $$;',
    code: safety.MIGRATION_SAFETY_CODES.TRUNCATE_TABLE,
  },
  {
    title: '8e 函数体里 DROP TABLE',
    sql: [
      'CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $fn$',
      'BEGIN',
      '  DROP TABLE tasks;',
      '  RETURN NEW;',
      'END;',
      '$fn$;',
    ].join('\n'),
    code: safety.MIGRATION_SAFETY_CODES.DROP_TABLE,
  },
  {
    title: '8f 函数体里动态 EXECUTE',
    sql: [
      'CREATE OR REPLACE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $$',
      'BEGIN',
      "  EXECUTE 'DROP TABLE tasks';",
      'END;',
      '$$;',
    ].join('\n'),
    code: safety.MIGRATION_SAFETY_CODES.DYNAMIC_EXECUTE,
  },
  {
    title: '8g 函数体里 SET NOT NULL',
    sql: 'CREATE FUNCTION f() RETURNS void AS $$ BEGIN ALTER TABLE t ALTER COLUMN c SET NOT NULL; END; $$ LANGUAGE plpgsql;',
    code: safety.MIGRATION_SAFETY_CODES.SET_NOT_NULL,
  },
  // ---- P1-5：RENAME 简写 / TRUNCATE / SET SCHEMA / SET NOT NULL / 护栏对象 ----
  {
    title: '9a RENAME 简写（无 COLUMN 关键字）',
    sql: 'ALTER TABLE tasks RENAME legacy TO current;',
    code: safety.MIGRATION_SAFETY_CODES.RENAME_OBJECT,
  },
  {
    title: '9b 顶层 TRUNCATE [TABLE]',
    sql: 'TRUNCATE TABLE auto_release_audit;',
    code: safety.MIGRATION_SAFETY_CODES.TRUNCATE_TABLE,
  },
  {
    title: '9c 顶层 TRUNCATE 无 TABLE 关键字',
    sql: 'TRUNCATE tasks;',
    code: safety.MIGRATION_SAFETY_CODES.TRUNCATE_TABLE,
  },
  {
    title: '9d ALTER TABLE ... SET SCHEMA',
    sql: 'ALTER TABLE tasks SET SCHEMA archive;',
    code: safety.MIGRATION_SAFETY_CODES.SET_SCHEMA,
  },
  {
    title: '9e ALTER COLUMN ... SET NOT NULL',
    sql: 'ALTER TABLE tasks ALTER COLUMN title SET NOT NULL;',
    code: safety.MIGRATION_SAFETY_CODES.SET_NOT_NULL,
  },
  {
    title: '9f SET NOT NULL 无 COLUMN 关键字',
    sql: 'ALTER TABLE tasks ALTER title SET NOT NULL;',
    code: safety.MIGRATION_SAFETY_CODES.SET_NOT_NULL,
  },
  {
    title: '9g DROP TRIGGER 会摘掉只追加表的防篡改触发器',
    sql: 'DROP TRIGGER auto_release_audit_append_only ON auto_release_audit;',
    code: safety.MIGRATION_SAFETY_CODES.DROP_GUARD_OBJECT,
  },
  {
    title: '9h ALTER TABLE ... DROP TRIGGER 简写',
    sql: 'ALTER TABLE auto_release_audit DROP TRIGGER auto_release_audit_append_only;',
    code: safety.MIGRATION_SAFETY_CODES.DROP_GUARD_OBJECT,
  },
  {
    title: '9i DROP POLICY（行级安全策略）',
    sql: 'DROP POLICY keep_readable ON docs;\n',
    code: safety.MIGRATION_SAFETY_CODES.DROP_GUARD_OBJECT,
  },
  {
    title: '9j ADD CONSTRAINT ... CHECK 缺 NOT VALID',
    sql: 'ALTER TABLE tasks ADD CONSTRAINT title_len CHECK (length(title) > 0);',
    code: safety.MIGRATION_SAFETY_CODES.CONSTRAINT_WITHOUT_NOT_VALID,
  },
  // ---- P1-5：ADD COLUMN 的 DEFAULT 必须是安全的非 NULL 常量 ----
  {
    title: '10a ADD COLUMN NOT NULL DEFAULT NULL',
    sql: 'ALTER TABLE tasks ADD COLUMN owner text NOT NULL DEFAULT NULL;',
    code: safety.MIGRATION_SAFETY_CODES.ADD_COLUMN_DEFAULT_NULL,
  },
  {
    title: '10b ADD COLUMN DEFAULT NULL（无 NOT NULL 也拒绝）',
    sql: 'ALTER TABLE tasks ADD COLUMN owner text DEFAULT NULL;',
    code: safety.MIGRATION_SAFETY_CODES.ADD_COLUMN_DEFAULT_NULL,
  },
  {
    title: '10c ADD COLUMN DEFAULT 非字面量表达式',
    sql: 'ALTER TABLE tasks ADD COLUMN owner int DEFAULT (1 / 0);',
    code: safety.MIGRATION_SAFETY_CODES.ADD_COLUMN_DEFAULT_UNSAFE,
  },
  {
    title: '10d ADD COLUMN DEFAULT 函数调用',
    sql: "ALTER TABLE tasks ADD COLUMN seq bigint DEFAULT nextval('tasks_seq');",
    code: safety.MIGRATION_SAFETY_CODES.ADD_COLUMN_DEFAULT_UNSAFE,
  },
];

for (const { title, sql, code } of BLOCKED) {
  test(`拦截：${title}`, () => {
    const violations = safety.checkMigrationSql(sql, 'zzz_table_driven.sql');
    assert.deepEqual(codes(violations), ONLY(code), JSON.stringify(violations, null, 2));
    // 每条违规都必须带可操作的中文说明与改写建议。
    for (const violation of violations) {
      assert.equal(violation.filename, 'zzz_table_driven.sql');
      assert.ok(violation.line >= 1 && violation.column >= 1);
      assert.ok(violation.message.length > 0);
      assert.ok(violation.suggestion.length > 0);
    }
  });
}

test('违规行号定位到真正的语句所在行，而非注释行', () => {
  const sql = [
    '-- 第一行注释',
    'CREATE TABLE ok (id int);',
    '',
    'ALTER TABLE ok DROP COLUMN id;',
  ].join('\n');
  const [violation] = safety.checkMigrationSql(sql, 'zzz_lines.sql');
  assert.equal(violation.code, safety.MIGRATION_SAFETY_CODES.DROP_COLUMN);
  assert.equal(violation.line, 4);
});

// ---------------------------------------------------------------------------
// 三、正例：合法既有的写法与「不可被当成违规」的写法
// ---------------------------------------------------------------------------

const ALLOWED: Array<{ title: string; sql: string }> = [
  { title: 'CREATE TABLE', sql: 'CREATE TABLE tasks (\n  id uuid PRIMARY KEY,\n  title text NOT NULL\n);' },
  { title: '可空 ADD COLUMN', sql: 'ALTER TABLE plans ADD COLUMN goal jsonb;' },
  { title: '带 DEFAULT 的 NOT NULL ADD COLUMN', sql: 'ALTER TABLE plans ADD COLUMN retry int NOT NULL DEFAULT 0;' },
  { title: '生成列 ADD COLUMN', sql: 'ALTER TABLE plans ADD COLUMN doubled int GENERATED ALWAYS AS (retry * 2) STORED;' },
  { title: '普通 CREATE INDEX', sql: 'CREATE INDEX tasks_recent ON tasks(updated_at DESC);' },
  { title: '部分唯一索引', sql: "CREATE UNIQUE INDEX one_running ON tasks(status) WHERE status = 'running';" },
  { title: 'DROP CONSTRAINT / DROP NOT NULL / DROP DEFAULT', sql: 'ALTER TABLE rsi_candidates DROP CONSTRAINT IF EXISTS c;\nALTER TABLE t ALTER COLUMN c DROP NOT NULL;\nALTER TABLE t ALTER COLUMN c DROP DEFAULT;' },
  { title: 'ADD CONSTRAINT ... CHECK NOT VALID / ADD PRIMARY KEY / ADD FOREIGN KEY', sql: 'ALTER TABLE t ADD CONSTRAINT ck CHECK (x > 0) NOT VALID, ADD PRIMARY KEY (x);\nALTER TABLE u ADD CONSTRAINT fk FOREIGN KEY (a) REFERENCES t(x) ON DELETE RESTRICT;' },
  { title: 'SET DEFAULT（不收紧 NOT NULL）', sql: '\nALTER TABLE plans ALTER COLUMN retry SET DEFAULT 0;' },
  { title: 'INSERT / UPDATE 常量', sql: "INSERT INTO roadmap_phases (phase_no, title) VALUES (1, '任务清单持久化') ON CONFLICT (phase_no) DO NOTHING;\nUPDATE t SET note = 'DROP TABLE x;' WHERE id = 1;" },
  { title: '单行注释里的危险语句', sql: '-- DROP TABLE tasks;\n-- ALTER TABLE tasks DROP COLUMN title;\nCREATE TABLE ok (id int);' },
  { title: '块注释里的危险语句', sql: '/*\n  DROP TABLE tasks;\n  BEGIN; COMMIT;\n*/\nCREATE TABLE ok (id int);' },
  { title: '字符串常量里的危险语句', sql: "CREATE TABLE t (note text DEFAULT 'DROP TABLE x; ALTER TABLE t DROP COLUMN c;');" },
  { title: 'E 转义串里的单引号与危险语句', sql: "INSERT INTO t VALUES (E'it\\'s DROP TABLE x;');" },
  { title: '美元引号默认值里的危险语句', sql: 'CREATE TABLE t (body text DEFAULT $$DROP TABLE x;$$);' },
  {
    title: 'PL/pgSQL 函数体里的 BEGIN ... END',
    sql: [
      'CREATE FUNCTION auto_release_audit_append_only() RETURNS trigger',
      'LANGUAGE plpgsql AS $$',
      'BEGIN',
      "  RAISE EXCEPTION 'auto_release_audit 只追加不可篡改，禁止 % 操作', TG_OP;",
      'END;',
      '$$;',
    ].join('\n'),
  },
  {
    title: '带标签的美元引号触发器函数 + CREATE TRIGGER',
    sql: [
      'CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $fn$',
      'BEGIN',
      "  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'no delete'; END IF;",
      '  RETURN NEW;',
      'END;',
      '$fn$;',
      'CREATE TRIGGER trg BEFORE UPDATE OR DELETE ON t FOR EACH ROW EXECUTE FUNCTION f();',
      'CREATE TRIGGER trg2 BEFORE TRUNCATE ON t FOR EACH STATEMENT EXECUTE FUNCTION f();',
    ].join('\n'),
  },
  { title: 'DO 匿名块', sql: "DO $$ BEGIN PERFORM 1; END $$;" },
  {
    title: 'DO 匿名块里的合法 IF / RAISE / UPDATE',
    sql: [
      'DO $$',
      'BEGIN',
      "  IF to_regclass('public.x') IS NULL THEN",
      "    RAISE NOTICE 'missing';",
      '  END IF;',
      '  PERFORM 1;',
      'END $$;',
    ].join('\n'),
  },
  {
    title: '含标签的 DO 块（合法）',
    sql: 'DO $mig$ BEGIN UPDATE t SET v = v; END $mig$;',
  },
  {
    title: 'ADD CONSTRAINT ... CHECK (...) NOT VALID',
    sql: 'ALTER TABLE tasks ADD CONSTRAINT ck CHECK (x > 0) NOT VALID;',
  },
  {
    title: 'ADD COLUMN 带安全的非 NULL 常量 DEFAULT',
    sql: [
      'ALTER TABLE t ADD COLUMN n int NOT NULL DEFAULT 0;',
      "ALTER TABLE t ADD COLUMN s text NOT NULL DEFAULT '';",
      'ALTER TABLE t ADD COLUMN b boolean NOT NULL DEFAULT true;',
      "ALTER TABLE t ADD COLUMN j jsonb NOT NULL DEFAULT '{}'::jsonb;",
      "ALTER TABLE t ADD COLUMN arr jsonb NOT NULL DEFAULT '[]'::jsonb;",
      'ALTER TABLE t ADD COLUMN at timestamptz NOT NULL DEFAULT now();',
      'ALTER TABLE t ADD COLUMN at2 timestamptz NOT NULL DEFAULT current_timestamp;',
    ].join('\n'),
  },
  {
    title: 'BEFORE TRUNCATE 触发器事件不是清表语句',
    sql: [
      'CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $$',
      'BEGIN',
      "  RAISE EXCEPTION 'no truncate';",
      'END;',
      '$$;',
      'CREATE TRIGGER t_guard BEFORE TRUNCATE ON t FOR EACH STATEMENT EXECUTE FUNCTION f();',
    ].join('\n'),
  },
  {
    title: '函数体内合法的触发器逻辑（RETURN NEW/OLD）',
    sql: [
      'CREATE OR REPLACE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $fn$',
      'BEGIN',
      "  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;",
      '  RETURN NEW;',
      'END;',
      '$fn$;',
    ].join('\n'),
  },
  {
    title: 'DO 块里删除的是约束/默认值（合法子对象）',
    sql: 'DO $$ BEGIN ALTER TABLE t DROP CONSTRAINT IF EXISTS c; END $$;',
  },
  { title: '表名/列名里含关键字片段', sql: 'CREATE TABLE drop_log (renamed_at timestamptz);\nALTER TABLE drop_log ADD COLUMN type_note text;' },
  { title: '引用含关键字的标识符', sql: 'CREATE INDEX i ON t ("drop", "column");' },
  { title: '列名恰好叫 type 的 SET DEFAULT', sql: 'ALTER TABLE t ALTER COLUMN "type" SET DEFAULT \'x\';' },
];

for (const { title, sql } of ALLOWED) {
  test(`放行：${title}`, () => {
    assert.deepEqual(safety.checkMigrationSql(sql, 'zzz_allowed.sql'), []);
  });
}

test('注释里的豁免标记不构成后门', () => {
  const sql = [
    '-- aap-migration-allow: drop-table',
    '-- allow-drop-column: legacy',
    'DROP TABLE tasks;',
    'ALTER TABLE tasks DROP COLUMN title;',
  ].join('\n');
  assert.deepEqual(codes(safety.checkMigrationSql(sql, 'zzz_backdoor.sql')), [
    safety.MIGRATION_SAFETY_CODES.DROP_COLUMN,
    safety.MIGRATION_SAFETY_CODES.DROP_TABLE,
  ].sort());
});

test('词法未闭合时只报词法问题，不给出误导性的结构结论', () => {
  const unterminatedBlock = safety.checkMigrationSql('CREATE TABLE t (id int); /* 未闭合', 'zzz_lex.sql');
  assert.deepEqual(codes(unterminatedBlock), ONLY(safety.MIGRATION_SAFETY_CODES.LEXICAL));
  const unterminatedDollar = safety.checkMigrationSql('CREATE FUNCTION f() AS $$ BEGIN END;', 'zzz_lex.sql');
  assert.deepEqual(codes(unterminatedDollar), ONLY(safety.MIGRATION_SAFETY_CODES.LEXICAL));
  const unterminatedString = safety.checkMigrationSql("CREATE TABLE t (n text DEFAULT 'x);", 'zzz_lex.sql');
  assert.deepEqual(codes(unterminatedString), ONLY(safety.MIGRATION_SAFETY_CODES.LEXICAL));
});

// ---------------------------------------------------------------------------
// 四、历史基线：002 的 DROP COLUMN 白名单只按「文件名 + 当初应用的摘要」生效
// ---------------------------------------------------------------------------

test('历史基线 002 按摘要锁定，其余文件不享受豁免', async () => {
  const baseline = safety.GRANDFATHERED_MIGRATIONS['002_generic_plans.sql'];
  assert.ok(baseline, '必须登记 002 这一条历史基线');
  const real = await readFile(join(repoRoot, 'migrations', '002_generic_plans.sql'), 'utf8');
  // 摘要口径必须与 migrate.ts 完全一致：CRLF 归一后对字节算 SHA-256。
  assert.equal(safety.migrationDigest(real), baseline.sha256);
  assert.equal(
    createHash('sha256').update(real.replaceAll('\r\n', '\n')).digest('hex'),
    baseline.sha256,
    '与 src/postgres/migrate.ts 的摘要口径一致',
  );
  // 002 当日上线的两条违规：删列与 SET NOT NULL；只豁免这两类。
  assert.deepEqual([...baseline.codes].sort(), [
    safety.MIGRATION_SAFETY_CODES.DROP_COLUMN,
    safety.MIGRATION_SAFETY_CODES.SET_NOT_NULL,
  ].sort());
  // 逐字命中 → 该文件零违规。
  assert.deepEqual(safety.checkMigrationSql(real, '002_generic_plans.sql'), []);

  // 改动任一字节 → 例外失效，删列违规重新出现，并额外报告摘要不符。
  const untouched = safety.checkMigrationSql(
    `${real}\n-- 一个字节的改动\n`, '002_generic_plans.sql');
  assert.ok(untouched.some(v => v.code === safety.MIGRATION_SAFETY_CODES.DROP_COLUMN));
  assert.ok(untouched.some(v => v.code === safety.MIGRATION_SAFETY_CODES.GRANDFATHER_HASH));

  // 同样的 SQL 换个文件名 → 不享受任何豁免。
  const renamed = safety.checkMigrationSql(real, '099_replayed.sql');
  assert.ok(renamed.length >= 2);
  // 不享受豁免时，002 只剩删列与 SET NOT NULL 两类结构违规。
  assert.deepEqual(
    [...new Set(renamed.map(v => v.code))].sort(),
    [safety.MIGRATION_SAFETY_CODES.DROP_COLUMN, safety.MIGRATION_SAFETY_CODES.SET_NOT_NULL].sort(),
  );

  // 基线文件里新出现的、未被列入 codes 的违规同样拦截。
  const extra = safety.checkMigrationSql(`${real}\nDROP TABLE tasks;\n`, '002_generic_plans.sql');
  assert.ok(extra.some(v => v.code === safety.MIGRATION_SAFETY_CODES.GRANDFATHER_HASH));
  assert.ok(extra.some(v => v.code === safety.MIGRATION_SAFETY_CODES.DROP_TABLE));
});

test('历史基线 012 只豁免「ADD CONSTRAINT ... CHECK 缺 NOT VALID」一类', async () => {
  const baseline = safety.GRANDFATHERED_MIGRATIONS['012_rsi_scope_layers.sql'];
  assert.ok(baseline, '必须登记 012 这一条历史基线');
  const real = await readFile(join(repoRoot, 'migrations', '012_rsi_scope_layers.sql'), 'utf8');
  assert.equal(safety.migrationDigest(real), baseline.sha256);
  assert.deepEqual([...baseline.codes],
    [safety.MIGRATION_SAFETY_CODES.CONSTRAINT_WITHOUT_NOT_VALID]);
  // 逐字命中 → 该文件零违规（DROP CONSTRAINT 是合法子对象，不触发 DROP COLUMN）。
  assert.deepEqual(safety.checkMigrationSql(real, '012_rsi_scope_layers.sql'), []);

  // 同一份 SQL 换个文件名 → 缺 NOT VALID 的 CHECK 重新被拦截。
  const replayed = safety.checkMigrationSql(real, '099_replayed.sql');
  assert.deepEqual(
    [...new Set(replayed.map(v => v.code))],
    [safety.MIGRATION_SAFETY_CODES.CONSTRAINT_WITHOUT_NOT_VALID],
  );

  // 改动一字节 → 摘要不符，例外失效。
  const modified = safety.checkMigrationSql(`${real}\n-- tweak\n`, '012_rsi_scope_layers.sql');
  assert.ok(modified.some(v => v.code === safety.MIGRATION_SAFETY_CODES.GRANDFATHER_HASH));

  // 基线文件里新出现的其它违规不被豁免。
  const extra = safety.checkMigrationSql(`${real}\nTRUNCATE rsi_candidates;\n`, '012_rsi_scope_layers.sql');
  assert.ok(extra.some(v => v.code === safety.MIGRATION_SAFETY_CODES.GRANDFATHER_HASH));
  assert.ok(extra.some(v => v.code === safety.MIGRATION_SAFETY_CODES.TRUNCATE_TABLE));
});

test('历史基线只登记 002 与 012，绝不新增第三条豁免', () => {
  assert.deepEqual(Object.keys(safety.GRANDFATHERED_MIGRATIONS).sort(), [
    '002_generic_plans.sql', '012_rsi_scope_layers.sql',
  ]);
});

// 017（M7 Wave 1B）新增「只追加触发器」与三张治理表：它必须像 013 一样零违规，
// 且两个 append-only 触发器都在文件里显式声明——静态门禁放行的前提正是「没有
// DROP TRIGGER / 动态 EXECUTE / 顶层事务控制」。这条用例把口径钉死在文件本身。
test('017 治理账本迁移零违规，且只追加触发器未被静态门禁放过任何红线', async () => {
  const name = '017_rsi_governance_and_ledgers.sql';
  const sql = await readFile(join(repoRoot, 'migrations', name), 'utf8');
  assert.deepEqual(safety.checkMigrationSql(sql, name), []);
  for (const table of ['rsi_stage_transitions', 'optimizer_proposals', 'optimizer_schedule_state']) {
    assert.ok(sql.includes(`CREATE TABLE IF NOT EXISTS ${table}`), `${table} 必须用 IF NOT EXISTS 建表`);
  }
  assert.ok(
    sql.includes('BEFORE UPDATE OR DELETE ON rsi_stage_transitions'),
    'rsi_stage_transitions 必须声明 BEFORE UPDATE OR DELETE 防篡改触发器',
  );
  assert.ok(
    sql.includes('BEFORE TRUNCATE ON rsi_stage_transitions'),
    'rsi_stage_transitions 必须声明 BEFORE TRUNCATE 语句级触发器',
  );
  assert.equal(/\bDROP\s+TRIGGER\b/i.test(sql), false, '迁移不得摘掉任何防篡改触发器');
  assert.equal(/\bDROP\s+TABLE\b/i.test(sql), false, '迁移不得删表');
});

// ---------------------------------------------------------------------------
// 五、目录级：序号连续递增 + 逐份校验 + 临时隔离根
// ---------------------------------------------------------------------------

async function tempRoot(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

// 与 release 测试一致：只删除本次 mkdtemp 在临时根内创建的目录。
async function dispose(folder: string, prefix: string): Promise<void> {
  const base = await realpath(tmpdir());
  const actual = await realpath(folder);
  const inside = actual !== base &&
    actual.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
  if (!inside || !basename(actual).startsWith(prefix)) {
    throw new Error(`拒绝清理非本次临时目录：${actual}`);
  }
  await rm(actual, { recursive: true, force: true });
}

async function writeMigrations(root: string, files: Record<string, string>): Promise<void> {
  for (const [name, body] of Object.entries(files)) {
    await mkdir(join(root, 'migrations'), { recursive: true });
    await writeFile(join(root, 'migrations', name), body, 'utf8');
  }
}

test('目录级：序号必须从 001 起连续递增，跳号/重号/坏名逐项拦截', async () => {
  const contiguous = await tempRoot('aap-migration-ok-');
  const broken = await tempRoot('aap-migration-seq-');
  try {
    await writeMigrations(contiguous, {
      '001_tasks.sql': 'CREATE TABLE t (id int);',
      '002_plans.sql': 'ALTER TABLE t ADD COLUMN p int;',
      '003_more.sql': 'CREATE INDEX i ON t(p);',
    });
    const ok = await safety.checkMigrationsDirectory(contiguous);
    assert.deepEqual(ok.violations, []);
    assert.deepEqual(ok.files, ['001_tasks.sql', '002_plans.sql', '003_more.sql']);

    await writeMigrations(broken, {
      '001_tasks.sql': 'CREATE TABLE t (id int);',
      '003_gap.sql': 'ALTER TABLE t ADD COLUMN p int;',
      '003_dup.sql': 'ALTER TABLE t ADD COLUMN q int;',
      'no_prefix.sql': 'CREATE TABLE u (id int);',
      '004_wide.sql': 'CREATE TABLE v (id int);',
    });
    const bad = await safety.checkMigrationsDirectory(broken);
    const sequence = bad.violations.filter(v => v.code === safety.MIGRATION_SAFETY_CODES.SEQUENCE);
    // 001 合法；003_gap 应为 002；003_dup 同样不是 003 位置；no_prefix 无序号；004_wide 应为 004 → 合法。
    assert.deepEqual(sequence.map(v => v.filename).sort(), [
      '003_dup.sql', '003_gap.sql', 'no_prefix.sql',
    ]);
    // 结构违规与序号违规互不掩盖。
    await writeMigrations(broken, { '005_drop.sql': 'DROP TABLE t;' });
    const withDdl = await safety.checkMigrationsDirectory(broken);
    assert.ok(withDdl.violations.some(v => v.code === safety.MIGRATION_SAFETY_CODES.DROP_TABLE));

    const missing = await safety.checkMigrationsDirectory(join(contiguous, 'no-such-root'));
    assert.equal(missing.violations.length, 1);
    assert.equal(missing.violations[0].code, safety.MIGRATION_SAFETY_CODES.SEQUENCE);
  } finally {
    await dispose(contiguous, 'aap-migration-ok-');
    await dispose(broken, 'aap-migration-seq-');
  }
});

// ---------------------------------------------------------------------------
// 六、发行包捆绑 scripts/windows.pyw，并保持历史发行包的校验/回滚兼容
// ---------------------------------------------------------------------------

const sha = (c: string) => c.repeat(40);
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

const gitBin = process.env.AAP_RSI_GIT ?? '';
const pythonwBin = process.env.AAP_RSI_PYTHONW ?? '';
const gitToolsReady = isAbsolute(gitBin) && existsSync(gitBin) &&
  (process.platform !== 'win32' || (isAbsolute(pythonwBin) && existsSync(pythonwBin)));
const skipGit = gitToolsReady
  ? false
  : 'Set AAP_RSI_GIT（Windows 另需 AAP_RSI_PYTHONW）to absolute executables';

function runGitTool(args: string[], cwd: string): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(gitBin, args, {
      cwd,
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
        GIT_TERMINAL_PROMPT: '0',
      },
      timeout: 60_000, windowsHide: true, shell: false, encoding: 'utf8',
    }, (error, stdout) => {
      if (error) rejectPromise(error);
      else resolvePromise(stdout);
    });
  });
}

// 发行根必须同时具备：共享依赖锁、已安装的 @aap/core|sdk、以及供 runGit 使用的
// 可信启动器（Windows 上 Git 只经由它隐藏控制台执行）。
async function seedReleaseRoot(root: string): Promise<Record<string, string>> {
  const lock = "lockfileVersion: '9.0'\n";
  await writeFile(join(root, 'pnpm-lock.yaml'), lock, 'utf8');
  for (const pkg of ['core', 'sdk']) {
    const target = join(root, 'node_modules', '@aap', pkg);
    await mkdir(target, { recursive: true });
    await writeFile(join(target, 'package.json'),
      `{"name":"@aap/${pkg}","type":"module"}\n`, 'utf8');
  }
  await mkdir(join(root, 'scripts'), { recursive: true });
  await writeFile(join(root, 'scripts', 'windows.pyw'), await readFile(launcherSource));
  return { lock };
}

// 干净临时 Git 仓库：提交后的 HEAD 即合法来源 SHA，工作区无未提交改动。
const CHECKOUT_FILES: Record<string, string> = {
  'dist/server/main.js': 'console.log("api");\n',
  'dist/uig/index.html': '<!doctype html><title>AAP</title>\n',
  'packages/core/dist/index.js': 'export const core = 1;\n',
  'packages/core/package.json': '{"name":"@aap/core","type":"module"}\n',
  'packages/sdk/dist/index.js': 'export const sdk = 1;\n',
  'packages/sdk/package.json': '{"name":"@aap/sdk","type":"module"}\n',
  'migrations/001_tasks.sql': 'CREATE TABLE tasks ();\n',
  'scripts/windows.pyw': '# launcher placeholder\n',
  'package.json': '{"name":"agent-automation-platform","type":"module"}\n',
};

async function makeCheckout(
  root: string,
  subdir: string,
  overrides: Record<string, string> = {},
): Promise<{ dir: string; head: string }> {
  const dir = join(root, subdir);
  for (const [rel, body] of Object.entries({ ...CHECKOUT_FILES, ...overrides })) {
    const full = join(dir, ...rel.split('/'));
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, body, 'utf8');
  }
  await writeFile(join(dir, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n", 'utf8');
  await runGitTool(['init', '-q'], dir);
  await runGitTool(['add', '--', '.'], dir);
  await runGitTool([
    '-c', 'user.email=aap-test@example.invalid',
    '-c', 'user.name=AAP Migration Test',
    '-c', 'commit.gpgsign=false',
    'commit', '-qm', 'release fixture',
  ], dir);
  return { dir, head: (await runGitTool(['rev-parse', 'HEAD'], dir)).trim() };
}

test('新发行包捆绑 scripts/windows.pyw 并纳入清单摘要，篡改即报错', { skip: skipGit }, async () => {
  const root = await tempRoot('aap-release-launcher-');
  try {
    await seedReleaseRoot(root);
    const { dir, head } = await makeCheckout(root, 'src-release');
    const manifest = await packRelease({ root, source: dir, sha: head });

    assert.equal(manifest.version, 2);
    assert.equal(manifest.entry.launcher, 'scripts/windows.pyw');
    assert.equal(manifest.entry.ui, undefined);
    assert.equal(manifest.uig, undefined);
    assert.ok(!manifest.files.some(file => file.path.startsWith('dist/uig/')));
    await assert.rejects(packUigRelease({ root, source: dir, sha: head }), /没有 UIG 源码/);
    const entry = manifest.files.find(item => item.path === 'scripts/windows.pyw');
    assert.ok(entry, '清单必须登记 scripts/windows.pyw');
    assert.equal(entry.sha256, digest(CHECKOUT_FILES['scripts/windows.pyw']));
    assert.equal(entry.bytes, Buffer.byteLength(CHECKOUT_FILES['scripts/windows.pyw']));
    // 最小发行面：只带这一个启动器脚本，不得把 scripts/ 下的工具与判据脚本打进发行。
    assert.deepEqual(
      manifest.files.map(item => item.path).filter(path => path.startsWith('scripts/')),
      ['scripts/windows.pyw'],
    );
    assert.ok(!manifest.files.some(item => item.path === 'scripts/check-harness.mjs'));
    assert.ok(!manifest.files.some(item => item.path === 'scripts/aap-release.mjs'));

    const verified = await verifyRelease({ root, sha: head });
    assert.ok(verified.files.has('scripts/windows.pyw'));
    assert.equal(
      await readFile(join(releasesRoot(root), head, 'scripts', 'windows.pyw'), 'utf8'),
      CHECKOUT_FILES['scripts/windows.pyw'],
    );
    // 真正的痛点回归（M3 Fix C）：发行目录里 `dist/server/main.js` 必须能向上解析到
    // 自带的启动器，而不是要求部署方额外设置 AAP_CODE_LAUNCHER。
    const releaseRoot = join(releasesRoot(root), head);
    const resolved = resolveWindowsLauncher(
      `file:///${join(releaseRoot, 'dist', 'server', 'main.js').replaceAll('\\', '/')}`,
    );
    assert.equal(resolved, join(releaseRoot, 'scripts', 'windows.pyw'));
    assert.equal(verified.manifest.entry.launcher, 'scripts/windows.pyw');

    // 篡改启动器的一个字节 → 摘要不符。
    const launcherPath = join(releasesRoot(root), head, 'scripts', 'windows.pyw');
    await writeFile(launcherPath, '# launcher placeholder!\n', 'utf8');
    await assert.rejects(verifyRelease({ root, sha: head }), /篡改.*scripts\/windows\.pyw/);
    await assert.rejects(activateRelease({ root, sha: head }), /篡改.*scripts\/windows\.pyw/);
    assert.equal(await readActive({ root }), null);

    // 夹带其它 scripts/ 文件 → 清单外条目，而不是静默放行。
    await writeFile(launcherPath, CHECKOUT_FILES['scripts/windows.pyw'], 'utf8');
    await verifyRelease({ root, sha: head });
    await writeFile(join(releasesRoot(root), head, 'scripts', 'check-harness.mjs'),
      'export {};\n', 'utf8');
    await assert.rejects(verifyRelease({ root, sha: head }), /清单外条目|文件集合与清单不符/);
    await rm(join(releasesRoot(root), head, 'scripts', 'check-harness.mjs'));

    // 删除启动器 → 缺失。
    await rm(launcherPath);
    await assert.rejects(verifyRelease({ root, sha: head }), /缺失|文件集合与清单不符/);
  } finally {
    await dispose(root, 'aap-release-launcher-');
  }
});

test('打包拒绝缺失启动器的来源，绝不产出无启动器的发行', { skip: skipGit }, async () => {
  const root = await tempRoot('aap-release-nolauncher-');
  try {
    await seedReleaseRoot(root);
    const { dir, head } = await makeCheckout(root, 'src-release');
    await rm(join(dir, 'scripts', 'windows.pyw'));
    await runGitTool(['add', '-A'], dir);
    await runGitTool([
      '-c', 'user.email=aap-test@example.invalid',
      '-c', 'user.name=AAP Migration Test',
      '-c', 'commit.gpgsign=false',
      'commit', '-qm', 'drop launcher',
    ], dir);
    const stripped = (await runGitTool(['rev-parse', 'HEAD'], dir)).trim();
    await assert.rejects(
      packRelease({ root, source: dir, sha: stripped }),
      /缺少已构建产物：scripts\/windows\.pyw/,
    );
    // 失败的打包不留下任何发行目录。
    const leftovers = await readFile(join(releasesRoot(root), 'history.jsonl'), 'utf8').catch(() => '');
    assert.equal(leftovers.includes(stripped), false);
    assert.equal(await readActive({ root }), null);
    assert.notEqual(stripped, head);
  } finally {
    await dispose(root, 'aap-release-nolauncher-');
  }
});

// 历史 v1 / 早期 v2 发行（如 v11 `3878e0a4`、v12 `ab18f132`）没有 scripts/windows.pyw，
// 也没有 entry.launcher。校验与回滚必须与打包当时完全一致。
const LEGACY_FILES: Record<string, string> = {
  'dist/server/main.js': 'console.log("legacy");\n',
  'dist/uig/index.html': '<!doctype html><title>Legacy</title>\n',
  'packages/core/dist/index.js': 'export const core = 1;\n',
  'packages/core/package.json': '{"name":"@aap/core","type":"module"}\n',
  'packages/sdk/dist/index.js': 'export const sdk = 1;\n',
  'packages/sdk/package.json': '{"name":"@aap/sdk","type":"module"}\n',
  'migrations/001_tasks.sql': 'CREATE TABLE tasks ();\n',
  'package.json': '{"name":"agent-automation-platform","type":"module"}\n',
  'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
};
const LEGACY_VARIABLE: Record<string, string> = {
  'harness/general/README.md': '# 通用可变脚手架层\n',
  '.agents/skills/add-workflow/SKILL.md': '---\nname: add-workflow\n---\n',
};

async function writeLegacyRelease(
  root: string,
  shaValue: string,
  version: 1 | 2,
): Promise<Record<string, unknown>> {
  const folder = join(releasesRoot(root), shaValue);
  const contents = { ...LEGACY_FILES, ...(version === 2 ? LEGACY_VARIABLE : {}) };
  const put = async (path: string, text: string) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text, 'utf8');
  };
  for (const [path, text] of Object.entries(contents)) {
    await put(join(folder, ...path.split('/')), text);
  }
  for (const pkg of ['core', 'sdk']) {
    const source = `packages/${pkg}/`;
    for (const [path, text] of Object.entries(LEGACY_FILES)) {
      if (!path.startsWith(source)) continue;
      await put(join(folder, 'node_modules', '@aap', pkg, ...path.slice(source.length).split('/')), text);
    }
  }
  const entry: Record<string, string> = {
    main: 'dist/server/main.js',
    ui: 'dist/uig/index.html',
    migrations: 'migrations',
    core: 'packages/core/dist/index.js',
    sdk: 'packages/sdk/dist/index.js',
    ...(version === 2 ? { harness: 'harness', skills: '.agents/skills' } : {}),
  };
  const manifest = {
    version,
    sha: shaValue,
    createdAt: new Date().toISOString(),
    node: '>=26.13.1 <27',
    entry,
    dependencyLock: { path: 'pnpm-lock.yaml', sha256: digest(LEGACY_FILES['pnpm-lock.yaml']) },
    files: Object.keys(contents).sort().map(path => ({
      path,
      sha256: digest(contents[path]),
      bytes: Buffer.byteLength(contents[path]),
    })),
  };
  await writeFile(join(folder, 'release.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return manifest;
}

test('历史 v1 / 早期 v2 发行包（无启动器）仍可校验与回滚，新发行也可回滚到它', { skip: skipGit }, async () => {
  const root = await tempRoot('aap-release-legacy-');
  try {
    await seedReleaseRoot(root);
    const legacyV1 = sha('a');
    const legacyV2 = sha('b');
    await writeLegacyRelease(root, legacyV1, 1);
    await writeLegacyRelease(root, legacyV2, 2);
    const verifiedV1 = await verifyRelease({ root, sha: legacyV1 });
    const verifiedV2 = await verifyRelease({ root, sha: legacyV2 });
    assert.equal(verifiedV1.manifest.entry.launcher, undefined);
    assert.equal(verifiedV2.manifest.entry.launcher, undefined);
    assert.equal(verifiedV1.files.has('scripts/windows.pyw'), false);
    assert.equal(verifiedV2.files.has('scripts/windows.pyw'), false);

    // 新发行（含启动器）→ 回滚到不含启动器的历史 v2，再回滚到历史 v1。
    const { dir, head } = await makeCheckout(root, 'src-release');
    const packed = await packRelease({ root, source: dir, sha: head });
    assert.equal(packed.entry.launcher, 'scripts/windows.pyw');

    await activateRelease({ root, sha: legacyV2 });
    const activated = await activateRelease({ root, sha: head });
    assert.equal(activated.previousSha, legacyV2);
    const rolledToLegacyV2 = await rollbackRelease({ root });
    assert.equal(rolledToLegacyV2.sha, legacyV2);
    assert.equal((await readActive({ root }))?.sha, legacyV2);

    await activateRelease({ root, sha: legacyV1 });
    await activateRelease({ root, sha: head });
    const rolledToLegacyV1 = await rollbackRelease({ root });
    assert.equal(rolledToLegacyV1.sha, legacyV1);

    // 历史发行目录里若凭空出现 scripts/，仍按清单外条目拒绝（不因放宽兼容而放过篡改）。
    await mkdir(join(releasesRoot(root), legacyV1, 'scripts'), { recursive: true });
    await writeFile(join(releasesRoot(root), legacyV1, 'scripts', 'windows.pyw'), '# x\n', 'utf8');
    await assert.rejects(verifyRelease({ root, sha: legacyV1 }), /清单外条目/);
  } finally {
    await dispose(root, 'aap-release-legacy-');
  }
});

test('清单声明了启动器却缺少文件，或文件存在却未声明，均被拒绝', async () => {
  const root = await tempRoot('aap-release-manifest-');
  try {
    await seedReleaseRoot(root);
    const target = sha('c');
    const manifest = await writeLegacyRelease(root, target, 1);
    const releaseFile = join(releasesRoot(root), target, 'release.json');

    // 1. 文件与 entry.launcher 都补齐后可以校验。
    await mkdir(join(releasesRoot(root), target, 'scripts'), { recursive: true });
    await writeFile(join(releasesRoot(root), target, 'scripts', 'windows.pyw'), '# launcher\n', 'utf8');
    const withLauncher = {
      ...manifest,
      entry: { ...(manifest.entry as Record<string, string>), launcher: 'scripts/windows.pyw' },
      files: [
        ...(manifest.files as Array<{ path: string; sha256: string; bytes: number }>),
        { path: 'scripts/windows.pyw', sha256: digest('# launcher\n'), bytes: Buffer.byteLength('# launcher\n') },
      ].sort((a, b) => a.path.localeCompare(b.path)),
    };
    await writeFile(releaseFile, `${JSON.stringify(withLauncher, null, 2)}\n`, 'utf8');
    await verifyRelease({ root, sha: target });

    // 2. 声明了启动器但文件缺失 → 拒绝。
    await rm(join(releasesRoot(root), target, 'scripts'), { recursive: true, force: true });
    await assert.rejects(verifyRelease({ root, sha: target }), /缺失|文件集合与清单不符/);

    // 3. 文件存在却未声明（清单被改回无 launcher 字段）→ 拒绝，不留静默旁路。
    await mkdir(join(releasesRoot(root), target, 'scripts'), { recursive: true });
    await writeFile(join(releasesRoot(root), target, 'scripts', 'windows.pyw'), '# launcher\n', 'utf8');
    await writeFile(releaseFile, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    await assert.rejects(verifyRelease({ root, sha: target }), /未登记的启动器|清单外条目/);

    // 4. entry.launcher 指向别处（例如把判据脚本塞进发行）→ 拒绝。
    await writeFile(releaseFile, `${JSON.stringify({
      ...manifest,
      entry: { ...(manifest.entry as Record<string, string>), launcher: 'scripts/check-harness.mjs' },
      files: [
        ...(manifest.files as Array<{ path: string; sha256: string; bytes: number }>),
        {
          path: 'scripts/check-harness.mjs',
          sha256: digest('export {};\n'),
          bytes: Buffer.byteLength('export {};\n'),
        },
      ].sort((a, b) => a.path.localeCompare(b.path)),
    }, null, 2)}\n`, 'utf8');
    await writeFile(join(releasesRoot(root), target, 'scripts', 'check-harness.mjs'), 'export {};\n', 'utf8');
    await rm(join(releasesRoot(root), target, 'scripts', 'windows.pyw'));
    await assert.rejects(verifyRelease({ root, sha: target }), /启动器入口无效/);
  } finally {
    await dispose(root, 'aap-release-manifest-');
  }
});

// ---------------------------------------------------------------------------
// 七、P0-2：发行包内置的启动器绝不把不可变发行根当成可写 ROOT
//
// 根因：发行包捆绑 `scripts/windows.pyw` 后，模块顶层曾无条件在 `parents[1]/.local`
// 建目录。一旦从发行目录调用一次（`runGit` 就经它隐藏控制台执行），
// `<releaseDir>/.local` 就被创建，`verifyRelease` 的「清单外条目」判定随即永久失败，
// activate / rollback 一并失效。这里做端到端复现：打包 → 真的用发行目录里的
// windows.pyw 跑一次 exec-argv → 断言发行根没有 .local，且 verify/activate/rollback 全通过。
// ---------------------------------------------------------------------------

function runPythonwLauncher(
  launcher: string,
  args: string[],
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise(resolvePromise => {
    execFile(pythonwBin, [launcher, ...args], {
      cwd, windowsHide: true, encoding: 'utf8', timeout: 60_000,
    }, (error, stdout, stderr) => {
      const code = error && typeof (error as { code?: unknown }).code === 'number'
        ? (error as { code: number }).code
        : error ? 1 : 0;
      resolvePromise({ code, stdout: stdout ?? '', stderr: stderr ?? '' });
    });
  });
}

const skipLauncher = process.platform !== 'win32'
  ? 'P0-2 发行启动器回归只在 Windows 上运行（经 pythonw.exe 直接执行 .pyw）'
  : skipGit;

test('捆绑 windows.pyw 从发行目录运行一次也不写 .local，verify/activate/rollback 全通过', { skip: skipLauncher }, async () => {
  const root = await tempRoot('aap-release-readonly-');
  try {
    await seedReleaseRoot(root);
    // 发行夹具里的启动器是真文件：用仓库里当前的 windows.pyw，才能覆盖 P0-2 的修复。
    const { dir, head } = await makeCheckout(root, 'src-release', {
      'scripts/windows.pyw': await readFile(launcherSource, 'utf8'),
    });
    await packRelease({ root, source: dir, sha: head });
    const releaseDir = join(releasesRoot(root), head);
    await verifyRelease({ root, sha: head });

    // 直接从发行目录里调用捆绑的启动器跑一次无状态 exec-argv。
    const launcher = join(releaseDir, 'scripts', 'windows.pyw');
    const marker = `p0-2-${head.slice(0, 8)}-ok`;
    const result = await runPythonwLauncher(
      launcher,
      ['exec-argv', '30', releaseDir, process.execPath, '-e', `process.stdout.write('${marker}')`],
      releaseDir,
    );
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.includes(marker), true, result.stdout);

    // 硬断言：发行根绝不出现 .local/，也绝不出现任何新条目。
    assert.equal(existsSync(join(releaseDir, '.local')), false,
      '发行根出现 .local/：捆绑启动器把不可变发行目录当成了可写 ROOT');
    await verifyRelease({ root, sha: head });

    // exec-argv 在模块顶层之前就退出，旧版启动器也能「侥幸」通过；真正的根因路径
    // 是任何走到模块顶层的子命令（模块导入即 LOCAL.mkdir）。这里用一个必然失败的
    // 子命令强制走过顶层，断言发行根仍然干净、写操作落在宿主根上。
    const hostLocal = join(releaseDir, '..', '..', '..', '.local');
    const stateful = await runPythonwLauncher(
      launcher, ['aap-p0-2-module-top-probe'], releaseDir);
    assert.equal(stateful.code, 1, '未知子命令必须以非零码退出');
    assert.equal(existsSync(join(releaseDir, '.local')), false,
      '发行根出现 .local/：模块顶层把不可变发行目录当成了可写 ROOT');
    assert.equal(existsSync(join(hostLocal, 'launcher.log')), true,
      '状态目录必须落在宿主根 .local 下，而不是发行根');
    await verifyRelease({ root, sha: head });

    // activate → verify → rollback 全链通过（第二份发行用于回滚目标）。
    const second = await makeCheckout(root, 'src-release-2', {
      'scripts/windows.pyw': await readFile(launcherSource, 'utf8'),
      'dist/server/main.js': 'console.log("second");\n',
    });
    await packRelease({ root, source: second.dir, sha: second.head });
    await activateRelease({ root, sha: head });
    await activateRelease({ root, sha: second.head });
    assert.equal((await readActive({ root }))?.sha, second.head);
    const rolled = await rollbackRelease({ root });
    assert.equal(rolled.sha, head);
    await verifyRelease({ root, sha: head });
    assert.equal(existsSync(join(releaseDir, '.local')), false);
    assert.equal(existsSync(join(releasesRoot(root), second.head, '.local')), false);
  } finally {
    await dispose(root, 'aap-release-readonly-');
  }
});

test('发行根被写入 .local 时，verifyRelease 给出可操作的修复提示', async () => {
  const root = await tempRoot('aap-release-localhint-');
  try {
    await seedReleaseRoot(root);
    const target = sha('d');
    await writeLegacyRelease(root, target, 1);
    await verifyRelease({ root, sha: target });
    // 模拟旧版启动器留下的污染。
    await mkdir(join(releasesRoot(root), target, '.local'), { recursive: true });
    await assert.rejects(
      verifyRelease({ root, sha: target }),
      /\.local.*只读不可变目录.*AAP_LAUNCHER_ROOT/s,
    );
  } finally {
    await dispose(root, 'aap-release-localhint-');
  }
});
