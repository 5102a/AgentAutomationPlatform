import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Pool } from 'pg';

export async function migrate(pool: Pool) {
  const files = ['001_tasks.sql', '002_generic_plans.sql', '003_rsi.sql', '004_aap_roadmap.sql', '005_task_graph.sql', '006_operation_ledger.sql', '007_rsi_review.sql', '008_goal_specs.sql', '009_rsi_experiments.sql', '010_shared_context_and_approvals.sql', '011_rerun_and_resource_locks.sql', '012_rsi_scope_layers.sql', '013_auto_release_policies.sql', '014_worker_registry_and_fairness.sql', '015_feature_tracks_and_integration.sql', '016_dev_tracks_sort_indexes.sql', '017_rsi_governance_and_ledgers.sql', '018_task_archive.sql', '019_context_lineage_and_lifecycle.sql'];
  const scripts = await Promise.all(files.map(file => readFile(new URL(`../../migrations/${file}`, import.meta.url), 'utf8')));
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(92614001)');
    await db.query('CREATE TABLE IF NOT EXISTS schema_migrations (version int PRIMARY KEY, sha256 text NOT NULL)');
    for (const [index, sql] of scripts.entries()) {
      const version = index + 1;
      const sha = createHash('sha256').update(sql.replaceAll('\r\n', '\n')).digest('hex');
      const { rows: [installed] } = await db.query<{ sha256: string }>(
        'SELECT sha256 FROM schema_migrations WHERE version=$1', [version]);
      if (!installed) {
        await db.query(sql);
        await db.query('INSERT INTO schema_migrations VALUES ($1, $2)', [version, sha]);
      } else if (installed.sha256 !== sha) {
        throw new Error(`数据库迁移 ${version} 摘要冲突。请用新的迁移文件升级既有数据库。`);
      }
    }
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}
