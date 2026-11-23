import { readFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { UigReleaseInfo } from '@aap/sdk';

/**
 * 独立 UIG 发版通道的活动指针（`GET /api/v1/version` 的 `uig` 字段）。
 *
 * 事实来源只有一个：`scripts/aap-release.mjs` 的 `activateUigRelease` /
 * `rollbackUigRelease` 写进 `<宿主根>/.local/releases/uig-active.json` 的那份指针。
 * 这里**逐字映射**它的字段（`bundleSha256` / `previousBundleSha256` / `sourceSha` /
 * `activatedAt`），不新增、不改名、不做推断：看板展示的必须是运算真实写入的值。
 *
 * 两处如实性约定：
 * - 它报告的是**指针本身**，不是「本进程正在服务的那份 UI」。指针切换后仍需重启
 *   服务，UI 目录才会真正换掉（见 `scripts/windows.pyw` 的 `AAP_UI_DIR` 注入）。
 * - 指针缺失、不可读或格式不合法时一律返回 `null`，绝不抛错：版本回执是只读的
 *   旁路信息，任何情况下都不能让 `/api/v1/version` 变成 500。
 */

const DIGEST = /^[a-f0-9]{64}$/;
const SHA40 = /^[a-f0-9]{40}$/;

/**
 * 可选文本字段的统一归一口径：`null` / `undefined` 都表示「未给出」并归一成 `null`；
 * 一旦给出就必须是字符串，且（提供了 `pattern` 时）匹配该正则。
 *
 * 三个可选字段（`previousBundleSha256` / `sourceSha` / `activatedAt`）此前各写一遍
 * 这段判定，三份条件写得略有出入（其中一处漏掉 `typeof` 判断就会把数字读成字符串）；
 * 收敛到单一切点后，任何新增字段都不可能只校验一半。失败用判别联合表达，避免调用方
 * 从 `null` 值里猜「未给出」还是「非法」。
 */
type NullableText = { readonly ok: true; readonly value: string | null } | { readonly ok: false };

function nullableText(value: unknown, pattern?: RegExp): NullableText {
  if (value === null || value === undefined) return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false };
  if (pattern !== undefined && !pattern.test(value)) return { ok: false };
  return { ok: true, value };
}

/**
 * 指针文件的默认位置。
 *
 * 优先级：
 * 1. `AAP_UIG_ACTIVE_FILE`（绝对路径）：预览实例与隔离测试需要一个**显式**的指针，
 *    绝不能把宿主上生产 UIG 的指针当成自己的；
 * 2. 发行模式下的宿主根：启动器注入的 `AAP_RELEASE_ROOT` 是**不可变**发行目录
 *    `<宿主根>/.local/releases/<sha>`，可写的 `.local/` 在它三层之上（与
 *    `scripts/windows.pyw` 的 `resolve_root` 同一口径）；发行目录内不存在该文件，
 *    绝不把 `.local/` 建进不可变目录；
 * 3. 其余情况（源码运行、预览实例）用调用方给的仓库根，缺省 cwd。
 */
export function defaultUigActiveFile(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string {
  const explicit = (env.AAP_UIG_ACTIVE_FILE ?? '').trim();
  if (explicit !== '' && isAbsolute(explicit)) return explicit;
  const hostRoot = hostRootOf(env.AAP_RELEASE_ROOT, cwd);
  return join(hostRoot, '.local', 'releases', 'uig-active.json');
}

/**
 * 从 `AAP_RELEASE_ROOT` 推出可写的宿主根。只有「`…/.local/releases/<段>`」这一种
 * 形态才上推三层，其余取值（未设置、空串、相对路径、普通目录）一律回退到 cwd：
 * 猜错的代价是把别人的 `.local/` 当自己的，这里宁可什么都不读。
 */
export function hostRootOf(releaseRoot: string | undefined, cwd: string = process.cwd()): string {
  if (typeof releaseRoot !== 'string') return resolve(cwd);
  const trimmed = releaseRoot.trim();
  if (trimmed === '' || !isAbsolute(trimmed)) return resolve(cwd);
  const folder = resolve(trimmed);
  const releases = dirname(folder);
  const local = dirname(releases);
  if (basename(releases) !== 'releases' || basename(local) !== '.local') return resolve(cwd);
  return dirname(local);
}

/**
 * 只读解析活动指针。任何失败（不存在、非普通文件、非法 JSON、字段不合约定）都
 * 返回 `null`：只读旁路信息绝不阻断版本回执，也绝不把半截数据传给看板。
 */
export async function readUigReleaseInfo(file: string): Promise<UigReleaseInfo | null> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch {
    return null;
  }
  let pointer: unknown;
  try {
    pointer = JSON.parse(raw);
  } catch {
    return null;
  }
  return asUigReleaseInfo(pointer);
}

/**
 * 指针形状校验，与 `scripts/aap-release.mjs` 的 `readActiveUig` 同口径，但**不抛错**：
 * 版本 1、`bundleSha256` 为 64 位小写 SHA-256、前一摘要为空或同规格、
 * `sourceSha` 为空或 40 位小写 SHA、`activatedAt` 为空或字符串。
 */
export function asUigReleaseInfo(pointer: unknown): UigReleaseInfo | null {
  if (!pointer || typeof pointer !== 'object' || Array.isArray(pointer)) return null;
  const record = pointer as Record<string, unknown>;
  if (record.version !== 1) return null;
  const bundleSha256 = record.bundleSha256;
  if (typeof bundleSha256 !== 'string' || !DIGEST.test(bundleSha256)) return null;
  const previous = nullableText(record.previousBundleSha256, DIGEST);
  const sourceSha = nullableText(record.sourceSha, SHA40);
  const activatedAt = nullableText(record.activatedAt);
  if (!previous.ok || !sourceSha.ok || !activatedAt.ok) return null;
  return {
    bundleSha256,
    previousBundleSha256: previous.value,
    sourceSha: sourceSha.value,
    activatedAt: activatedAt.value,
  };
}
