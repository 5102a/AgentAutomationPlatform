import { Type } from 'typebox';

export const VERIFY_CHECKS = ['check', 'docs-check', 'harness-check', 'build'] as const;
export type VerifyCheck = typeof VERIFY_CHECKS[number];

export const verifyCheck = Type.Union([
  Type.Literal('check'),
  Type.Literal('docs-check'),
  Type.Literal('harness-check'),
  Type.Literal('build'),
]);
