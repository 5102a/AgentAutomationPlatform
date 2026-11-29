import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { IntegrationResult, DeliverNodeResult, VerifyCommandResult } from './deliver-types.ts';

const execFileAsync = promisify(execFile);
const ZERO_SHA = '0000000000000000000000000000000000000000';

async function runHiddenGit(repoRoot: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], {
    cwd: repoRoot,
    windowsHide: true,
    timeout: 60_000,
  });
  return stdout.trim();
}

async function runVerifyCommand(workDir: string, command: string, env: NodeJS.ProcessEnv): Promise<VerifyCommandResult> {
  const isWin = process.platform === 'win32';
  const file = isWin ? (env.ComSpec || 'C:\\Windows\\System32\\cmd.exe') : '/bin/sh';
  const args = isWin ? ['/d', '/s', '/c', `"${command}"`] : ['-lc', command];
  try {
    const { stdout, stderr } = await execFileAsync(file, args, {
      cwd: workDir,
      env,
      windowsHide: true,
      windowsVerbatimArguments: isWin,
      timeout: 300_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const combined = `${stdout}\n${stderr}`.trim();
    return {
      command,
      ok: true,
      exitCode: 0,
      outputTail: combined.length > 600 ? combined.slice(-600) : combined,
    };
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string; message?: string };
    const combined = `${err.stdout ?? ''}\n${err.stderr ?? ''}\n${err.message ?? ''}`.trim();
    return {
      command,
      ok: false,
      exitCode: typeof err.code === 'number' ? err.code : 1,
      outputTail: combined.length > 800 ? combined.slice(-800) : combined,
    };
  }
}

async function removeTempWorktree(repoRoot: string, worktreeDir: string): Promise<void> {
  await runHiddenGit(repoRoot, ['worktree', 'remove', '--force', worktreeDir]).catch(() => {});
  await rm(worktreeDir, { recursive: true, force: true }).catch(() => {});
  await runHiddenGit(repoRoot, ['worktree', 'prune']).catch(() => {});
}

/**
 * 在隔离临时 worktree 中按拓扑序 cherry-pick 合流并执行 finalVerify，
 * 验收通过后以 Git 原生原子 CAS (`git update-ref <ref> <newSha> <expectedOldSha>`) 发布目标分支。
 */
export async function integrateDeliverResults(
  repoRoot: string,
  baseCommit: string,
  order: readonly string[],
  resultMap: ReadonlyMap<string, DeliverNodeResult>,
  options: {
    readonly targetBranch?: string;
    readonly finalVerify?: readonly string[];
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): Promise<IntegrationResult> {
  const env = options.env ?? process.env;
  const mergedNodes: Array<{ id: string; candidateSha: string }> = [];
  const verifyResults: VerifyCommandResult[] = [];
  const seenShas = new Set<string>();
  const baseResult = () => ({
    attempted: true as const,
    baseCommit,
    ...(options.targetBranch ? { targetBranch: options.targetBranch } : {}),
    mergedNodes,
    verifyResults,
  });
  const fail = (
    error: string,
    extra: { readonly integrationSha?: string; readonly rolledBack?: boolean } = {},
  ): IntegrationResult => ({ ...baseResult(), ok: false, ...extra, error });

  const casUpdateRef = async (
    targetRef: string,
    integrationSha: string,
    expectedOldSha: string,
  ): Promise<IntegrationResult | null> => {
    try {
      await runHiddenGit(repoRoot, ['update-ref', targetRef, integrationSha, expectedOldSha]);
      return null;
    } catch (casError) {
      return fail(
        `原子 CAS 发布目标分支 ${targetRef} 失败（目标分支已被并发推进，拒绝覆盖外部提交）：${casError instanceof Error ? casError.message : String(casError)}`,
        { integrationSha, rolledBack: false },
      );
    }
  };

  let tempWorktree: string | null = null;
  try {
    const dirty = await runHiddenGit(repoRoot, ['status', '--porcelain']);
    if (dirty) return fail(`目标仓库工作区不干净，无法安全合流：\n${dirty.slice(0, 300)}`);

    const initialBranch = await runHiddenGit(repoRoot, ['symbolic-ref', '--short', 'HEAD']).catch(() => '');
    const initialHead = await runHiddenGit(repoRoot, ['rev-parse', 'HEAD']);

    let targetRef: string | null = null;
    let expectedOldSha = initialHead;
    let startCommit = initialHead;
    if (options.targetBranch) {
      targetRef = `refs/heads/${options.targetBranch}`;
      const existingSha = await runHiddenGit(repoRoot, ['rev-parse', '--verify', `${targetRef}^{commit}`]).catch(() => '');
      expectedOldSha = existingSha || ZERO_SHA;
      startCommit = existingSha || baseCommit;
    } else if (initialBranch) {
      targetRef = `refs/heads/${initialBranch}`;
    }

    const worktreeRoot = join(tmpdir(), 'aap-integrate-wt');
    await mkdir(worktreeRoot, { recursive: true });
    tempWorktree = join(worktreeRoot, `wt-${process.pid}-${randomUUID()}`);
    await runHiddenGit(repoRoot, ['worktree', 'add', '--detach', tempWorktree, startCommit]);

    for (const nodeId of order) {
      const res = resultMap.get(nodeId);
      if (!res?.ok || !res.candidateSha || seenShas.has(res.candidateSha)) continue;
      seenShas.add(res.candidateSha);

      const alreadyAncestor = await runHiddenGit(tempWorktree, ['merge-base', '--is-ancestor', res.candidateSha, 'HEAD'])
        .then(() => true, () => false);
      if (alreadyAncestor) {
        mergedNodes.push({ id: nodeId, candidateSha: res.candidateSha });
        continue;
      }
      try {
        await runHiddenGit(tempWorktree, ['cherry-pick', res.candidateSha]);
        mergedNodes.push({ id: nodeId, candidateSha: res.candidateSha });
      } catch (cpError) {
        await runHiddenGit(tempWorktree, ['cherry-pick', '--abort']).catch(() => {});
        return fail(
          `合流节点 ${nodeId}（${res.candidateSha.slice(0, 12)}）发生冲突，已销毁隔离合流工作树（主仓库与目标分支未受任何修改）：${cpError instanceof Error ? cpError.message : String(cpError)}`,
          { rolledBack: true },
        );
      }
    }

    const integrationSha = await runHiddenGit(tempWorktree, ['rev-parse', 'HEAD']);
    for (const cmd of options.finalVerify ?? []) {
      const check = await runVerifyCommand(tempWorktree, cmd, env);
      verifyResults.push(check);
      if (!check.ok) {
        return fail(
          `集成验收命令失败（exit=${check.exitCode}），已销毁隔离合流工作树（主仓库与目标分支未受任何修改）：${cmd}`,
          { integrationSha, rolledBack: true },
        );
      }
    }

    if (targetRef) {
      const mainCheckedOutTarget = Boolean(initialBranch && `refs/heads/${initialBranch}` === targetRef);
      if (mainCheckedOutTarget) {
        const currentMainBranch = await runHiddenGit(repoRoot, ['symbolic-ref', '--short', 'HEAD']).catch(() => '');
        const currentMainHead = await runHiddenGit(repoRoot, ['rev-parse', 'HEAD']);
        const mainDirtyNow = await runHiddenGit(repoRoot, ['status', '--porcelain']);

        if (currentMainBranch === initialBranch && currentMainHead !== expectedOldSha) {
          return fail(
            `原子 CAS 发布失败：检测到目标分支 ${targetRef} 已被外部推进（预期 ${expectedOldSha.slice(0, 12)}，实际 ${currentMainHead.slice(0, 12)}），拒绝覆盖外部提交。`,
            { integrationSha, rolledBack: false },
          );
        }
        if (currentMainBranch === initialBranch && mainDirtyNow) {
          return fail(
            `合流期间主仓库工作区被外部修改，拒绝覆盖主仓库未提交改动：\n${mainDirtyNow.slice(0, 300)}`,
            { integrationSha, rolledBack: false },
          );
        }

        const casErr = await casUpdateRef(targetRef, integrationSha, expectedOldSha);
        if (casErr) return casErr;

        // 仅当主仓库仍在目标分支且 HEAD 精确等于 integrationSha 时，用三方安全 read-tree 同步索引与工作区（严禁 reset --hard）
        if (currentMainBranch === initialBranch) {
          const [headAfterCas, branchAfterCas] = await Promise.all([
            runHiddenGit(repoRoot, ['rev-parse', 'HEAD']).catch(() => ''),
            runHiddenGit(repoRoot, ['symbolic-ref', 'HEAD']).catch(() => ''),
          ]);
          if (branchAfterCas === targetRef && headAfterCas === integrationSha) {
            try {
              await runHiddenGit(repoRoot, ['read-tree', '-m', '-u', expectedOldSha, integrationSha]);
              const branchAfterSync = await runHiddenGit(repoRoot, ['symbolic-ref', 'HEAD']).catch(() => '');
              if (branchAfterSync !== targetRef) {
                await runHiddenGit(repoRoot, ['read-tree', '--reset', '-u', 'HEAD']).catch(() => {});
                return {
                  ...baseResult(),
                  ok: true,
                  integrationSha,
                  warning: `目标分支 ${targetRef} 已通过原子 CAS 安全推进至 ${integrationSha.slice(0, 12)}，但同步期间检测到主仓库切换到 ${branchAfterSync || 'detached HEAD'}，已安全还原当前分支索引。`,
                };
              }
            } catch (syncError) {
              return {
                ...baseResult(),
                ok: true,
                integrationSha,
                warning: `目标分支 ${targetRef} 已通过原子 CAS 安全推进至 ${integrationSha.slice(0, 12)}，但主仓库工作区同步因并发改动被安全中止（未覆盖工作区未提交文件）：${syncError instanceof Error ? syncError.message : String(syncError)}`,
              };
            }
          }
        }
      } else {
        const casErr = await casUpdateRef(targetRef, integrationSha, expectedOldSha);
        if (casErr) return casErr;
      }
    } else {
      const currentHead = await runHiddenGit(repoRoot, ['rev-parse', 'HEAD']);
      const mainDirtyNow = await runHiddenGit(repoRoot, ['status', '--porcelain']);
      if (currentHead !== expectedOldSha) {
        return fail(
          `原子 CAS 发布失败：检测到 detached HEAD 已被外部推进（预期 ${expectedOldSha.slice(0, 12)}，实际 ${currentHead.slice(0, 12)}），拒绝覆盖外部提交。`,
          { integrationSha, rolledBack: false },
        );
      }
      if (mainDirtyNow) {
        return fail(
          `合流期间主仓库工作区被外部修改，拒绝覆盖主仓库未提交改动：\n${mainDirtyNow.slice(0, 300)}`,
          { integrationSha, rolledBack: false },
        );
      }
      await runHiddenGit(repoRoot, ['checkout', '--detach', integrationSha]);
    }

    return { ...baseResult(), ok: true, integrationSha };
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error), { rolledBack: true });
  } finally {
    if (tempWorktree) await removeTempWorktree(repoRoot, tempWorktree);
  }
}
