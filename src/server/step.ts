import { readFileSync } from 'node:fs';
import { localBackend } from '@aap/core';
import { Check } from 'typebox/value';
import { stepRequest } from '../execution/step-contract.ts';
import { readSource } from '../mv/source.ts';
import { mvCapabilities } from '../mv/workflow.ts';

try {
  const request: unknown = JSON.parse(readFileSync(0, 'utf8'));
  if (!Check(stepRequest, request)) throw new Error('无效的步骤执行请求。');
  const { options, claim } = request;
  const source = await readSource(options.runRoot, options.title);
  const backend = localBackend(mvCapabilities(source, options.artifactDir, options));
  const output = await backend.execute(claim, AbortSignal.timeout(175000));
  process.stdout.write(JSON.stringify(output));
} catch (error) {
  console.error(error instanceof Error ? error.message : '步骤执行失败。');
  process.exitCode = 1;
}
