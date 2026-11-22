export interface ReleaseFile {
  path: string;
  sha256: string;
  bytes: number;
}

// v2 在 v1 的固定入口之外追加两个可变 Harness 层入口。两者都只在源检出里实际
// 存在且非空时才写入清单，因此 v2 清单可能只声明其中一个，也可能两个都不声明。
// `launcher` 从 v13 起写入：发行捆绑 `scripts/windows.pyw`，值恒为该路径；
// `plugins` 从 v13e 起写入：源检出存在非空 `plugins/` 时纳入，值恒为 `plugins`。
// 历史 v1 / 早期 v2 清单没有这两个字段，校验与回滚按清单自身判断。
export interface ReleaseEntry {
  main: string;
  ui: string;
  migrations: string;
  core: string;
  sdk: string;
  harness?: string;
  skills?: string;
  launcher?: string;
  plugins?: string;
}

// v2 可选的独立 UIG 产物元数据：基于 dist/uig/ 下全部已登记文件的排序路径与 SHA-256
// 确定性汇总计算；历史 v1 及不含 uig 字段的早期 v2 清单不强制要求。
export interface ReleaseUigMetadata {
  entry: string;
  fileCount: number;
  bundleSha256: string;
}

export interface ReleaseManifest {
  version: 1 | 2;
  sha: string;
  createdAt: string;
  node: string;
  entry: ReleaseEntry;
  uig?: ReleaseUigMetadata;
  dependencyLock: { path: string; sha256: string };
  files: ReleaseFile[];
}

export interface ReleasePointer {
  version: 1;
  sha: string;
  previousSha: string | null;
  activatedAt: string;
}

export interface UigReleaseManifest {
  version: 1;
  kind: 'uig';
  bundleSha256: string;
  sourceSha: string | null;
  createdAt: string;
  entry: string;
  fileCount: number;
  files: ReleaseFile[];
}

export interface UigReleasePointer {
  version: 1;
  bundleSha256: string;
  sourceSha: string | null;
  previousBundleSha256: string | null;
  activatedAt: string;
}

export function releasesRoot(root?: string): string;
export function uigReleasesRoot(root?: string): string;
export function computeUigMetadata(
  files: Iterable<Pick<ReleaseFile, 'path' | 'sha256'>>,
): ReleaseUigMetadata;
export function packRelease(options?: { root?: string; sha?: string; source?: string }):
  Promise<ReleaseManifest>;
export function verifyRelease(options?: { root?: string; sha?: string }):
  Promise<{ manifest: ReleaseManifest; folder: string; files: Map<string, ReleaseFile> }>;
export function readActive(options?: { root?: string }): Promise<ReleasePointer | null>;
export function activateRelease(options?: { root?: string; sha?: string }): Promise<ReleasePointer>;
export function rollbackRelease(options?: { root?: string }): Promise<ReleasePointer>;
export function releaseStatus(options?: { root?: string }): Promise<{
  active: ReleasePointer | null;
  previous: string | null;
  releases: Array<{ sha: string; verified: boolean }>;
}>;
export function packUigRelease(options?: { root?: string; source?: string; sha?: string }):
  Promise<UigReleaseManifest>;
export function verifyUigRelease(options?: { root?: string; bundleSha256?: string }):
  Promise<{ manifest: UigReleaseManifest; folder: string; uiDir: string; files: Map<string, ReleaseFile> }>;
export function readActiveUig(options?: { root?: string }): Promise<UigReleasePointer | null>;
export function activateUigRelease(options?: { root?: string; bundleSha256?: string }):
  Promise<UigReleasePointer>;
export function rollbackUigRelease(options?: { root?: string }): Promise<UigReleasePointer>;
export function uigReleaseStatus(options?: { root?: string }): Promise<{
  active: UigReleasePointer | null;
  previous: string | null;
  // 活动指针没有 sourceSha 时为 false，表示来源未锚定到具体提交；
  // 此时 sourceNotice 给出可直接展示的提示文本，历史字段保持不变。
  sourceAnchored: boolean;
  sourceNotice: string | null;
  releases: Array<{ bundleSha256: string; verified: boolean }>;
}>;
