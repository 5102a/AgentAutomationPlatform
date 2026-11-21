import type { JsonObject } from '@aap/core';
import { Type, type Static } from 'typebox';

export const uuid = Type.String({ pattern: '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$' });
const seconds = Type.Integer({ minimum: 20, maximum: 35 });
const version = Type.Integer({ minimum: 1, maximum: 999999 });
export const clipInput = Type.Object({ targetSeconds: seconds }, { additionalProperties: false });
// Raw JSON Lines stay strings so the domain parser is the only place that decides
// what an accepted line is. Size and line limits are enforced before any work.
export const jsonlInput = Type.Object({
  lines: Type.Array(Type.String({ minLength: 1, maxLength: 1024 }), { minItems: 1, maxItems: 200 }),
}, { additionalProperties: false });
const goalText = Type.String({ minLength: 1, maxLength: 1500, pattern: '\\S' });
const goalItems = Type.Array(goalText, { minItems: 1, maxItems: 12 });
export const goalBody = Type.Object({ objective: goalText, acceptance: goalItems,
  constraints: Type.Optional(goalItems) }, { additionalProperties: false });
export const workflowInput = Type.Unsafe<JsonObject>({ type: 'object' });
export const submitBody = Type.Object({
  workflow: Type.String({ minLength: 1, maxLength: 100 }),
  title: Type.String({ minLength: 1, maxLength: 100 }),
  input: workflowInput,
  goal: Type.Optional(goalBody),
}, { additionalProperties: false });
export const replanBody = Type.Object({ version, input: workflowInput, goal: Type.Optional(goalBody) }, { additionalProperties: false });
export const decisionBody = Type.Object({
  version,
  sha256: Type.String({ pattern: '^[a-f0-9]{64}$' }),
  decision: Type.Union([Type.Literal('accept'), Type.Literal('reject')]),
}, { additionalProperties: false });

export type Submit = Static<typeof submitBody>;
export type Replan = Static<typeof replanBody>;
