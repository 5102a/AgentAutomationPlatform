import type { JsonObject } from '@aap/core';
import { Type, type Static } from 'typebox';
import { uuid } from '../contracts.ts';

export const jsonObject = Type.Unsafe<JsonObject>({ type: 'object' });
const path = Type.String({ minLength: 1, maxLength: 8192 });
const options = Type.Object({
  runRoot: path, title: Type.String({ minLength: 1, maxLength: 100 }),
  artifactDir: path, ffmpeg: path, ffprobe: path,
});

export const stepRequest = Type.Object({
  options,
  claim: Type.Object({
    taskId: uuid, stepId: uuid, key: Type.String({ minLength: 1 }),
    capability: Type.String({ minLength: 1 }),
    version: Type.Integer({ minimum: 1 }), attempt: Type.Integer({ minimum: 1 }),
    input: jsonObject,
    goal: Type.Optional(jsonObject),
    upstreams: Type.Record(Type.String(), Type.Object({ stepId: uuid, output: jsonObject })),
  }),
});

export type StepOptions = Static<typeof options>;
