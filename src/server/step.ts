import { readFileSync } from 'node:fs';
import { localBackend } from '@aap/core';
import { Check } from 'typebox/value';
import { stepRequest } from '../execution/step-contract.ts';
import { readSource } from '../mv/source.ts';
import { mvCapabilities } from '../mv/workflow.ts';
import { jsonlCapabilities } from '../local/workflow.ts';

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
  const output = await backend.execute(claim, AbortSignal.timeout(175000));
  process.stdout.write(JSON.stringify(output));
} catch (error) {
  console.error(error instanceof Error ? error.message : '步骤执行失败。');
  process.exitCode = 1;
}
