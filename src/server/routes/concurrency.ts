import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type {
  ConcurrencyConfigView, ConcurrencyPointView, ConcurrencyPresetIdView,
  ConcurrencyPresetView, ConcurrencyProfileSnapshotView, ResolvedPointPolicyView,
} from '@aap/sdk';
import {
  CONCURRENCY_PRESETS, listConcurrencyPoints, parseConcurrencyConfig, resolvePointPolicy,
  type ConcurrencyConfig,
} from '../../orchestration/concurrency-profile.ts';
import { isPlainObject, noStore, prefix, type ApiContext } from './shared.ts';

// ---------------------------------------------------------------------------
// 并发档位配置中心 HTTP 路由（受 `src/server/routes/` TCB 前缀保护）。
//
// 提供三档预设（low / medium / high）与 custom 自定义配置的持久化读写与点位解析：
// - `GET  /api/v1/concurrency-profile`         读取当前生效快照与只读预设/点位表；
// - `PUT  /api/v1/concurrency-profile`         严格校验并原子落盘保存配置；
// - `POST /api/v1/concurrency-profile/resolve` 按当前生效配置 + 可选单次覆写解析单点位策略。
//
// 持久化文件落在 `artifactDir` 同级目录（`concurrency-profile.json`），采用同目录
// 临时文件 + `rename` 原子替换。文件不存在时回落为内置默认 `{ mode: 'medium' }`
// （`source: 'builtin'`）；文件存在但损坏或非法时 fail-closed 报错，绝不静默覆盖。
// ---------------------------------------------------------------------------

interface StoredConcurrencyProfile {
  readonly config: ConcurrencyConfig;
  readonly updatedAt: string;
  readonly source: 'builtin' | 'configured';
}

const DEFAULT_BUILTIN_CONFIG: ConcurrencyConfig = parseConcurrencyConfig({ mode: 'medium' });

function toConfigView(config: ConcurrencyConfig): ConcurrencyConfigView {
  const overridesEntries = Object.entries(config.pointOverrides);
  const pointOverrides = overridesEntries.length > 0
    ? Object.fromEntries(overridesEntries.map(([key, value]) => [key, { ...value }]))
    : undefined;
  return {
    mode: config.mode,
    ...(config.basePreset !== undefined ? { basePreset: config.basePreset } : {}),
    ...(config.custom !== undefined ? { custom: { ...config.custom } } : {}),
    ...(pointOverrides !== undefined ? { pointOverrides } : {}),
  };
}

function buildSnapshot(stored: StoredConcurrencyProfile): ConcurrencyProfileSnapshotView {
  const presets = Object.fromEntries(
    (Object.keys(CONCURRENCY_PRESETS) as ConcurrencyPresetIdView[]).map(id => [
      id,
      { ...CONCURRENCY_PRESETS[id] } satisfies ConcurrencyPresetView,
    ]),
  ) as Record<ConcurrencyPresetIdView, ConcurrencyPresetView>;
  const points: ConcurrencyPointView[] = listConcurrencyPoints().map(point => ({ ...point }));
  return {
    config: toConfigView(stored.config),
    presets,
    points,
    updatedAt: stored.updatedAt,
    source: stored.source,
  };
}

function profileFilePath(artifactDir: string): string {
  return join(dirname(resolve(artifactDir)), 'concurrency-profile.json');
}

async function readStoredProfile(filePath: string, bootTimestamp: string): Promise<StoredConcurrencyProfile> {
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { config: DEFAULT_BUILTIN_CONFIG, updatedAt: bootTimestamp, source: 'builtin' };
    }
    throw error;
  }
  const raw: unknown = JSON.parse(text);
  if (!isPlainObject(raw) || typeof raw.updatedAt !== 'string' || raw.updatedAt.trim() === '') {
    throw new Error('持久化的并发配置文件结构损坏，拒绝静默回退。');
  }
  const config = parseConcurrencyConfig(raw.config);
  return { config, updatedAt: raw.updatedAt, source: 'configured' };
}

async function writeStoredProfile(
  filePath: string,
  config: ConcurrencyConfig,
  updatedAt: string,
): Promise<StoredConcurrencyProfile> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tempPath = join(dir, `.concurrency-profile-${randomUUID()}.tmp`);
  const payload = JSON.stringify({ config: toConfigView(config), updatedAt }, null, 2) + '\n';
  try {
    await writeFile(tempPath, payload, 'utf8');
    await rename(tempPath, filePath);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
  return { config, updatedAt, source: 'configured' };
}

export function registerConcurrencyRoutes(app: FastifyInstance, context: ApiContext): void {
  const filePath = profileFilePath(context.options.artifactDir);
  const bootTimestamp = new Date().toISOString();

  app.get(`${prefix}/concurrency-profile`, async (_, reply) => {
    const stored = await readStoredProfile(filePath, bootTimestamp);
    return noStore(reply).send(buildSnapshot(stored));
  });

  app.put(`${prefix}/concurrency-profile`, async (request, reply) => {
    let parsed: ConcurrencyConfig;
    try {
      parsed = parseConcurrencyConfig(request.body);
    } catch (error) {
      return reply.code(400).send({
        message: error instanceof Error ? error.message : '并发配置校验失败。',
      });
    }
    const saved = await writeStoredProfile(filePath, parsed, new Date().toISOString());
    return noStore(reply).send(buildSnapshot(saved));
  });

  app.post(`${prefix}/concurrency-profile/resolve`, async (request, reply) => {
    if (!isPlainObject(request.body)) {
      return reply.code(400).send({ message: '请求体必须是对象，且包含已登记的 pointId。' });
    }
    const { pointId, runOverride, ...extra } = request.body;
    const unknownKeys = Object.keys(extra);
    if (unknownKeys.length > 0) {
      return reply.code(400).send({ message: `解析请求包含未登记字段：${unknownKeys.join('、')}。` });
    }
    if (typeof pointId !== 'string' || pointId.trim() === '') {
      return reply.code(400).send({ message: 'pointId 必须是非空字符串。' });
    }
    const stored = await readStoredProfile(filePath, bootTimestamp);
    try {
      const resolved: ResolvedPointPolicyView = resolvePointPolicy(
        stored.config,
        pointId.trim(),
        runOverride,
      );
      return noStore(reply).send(resolved);
    } catch (error) {
      return reply.code(400).send({
        message: error instanceof Error ? error.message : '并发点位策略解析失败。',
      });
    }
  });
}
