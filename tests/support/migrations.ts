import { readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

/**
 * 仓库迁移份数：直接从 `migrations/` 目录读，而不是把「当前 N 份」写死进断言。
 * 迁移只追加，因此每加一份（017、018……）自动对齐，不会逼着每个用例手工改数字。
 */
export async function migrationFileCount(): Promise<number> {
  const entries = await readdir(
    fileURLToPath(new URL('../../migrations/', import.meta.url)),
    { withFileTypes: true },
  );
  return entries.filter(entry => entry.isFile() && entry.name.endsWith('.sql')).length;
}

/** 期望的 schema_migrations 版本号序列：1..N，N 取磁盘上的迁移份数。 */
export async function expectedMigrationVersions(): Promise<number[]> {
  const count = await migrationFileCount();
  return Array.from({ length: count }, (_unused, index) => index + 1);
}
