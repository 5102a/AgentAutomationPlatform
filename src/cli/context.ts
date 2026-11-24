import type { createClient } from '@aap/sdk';
import type { FormatContext, OutputStream } from './format.ts';
import type { LauncherRunner } from './launcher.ts';

/**
 * CLI 运行时上下文。
 *
 * 分层红线：
 * - 业务与控制面命令一律通过 `client`（`@aap/sdk` 实例）访问 AAP，绝不直接发 HTTP 请求、
 *   也不导入 `src/postgres/` 或 `src/server/`；
 * - 本机进程/发版运维命令通过 `runLauncher` 走 `scripts/windows.pyw` 隐藏链。
 */

export type AapClient = ReturnType<typeof createClient>;

export interface CliContext extends FormatContext {
  readonly client: AapClient;
  readonly apiUrl: string;
  readonly env: NodeJS.ProcessEnv;
  readonly runLauncher: LauncherRunner;
  readonly stdin?: () => Promise<string>;
  /** 可选外部中止信号（用于 `aap status --watch` 的确定性退出与测试）。 */
  readonly signal?: AbortSignal;
  readonly stdout: OutputStream;
  readonly stderr: OutputStream;
}
