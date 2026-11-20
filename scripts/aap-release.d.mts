export interface ReleaseFile {
  path: string;
  sha256: string;
  bytes: number;
}

export interface ReleaseManifest {
  version: 1;
  sha: string;
  createdAt: string;
  node: string;
  entry: { main: string; ui: string; migrations: string; core: string; sdk: string };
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
