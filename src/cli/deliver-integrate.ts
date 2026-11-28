import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { IntegrationResult, DeliverNodeResult, VerifyCommandResult } from './deliver-types.ts';

const execFileAsync = promisify(execFile);

async function runHiddenGit(repoRoot: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], {
    cwd: repoRoot,
    windowsHide: true,
    timeout: 60_000,
  });
  return stdout.trim();
}

async function runVerifyCommand(repoRoot: string, command: string, env: NodeJS.ProcessEnv): Promise<VerifyCommandResult> {
  const isWin = process.platform === 'win32';
  const file = isWin ? (env.ComSpec || 'C:\\Windows\\System32\\cmd.exe') : '/bin/sh';
  const args = isWin ? ['/d', '/c', command] : ['-lc', command];
  try {
    const { stdout, stderr } = await execFileAsync(file, args, {
      cwd: repoRoot,
      env,
      windowsHide: true,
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

/** 按拓扑序将所有已交付节点的 candidateSha 安全 cherry-pick 合流至目标仓库，并执行 finalVerify。 */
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

  try {
    const dirty = await runHiddenGit(repoRoot, ['status', '--porcelain']);
    if (dirty) {
      return {
        attempted: true,
        ok: false,
        baseCommit,
        mergedNodes,
        verifyResults,
        error: `目标仓库工作区不干净，无法安全合流：\n${dirty.slice(0, 300)}`,
      };
    }

    if (options.targetBranch) {
      const exists = await runHiddenGit(repoRoot, ['rev-parse', '--verify', `refs/heads/${options.targetBranch}`])
        .then(() => true, () => false);
      if (exists) {
        await runHiddenGit(repoRoot, ['checkout', options.targetBranch]);
      } else {
        await runHiddenGit(repoRoot, ['checkout', '-b', options.targetBranch, baseCommit]);
      }
    }

    for (const nodeId of order) {
      const res = resultMap.get(nodeId);
      if (!res?.ok || !res.candidateSha) continue;
      if (seenShas.has(res.candidateSha)) continue;
      seenShas.add(res.candidateSha);

      // 若该提交已是当前 HEAD 的祖先（如通过 inheritBaseFrom 链式继承），直接跳过重复 cherry-pick
      const alreadyAncestor = await runHiddenGit(repoRoot, ['merge-base', '--is-ancestor', res.candidateSha, 'HEAD'])
        .then(() => true, () => false);
      if (alreadyAncestor) {
        mergedNodes.push({ id: nodeId, candidateSha: res.candidateSha });
        continue;
      }

      try {
        await runHiddenGit(repoRoot, ['cherry-pick', res.candidateSha]);
        mergedNodes.push({ id: nodeId, candidateSha: res.candidateSha });
      } catch (cpError) {
        await runHiddenGit(repoRoot, ['cherry-pick', '--abort']).catch(() => {});
        return {
          attempted: true,
          ok: false,
          baseCommit,
          ...(options.targetBranch ? { targetBranch: options.targetBranch } : {}),
          mergedNodes,
          verifyResults,
          error: `合流节点 ${nodeId}（${res.candidateSha.slice(0, 12)}）发生冲突，已自动中止 cherry-pick：${cpError instanceof Error ? cpError.message : String(cpError)}`,
        };
      }
    }

    const integrationSha = await runHiddenGit(repoRoot, ['rev-parse', 'HEAD']);

    for (const cmd of options.finalVerify ?? []) {
      const check = await runVerifyCommand(repoRoot, cmd, env);
      verifyResults.push(check);
      if (!check.ok) {
        return {
          attempted: true,
          ok: false,
          baseCommit,
          integrationSha,
          ...(options.targetBranch ? { targetBranch: options.targetBranch } : {}),
          mergedNodes,
          verifyResults,
          error: `集成验收命令失败（exit=${check.exitCode}）：${cmd}`,
        };
      }
    }

    return {
      attempted: true,
      ok: true,
      baseCommit,
      integrationSha,
      ...(options.targetBranch ? { targetBranch: options.targetBranch } : {}),
      mergedNodes,
      verifyResults,
    };
  } catch (error) {
    return {
      attempted: true,
      ok: false,
      baseCommit,
      ...(options.targetBranch ? { targetBranch: options.targetBranch } : {}),
      mergedNodes,
      verifyResults,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
