import { readFileSync } from 'node:fs';
import { localBackend } from '@aap/core';
import { Check } from 'typebox/value';
import { stepRequest } from '../execution/step-contract.ts';
import { readSource } from '../mv/source.ts';
import { mvCapabilities } from '../mv/workflow.ts';
import { jsonlCapabilities } from '../local/workflow.ts';

/**
 * 单步执行的默认超时（毫秒）。
 *
 * 媒体类步骤（截取、渲染、验收）本身就要跑上分钟级，175 秒是实测覆盖完整 ACP
 * 短片步骤的下界。它此前是写在调用点里的魔法数，运维调整时只能改代码再发版；
 * 现可由 `AAP_STEP_TIMEOUT_MS` 覆盖。
 */
export const DEFAULT_STEP_TIMEOUT_MS = 175_000;

/**
 * 解析 `AAP_STEP_TIMEOUT_MS`：只接受正的安全整数。
 *
 * 非法值（空串、小数、负数、`Infinity`、超安全整数）一律**回落默认值**而不是抛错：
 * 这是每个步骤都要读的环境变量，一个手误不该让整条执行链在派单后才失败。由于
 * `AbortSignal.timeout` 接受 0 与负数（立即中断），范围下界必须是 1。
 */
export function resolveStepTimeoutMs(raw: string | undefined = process.env.AAP_STEP_TIMEOUT_MS): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_STEP_TIMEOUT_MS;
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed < 1) return DEFAULT_STEP_TIMEOUT_MS;
  return parsed;
}

try {
  const request: unknown = JSON.parse(readFileSync(0, 'utf8'));
  if (!Check(stepRequest, request)) throw new Error('无效的步骤执行请求。');
  const { options, claim } = request;
  // Non-ACP work never reads the ACP source or runs media tools; only ACP
  // capabilities need the confirmed run root.
  const isAap = claim.capability.startsWith('mv.');
  const source = isAap ? await readSource(options.runRoot, options.title) : null;
  const capabilities = new Map([
    ...(source ? mvCapabilities(source, options.artifactDir, options) : []),
    ...jsonlCapabilities(options.artifactDir),
  ]);
  const backend = localBackend(capabilities);
  const output = await backend.execute(claim, AbortSignal.timeout(resolveStepTimeoutMs()));
  process.stdout.write(JSON.stringify(output));
} catch (error) {
  console.error(error instanceof Error ? error.message : '步骤执行失败。');
  process.exitCode = 1;
}
