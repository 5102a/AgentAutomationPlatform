export interface ReleaseFile {
  path: string;
  sha256: string;
  bytes: number;
}

// v2 在 v1 的固定入口之外追加两个可变 Harness 层入口。两者都只在源检出里实际
// 存在且非空时才写入清单，因此 v2 清单可能只声明其中一个，也可能两个都不声明。
export interface ReleaseEntry {
  main: string;
  ui: string;
  migrations: string;
  core: string;
  sdk: string;
  harness?: string;
  skills?: string;
}

export interface ReleaseManifest {
  version: 1 | 2;
  sha: string;
  createdAt: string;
  node: string;
  entry: ReleaseEntry;
  dependencyLock: { path: string; sha256: string };
  files: ReleaseFile[];
}

export interface ReleasePointer {
  version: 1;
  sha: string;
  previousSha: string | null;
  activatedAt: string;
}

export function releasesRoot(root?: string): string;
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
