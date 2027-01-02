import type { ReleaseManifest } from '../src/cli/update-engine.ts';

export function sha256File(filePath: string): Promise<string>;
export function sha256NormalizedTextFile(filePath: string): Promise<string>;
export const DARWIN_HELPER_PATHS: readonly string[];

export function packBundle(options?: {
  readonly root?: string;
  readonly outDir?: string;
  readonly releaseTag?: string;
  readonly gitSha?: string;
  readonly only?: readonly string[];
  readonly requireDarwinHelper?: boolean;
}): Promise<{
  readonly manifestPath: string;
  readonly manifest: ReleaseManifest;
}>;

export function verifyBundle(bundleDir: string): Promise<{
  readonly ok: true;
  readonly release: string;
  readonly verifiedAssets: number;
  readonly manifest: ReleaseManifest;
}>;
