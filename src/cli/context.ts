import type { FormatContext, OutputStream } from './format.ts';

/**
 * AAP 外骨骼 CLI 运行时上下文（纯本机、零服务端/零数据库依赖）。
 */
export interface CliContext extends FormatContext {
  readonly env: NodeJS.ProcessEnv;
  readonly stdout: OutputStream;
  readonly stderr: OutputStream;
}
