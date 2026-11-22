import {
  DEEPSEEK_MODEL, SUPPORTED_HARNESSES, type HarnessId, type HarnessSpec,
} from './executor.ts';

// RSI 的四个角色。角色是权限与预算的边界：digester 只读真实 Trace，proposer
// 产出补丁，task-agent 在隔离工作树里干活，critic 只做评审、绝不改动候选。
export const RSI_ROLES = ['digester', 'proposer', 'task-agent', 'critic'] as const;
export type RsiRole = typeof RSI_ROLES[number];

// 一个角色绑定的执行入口与模型。provider 是模型供应方（例如 opendesign-go），
// 由宿主 TCB 解析，沙箱永远只拿到假凭据。costMultiplier 是该角色的费率系数。
export interface RoleBinding {
  readonly harness: HarnessId;
  readonly model: string;
  readonly provider: string;
  readonly effort?: string;
  readonly costMultiplier?: number; // 角色费率系数，默认 1
}

// Mode A：单一强模型 + 确定性审计 + 人工终审，Critic 不得自动放行。
// Mode B：Proposer 与 Task Agent 异构、且 Critic 与 Proposer 异构，允许自动评审。
export type RsiOperationMode = 'mode-a' | 'mode-b';

export interface RoleModelPolicy {
  readonly mode: RsiOperationMode;
  readonly roles: Readonly<Record<RsiRole, RoleBinding>>;
  readonly stopAfterConsecutiveFailures: number; // 默认 3（Mode A STOP 熔断器）
}

export const DEFAULT_COST_MULTIPLIER = 1;
export const DEFAULT_STOP_AFTER_CONSECUTIVE_FAILURES = 3;

// 一个绑定必须完整且可执行：harness 在白名单内，模型与 provider 都是非空字符串，
// 缺省即视为配置错误，绝不静默补默认值。
function bindingOf(role: RsiRole, value: RoleBinding): RoleBinding {
  if (!value || typeof value !== 'object') throw new Error(`角色 ${role} 的模型绑定缺失。`);
  if (!SUPPORTED_HARNESSES.includes(value.harness)) {
    throw new Error(`角色 ${role} 绑定了不受支持的执行 harness。`);
  }
  if (typeof value.model !== 'string' || value.model.trim() === '') {
    throw new Error(`角色 ${role} 必须显式绑定模型，禁止模型回退。`);
  }
  if (typeof value.provider !== 'string' || value.provider.trim() === '') {
    throw new Error(`角色 ${role} 必须显式绑定 provider，禁止执行入口回退。`);
  }
  if (value.effort !== undefined && (typeof value.effort !== 'string' || value.effort.trim() === '')) {
    throw new Error(`角色 ${role} 的思考强度必须是非空字符串。`);
  }
  if (value.costMultiplier !== undefined &&
      (!Number.isFinite(value.costMultiplier) || value.costMultiplier <= 0)) {
    throw new Error(`角色 ${role} 的费率系数必须是正数。`);
  }
  return value;
}

// 默认四角色同源同模型；调用方只能按角色整体覆盖绑定，不能只改其中一两个字段
// 而留下不自洽的组合。
export function defaultRoleModelPolicy(
  provider: string,
  overrides: Partial<Record<RsiRole, RoleBinding>> = {},
): RoleModelPolicy {
  if (typeof provider !== 'string' || provider.trim() === '') {
    throw new Error('模型策略必须显式指定 provider，禁止回退。');
  }
  const base: RoleBinding = {
    harness: 'claude-code',
    model: DEEPSEEK_MODEL,
    provider,
    effort: 'high',
    costMultiplier: DEFAULT_COST_MULTIPLIER,
  };
  const pick = (role: RsiRole): RoleBinding =>
    bindingOf(role, overrides[role] ?? base);
  const roles: Record<RsiRole, RoleBinding> = {
    digester: pick('digester'),
    proposer: pick('proposer'),
    'task-agent': pick('task-agent'),
    critic: pick('critic'),
  };
  // Mode B 要同时满足两件异构：干活与出方案的不是同一个模型/入口，且评审者与
  // 出方案者也不是同一个模型。任何一项不满足，就只能走 Mode A。
  const proposer = roles.proposer;
  const taskAgent = roles['task-agent'];
  const heterogeneous = proposer.model !== taskAgent.model || proposer.provider !== taskAgent.provider;
  const criticDistinct = roles.critic.model !== proposer.model;
  return {
    mode: heterogeneous && criticDistinct ? 'mode-b' : 'mode-a',
    roles,
    stopAfterConsecutiveFailures: DEFAULT_STOP_AFTER_CONSECUTIVE_FAILURES,
  };
}

export function roleCostMultiplier(binding: RoleBinding): number {
  return binding.costMultiplier ?? DEFAULT_COST_MULTIPLIER;
}

// 角色执行前的硬校验。任何偏差都抛中文错误；这里没有回退分支，也没有“先跑起来
// 再说”的宽容路径。
export function assertRoleHarness(
  role: RsiRole,
  spec: HarnessSpec,
  policy: RoleModelPolicy,
  actualProvider?: string,
): void {
  const expected = policy.roles[role];
  if (!expected) throw new Error(`角色 ${role} 未绑定模型策略，拒绝执行。`);
  if (!SUPPORTED_HARNESSES.includes(expected.harness)) {
    throw new Error(`角色 ${role} 绑定了不受支持的执行 harness。`);
  }
  if (spec.harness !== expected.harness) {
    throw new Error(`角色 ${role} 必须使用 harness ${expected.harness}，实际为 ${spec.harness}；禁止静默回退。`);
  }
  if (spec.model !== expected.model) {
    throw new Error(`角色 ${role} 必须显式使用模型 ${expected.model}，实际为 ${spec.model}；禁止模型回退。`);
  }
  if (actualProvider !== undefined && actualProvider !== expected.provider) {
    throw new Error(`角色 ${role} 必须使用 provider ${expected.provider}，实际为 ${actualProvider}；禁止执行入口回退。`);
  }
  if (expected.effort !== undefined && (spec.effort ?? expected.effort) !== expected.effort) {
    throw new Error(`角色 ${role} 的思考强度必须是 ${expected.effort}，实际为 ${spec.effort}；禁止静默降级。`);
  }
}

// Mode A 的 STOP 熔断器：连续失败达到阈值即停，交人工处理。Mode B 不启用。
export function shouldTriggerStopBreaker(
  mode: RsiOperationMode,
  consecutiveFailures: number,
  threshold = DEFAULT_STOP_AFTER_CONSECUTIVE_FAILURES,
): boolean {
  if (mode !== 'mode-a') return false;
  if (!Number.isFinite(consecutiveFailures)) return false;
  return consecutiveFailures >= threshold;
}

// 只有 Mode B 允许 Critic 自动放行；Mode A 必须走确定性审计加人工终审。
export function canAutoApproveWithCritic(policy: RoleModelPolicy): boolean {
  return policy.mode === 'mode-b';
}

// 永久不可自改的 TCB 红线。以 / 结尾的是目录前缀，其余是精确文件路径。
//
// 工程检查器（`scripts/check-docs.mjs`、`scripts/check-harness.mjs`）必须与发布脚本
// 同级受保护：它们是验收判据本身，任何候选（RSI 或 `agent.code-worktree.v1`）只要
// 能改这两份脚本，就能把自己改成「永远通过」。验收侧还会额外做受控副本比对，
// 见 `src/orchestration/code-workflow.ts` 的 `assertVerifierScriptsTrusted`。
//
// M4（v13）追加：零停机迁移静态门禁（`check-migration-safety.mjs`）与它守护的
// 多 Worker 注册表、域插件沙箱、受控优化器护栏。这些文件一旦可被候选改写，
// 「迁移不许破坏滚动升级」「插件必须沙箱化」「优化器不得放宽统计门禁」三条
// 硬边界就都退化成候选自己给自己签发的许可。
export const TCB_IMMUTABLE_PATHS: readonly string[] = [
  'scripts/rsi-eval.mjs',
  'scripts/aap-release.mjs',
  'scripts/aap-release.d.mts',
  'scripts/windows.pyw',
  'scripts/check-docs.mjs',
  'scripts/check-harness.mjs',
  'scripts/check-migration-safety.mjs',
  'src/rsi/runner.ts',
  'src/rsi/review.ts',
  'src/rsi/store.ts',
  'src/rsi/executor.ts',
  'src/rsi/ledger-executor.ts',
  'src/rsi/policy.ts',
  'src/rsi/llm-proxy.ts',
  'src/rsi/experiments.ts',
  'src/rsi/archive.ts',
  'src/rsi/anti-hack.ts',
  'src/rsi/meta-loop.ts',
  'src/rsi/bench-runner.ts',
  'src/rsi/stats-gate.ts',
  'src/rsi/plugin-sandbox.ts',
  'src/rsi/digester.ts',
  'src/postgres/ledger.ts',
  'src/postgres/migrate.ts',
  'src/postgres/approvals.ts',
  'src/postgres/context.ts',
  'src/postgres/rerun.ts',
  'src/postgres/auto-policy.ts',
  'src/postgres/workers.ts',
  'src/plugins/registry.ts',
  'src/rsi/optimizer-policy.ts',
  'src/orchestration/code-workflow.ts',
  // M5（v14c）：集成合流与上线前全量回归门禁本身。它是 AAP 里唯一写 `main` 的入口，
  // 一个能改它的候选就能绕过「隔离合流 + 再整合强制再评审 + 六项全量回归 + CAS 推进」
  // 的全部门禁，直接把任意代码推进生产分支。因此它必须比其它源码更早被钉死。
  'src/orchestration/integration.ts',
  // M5 Wave 3A-Fix（P1-11）：M5 控制面的另外两块同样在信任边界上，缺一块整条链就断：
  //  - `track-preview.ts` 负责把开发版本起在自己的端口 / schema / 产物目录上。改它就能
  //    让预览写进 public 或生产端口，把「互不干扰的并行试跑」变成线上事故；
  //  - `dev-tracks.ts` 是轨道与批次的唯一写入口与准入守卫。改它就能把任意轨道标成
  //    verified / integrated，让未评审的代码拿到合法通行证。
  'src/orchestration/track-preview.ts',
  'src/postgres/dev-tracks.ts',
  'src/execution/external-action.ts',
  'src/execution/authority-adapters.ts',
  // M4 Wave 3A（P1-11）：开放领域插件目录 `plugins/<id>/`（`plugin.json` 清单 +
  // `run.mjs` 入口）是运行期执行面。它与可变 Harness 层不同，不在任何 RSI 作用域
  // 白名单内，只能由人工工单修改；一旦候选能改写入口或清单里的 `entrySha256`，
  // 就能绕过插件审查，把任意代码塞进平台执行链。因此整个目录前缀列为 TCB 红线。
  'plugins/',
  'migrations/',
  '.claude/',
];

const TCB_SET = new Set(TCB_IMMUTABLE_PATHS.map(path => path.toLowerCase()));
const TCB_PREFIXES = TCB_IMMUTABLE_PATHS
  .filter(path => path.endsWith('/'))
  .map(path => path.toLowerCase());

// 归一化仓库相对路径。非法形态（反斜杠、绝对路径、盘符、`.`/`..`/空段、空串）
// 一律返回 undefined，调用方按“受保护”处理，绝不猜测用户意图。
function normalizeRelativePath(relativePath: string): string | undefined {
  if (typeof relativePath !== 'string') return undefined;
  const value = relativePath.trim();
  if (value === '') return undefined;
  if (value.includes('\\')) return undefined;
  if (value.startsWith('/') || value.startsWith('//')) return undefined;
  if (/^[A-Za-z]:/.test(value)) return undefined;
  const segments = value.split('/');
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) return undefined;
  // Windows 与 mac 默认大小写不敏感，红线比较统一按小写，宁可多拦不可漏拦。
  return segments.join('/').toLowerCase();
}

// 受保护指：路径非法，或命中 TCB 清单的精确路径/目录前缀。返回值 true 表示
// RSI 不得自改该文件。
export function isTcbProtected(relativePath: string): boolean {
  const normalized = normalizeRelativePath(relativePath);
  if (normalized === undefined) return true;
  if (TCB_SET.has(normalized)) return true;
  return TCB_PREFIXES.some(prefix => normalized.startsWith(prefix));
}

// 自改进只能落在受限的可变层：general 训练通用 harness 资产，repo-aap 训练本仓库
// 资产，uig 承载工作台受控自迭代，business 预留给 M3 业务 Task-Agent Harness 子轨。
// 任何越界、任何 TCB 命中都直接拒绝。
export type HarnessScopeLayer = 'general' | 'repo-aap' | 'uig' | 'business';

const MUTABLE_PREFIXES: Readonly<Record<HarnessScopeLayer, readonly string[]>> = {
  general: ['harness/general/'],
  'repo-aap': ['harness/repo-aap/', '.agents/skills/'],
  uig: ['apps/uig/src/'],
  business: ['harness/business/'],
};

export function isMutableHarnessPath(relativePath: string, layer: HarnessScopeLayer): boolean {
  if (isTcbProtected(relativePath)) return false;
  const normalized = normalizeRelativePath(relativePath);
  if (normalized === undefined) return false;
  const prefixes = MUTABLE_PREFIXES[layer];
  if (!prefixes) return false;
  return prefixes.some(prefix => normalized.startsWith(prefix));
}
