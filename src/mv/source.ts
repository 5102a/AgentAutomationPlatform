import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { Type } from 'typebox';
import { Check } from 'typebox/value';

const sha256 = Type.String({ pattern: '^[a-f0-9]{64}$' });
const proposalSchema = Type.Object({
  mv: Type.Object({ path: Type.String({ minLength: 1 }), sha256 }),
  proposal_digest: sha256,
  scope: Type.Literal('full'),
  aspect_ratio: Type.Union([Type.Literal('9:16'), Type.Literal('16:9')]),
});
const attachmentSchema = Type.Object({
  schema: Type.Literal('mv-attach-receipt-v1'),
  video: Type.Object({ sha256 }),
  aspect_ratio: Type.Union([Type.Literal('9:16'), Type.Literal('16:9')]),
  confirmation: Type.Object({
    decision: Type.Literal('approve'),
    mv_sha256: sha256,
    proposal_digest: sha256,
    confirmed_at: Type.String(),
  }),
});
const clipsSchema = Type.Object({
  schema: Type.Literal('mv-clips-v1'), mv_sha256: sha256,
  clips: Type.Array(Type.Object({
    clip_id: Type.String({ minLength: 1 }),
    start_sec: Type.Number({ minimum: 0 }), end_sec: Type.Number({ exclusiveMinimum: 0 }),
    lines: Type.Array(Type.String(), { minItems: 1 }),
    subtitles_burned: Type.Literal(true),
  }), { minItems: 1, maxItems: 20 }),
});

async function asset(root: string, name: string) {
  if (isAbsolute(name)) throw new Error('ACP 产物引用必须是相对路径。');
  const path = await realpath(resolve(root, name));
  const rel = relative(root, path);
  if (rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)) {
    throw new Error('ACP 产物引用超出运行目录。');
  }
  return path;
}

export interface Candidate {
  id: string;
  start: number;
  end: number;
  lineCount: number;
}

export async function readSource(dir: string, title: string) {
  const root = await realpath(dir);
  const json = async (file: string): Promise<unknown> => JSON.parse(await readFile(await asset(root, file), 'utf8'));
  const [proposal, attachment] = await Promise.all([
    json('proposal/proposal.json'), json('attach/attach-receipt.json'),
  ]);
  if (!Check(proposalSchema, proposal) || !Check(attachmentSchema, attachment)) {
    throw new Error('缺少有效的 ACP 成片提议或人工确认回执。');
  }
  const sha = proposal.mv.sha256;
  if (attachment.aspect_ratio !== proposal.aspect_ratio || attachment.video.sha256 !== sha || attachment.confirmation.mv_sha256 !== sha ||
      attachment.confirmation.proposal_digest !== proposal.proposal_digest ||
      !Number.isFinite(Date.parse(attachment.confirmation.confirmed_at))) {
    throw new Error('ACP 人工确认回执与成片版本不一致。');
  }
  const [path, clips] = await Promise.all([
    asset(root, proposal.mv.path), json(`clips/${sha.slice(0, 12)}/clips.json`),
  ]);
  if (!Check(clipsSchema, clips) || clips.mv_sha256 !== sha) {
    throw new Error('ACP 候选片段与已确认母片不一致。');
  }
  const candidates = clips.clips.map(({ clip_id, start_sec, end_sec, lines }) => ({
    id: clip_id, start: start_sec, end: end_sec, lineCount: lines.length,
  }));
  const sourceRef = createHash('sha256').update(JSON.stringify([sha, attachment.aspect_ratio, candidates])).digest('hex');
  return { title, path, sha256: sha, sourceRef, aspect: attachment.aspect_ratio,
    confirmedAt: attachment.confirmation.confirmed_at, candidates };
}

export type Source = Awaited<ReturnType<typeof readSource>>;

export function chooseRange(candidates: readonly Candidate[], targetSeconds: number) {
  const ranked = candidates.map(candidate => ({
    ...candidate, seconds: Math.round((candidate.end - candidate.start) * 1000) / 1000,
  })).filter(candidate => candidate.seconds >= 20 && candidate.seconds <= 35)
    .sort((a, b) => Math.abs(a.seconds - targetSeconds) - Math.abs(b.seconds - targetSeconds) || a.start - b.start);
  if (!ranked[0]) throw new Error('ACP 已登记的完整歌词候选中没有 20 至 35 秒的片段。');
  return ranked[0];
}
