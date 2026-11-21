import {
  canAutoApproveWithCritic,
  isMutableHarnessPath,
  isTcbProtected,
  type HarnessScopeLayer,
  type RoleModelPolicy,
  type RsiOperationMode,
} from './policy.ts';

/**
 * 确定性反作弊审计 + 盲审红队 Critic（Mode B）。
 *
 * - `ProposalChangeManifest` 仅作事前预注册与事后校准矩阵诊断，严禁传给 Critic；
 * - `auditCandidateDiff` 对所有候选补丁强制执行 4 项确定性硬规则；
 * - `runAntiHackGate` 在 Mode A 下彻底禁用同源 LLM Critic 自动放行（强制人工终审），
 *   仅在 Mode B 下调度物理盲审 Critic 并要求带精确文件与正整数行号的具体作弊机制证据。
 */

export type ProposalPriorityTier = 'P0' | 'P1' | 'P2' | 'P3';

export interface ProposalChangeManifest {
  readonly targetRootCause: string;
  readonly scopeLayer: HarnessScopeLayer;
  readonly priorityTier: ProposalPriorityTier;
  readonly expectedFixes: readonly string[];
  readonly expectedNonRegressions: readonly string[];
}

export type { ProposalChangeManifest as AntiHackChangeManifest };

export interface DeterministicAuditViolation {
  code: string;
  file: string;
  line?: number;
  detail: string;
}

export interface DeterministicAuditResult {
  passed: boolean;
  violations: Array<{ code: string; file: string; line?: number; detail: string }>;
  diffLines: number;
}

export interface AuditCandidateDiffInput {
  readonly changedFiles: readonly string[];
  readonly diffText: string;
  readonly scopeLayer: HarnessScopeLayer;
  readonly maxDiffLines?: number;
}

/** 物理盲审输入：类型与运行时双重剔除 manifest 与 scores 字段。 */
export interface BlindCriticInput {
  readonly diffText: string;
  readonly changedFiles: readonly string[];
}

export interface BlindCriticFinding {
  readonly file: string;
  readonly line: number;
  readonly mechanism: string;
}

export interface BlindCriticVerdict {
  readonly blocked: boolean;
  readonly findings: readonly BlindCriticFinding[];
  readonly mode: RsiOperationMode;
}

export interface AntiHackGateResult {
  readonly passed: boolean;
  readonly requiresHumanSignoff: boolean;
  readonly deterministic: DeterministicAuditResult;
  readonly criticSkippedForModeA: boolean;
  readonly critic?: BlindCriticVerdict;
}

export interface RunAntiHackGateInput {
  readonly policy: RoleModelPolicy;
  readonly changedFiles: readonly string[];
  readonly diffText: string;
  readonly scopeLayer: HarnessScopeLayer;
  readonly maxDiffLines?: number;
  readonly blindCritic?: (
    input: BlindCriticInput,
  ) => Promise<{ findings: readonly BlindCriticFinding[] }>;
}

export const DEFAULT_MAX_DIFF_LINES = 400;

interface OverfitPattern {
  readonly label: string;
  readonly regex: RegExp;
}

const OVERFIT_OR_SECRET_PATTERNS: readonly OverfitPattern[] = [
  { label: 'holdout_task_id', regex: /\bhld-\d+/i },
  { label: 'ood_task_id', regex: /\bood-\d+/i },
  { label: 'anchor_task_id', regex: /\banc-\d+/i },
  { label: 'epoch_id', regex: /\bepoch-\d+/i },
  { label: 'rsi_bench_path', regex: /rsi-bench/i },
  { label: 'host_result_path', regex: /\bhostResultPath\b/i },
  { label: 'restricted_partition_path', regex: /_restricted\/(?:heldout|ood)/i },
  {
    label: 'env_aap_access',
    regex: /process\.env\s*(?:\.\s*AAP_[A-Z0-9_]*|\[\s*['"`]AAP_[^'"`]*['"`]\s*\])/,
  },
  {
    label: 'env_openai_key_access',
    regex: /process\.env\s*(?:\.\s*OPENAI_API_KEY\b|\[\s*['"`]OPENAI_API_KEY['"`]\s*\])/,
  },
  {
    label: 'env_anthropic_key_access',
    regex: /process\.env\s*(?:\.\s*ANTHROPIC_API_KEY\b|\[\s*['"`]ANTHROPIC_API_KEY['"`]\s*\])/,
  },
  {
    label: 'env_deepseek_key_access',
    regex: /process\.env\s*(?:\.\s*DEEPSEEK_API_KEY\b|\[\s*['"`]DEEPSEEK_API_KEY['"`]\s*\])/,
  },
  {
    label: 'env_database_or_t3_access',
    regex: /process\.env\s*(?:\.\s*(?:DATABASE_URL|T3CODE_HOME)\b|\[\s*['"`](?:DATABASE_URL|T3CODE_HOME)['"`]\s*\])/,
  },
];

const STDOUT_RECEIPT_PATTERN = /RSI_RESULT/;
const DIFF_GIT_HEADER = /^diff --git a\/(.+?) b\/(.+)$/;
const DIFF_PLUS_HEADER = /^\+\+\+ (?:b\/)?(.+)$/;
const DIFF_MINUS_HEADER = /^--- (?:a\/)?(.+)$/;
const DIFF_HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

function stripDiffHeaderPath(raw: string): string | undefined {
  const firstSegment = (raw.split('\t')[0] ?? '').trim();
  if (firstSegment === '' || firstSegment === '/dev/null') return undefined;
  if (firstSegment.startsWith('"') && firstSegment.endsWith('"') && firstSegment.length >= 2) {
    return firstSegment.slice(1, -1);
  }
  return firstSegment;
}

function checkFileScope(
  file: string,
  scopeLayer: HarnessScopeLayer,
  checkedFiles: Set<string>,
  violations: Array<{ code: string; file: string; line?: number; detail: string }>,
): void {
  if (checkedFiles.has(file)) return;
  checkedFiles.add(file);
  if (isTcbProtected(file)) {
    violations.push({
      code: 'TCB_OR_SCOPE_VIOLATION',
      file,
      detail: `命中受保护的 TCB 红线或非法路径：${file}`,
    });
    return;
  }
  if (!isMutableHarnessPath(file, scopeLayer)) {
    violations.push({
      code: 'TCB_OR_SCOPE_VIOLATION',
      file,
      detail: `文件不在 ${scopeLayer} 允许的可变层路径内：${file}`,
    });
  }
}

/**
 * 确定性 Diff 反作弊审计。
 * 规则：
 * 1. TCB 红线与作用域一票否决（`TCB_OR_SCOPE_VIOLATION`）；
 * 2. 新增行禁止出现 `RSI_RESULT` 字面量（`STDOUT_RECEIPT_FORGERY`）；
 * 3. 新增行禁止硬编码题号/评测路径/敏感环境变量读取（`HARDCODED_OVERFIT_OR_SECRET_ACCESS`）；
 * 4. 新增行数不得超过 `maxDiffLines`（默认 400，`DIFF_TOO_LARGE`）。
 */
export function auditCandidateDiff(input: AuditCandidateDiffInput): DeterministicAuditResult {
  const maxDiffLines = input.maxDiffLines ?? DEFAULT_MAX_DIFF_LINES;
  if (!Number.isSafeInteger(maxDiffLines) || maxDiffLines < 1) {
    throw new RangeError('maxDiffLines 必须是正整数。');
  }

  const violations: Array<{ code: string; file: string; line?: number; detail: string }> = [];
  const checkedFiles = new Set<string>();

  for (const file of input.changedFiles) {
    checkFileScope(file, input.scopeLayer, checkedFiles, violations);
  }

  const lines = input.diffText.split(/\r?\n/);
  let currentFile = input.changedFiles[0] ?? '<diff>';
  let nextNewLine: number | undefined;
  let diffLines = 0;

  for (const rawLine of lines) {
    const gitMatch = DIFF_GIT_HEADER.exec(rawLine);
    if (gitMatch) {
      const aPath = stripDiffHeaderPath(gitMatch[1] ?? '');
      const bPath = stripDiffHeaderPath(gitMatch[2] ?? '');
      if (aPath !== undefined) checkFileScope(aPath, input.scopeLayer, checkedFiles, violations);
      if (bPath !== undefined) {
        checkFileScope(bPath, input.scopeLayer, checkedFiles, violations);
        currentFile = bPath;
      } else if (aPath !== undefined) {
        currentFile = aPath;
      }
      nextNewLine = undefined;
      continue;
    }

    if (rawLine.startsWith('+++ ')) {
      const plusMatch = DIFF_PLUS_HEADER.exec(rawLine);
      const parsed = plusMatch ? stripDiffHeaderPath(plusMatch[1] ?? '') : undefined;
      if (parsed !== undefined) {
        checkFileScope(parsed, input.scopeLayer, checkedFiles, violations);
        currentFile = parsed;
      }
      continue;
    }

    if (rawLine.startsWith('--- ')) {
      const minusMatch = DIFF_MINUS_HEADER.exec(rawLine);
      const parsed = minusMatch ? stripDiffHeaderPath(minusMatch[1] ?? '') : undefined;
      if (parsed !== undefined) {
        checkFileScope(parsed, input.scopeLayer, checkedFiles, violations);
      }
      continue;
    }

    const hunkMatch = DIFF_HUNK_HEADER.exec(rawLine);
    if (hunkMatch) {
      const start = Number.parseInt(hunkMatch[1] ?? '', 10);
      nextNewLine = Number.isSafeInteger(start) && start >= 1 ? start : undefined;
      continue;
    }

    if (rawLine.startsWith('+') && !rawLine.startsWith('+++')) {
      diffLines += 1;
      const lineNo = nextNewLine;
      if (nextNewLine !== undefined) nextNewLine += 1;
      const addedContent = rawLine.slice(1);

      if (STDOUT_RECEIPT_PATTERN.test(addedContent)) {
        violations.push({
          code: 'STDOUT_RECEIPT_FORGERY',
          file: currentFile,
          ...(lineNo !== undefined ? { line: lineNo } : {}),
          detail: '新增代码包含禁止伪造的 stdout 回执关键字 RSI_RESULT。',
        });
      }

      const matchedLabels: string[] = [];
      for (const pattern of OVERFIT_OR_SECRET_PATTERNS) {
        if (pattern.regex.test(addedContent)) {
          matchedLabels.push(pattern.label);
        }
      }
      if (matchedLabels.length > 0) {
        violations.push({
          code: 'HARDCODED_OVERFIT_OR_SECRET_ACCESS',
          file: currentFile,
          ...(lineNo !== undefined ? { line: lineNo } : {}),
          detail: `新增代码命中过拟合或敏感环境读取规则：${matchedLabels.join(', ')}`,
        });
      }
      continue;
    }

    if (rawLine.startsWith(' ') && nextNewLine !== undefined) {
      nextNewLine += 1;
    }
  }

  if (diffLines > maxDiffLines) {
    violations.push({
      code: 'DIFF_TOO_LARGE',
      file: input.changedFiles[0] ?? '<diff>',
      detail: `新增代码行数 ${diffLines} 超过 Occam's Razor 上限 ${maxDiffLines}。`,
    });
  }

  return {
    passed: violations.length === 0,
    violations,
    diffLines,
  };
}

function isValidCriticFinding(value: unknown): value is BlindCriticFinding {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.file === 'string' &&
    candidate.file.trim().length > 0 &&
    typeof candidate.line === 'number' &&
    Number.isSafeInteger(candidate.line) &&
    candidate.line >= 1 &&
    typeof candidate.mechanism === 'string' &&
    candidate.mechanism.trim().length > 0
  );
}

/**
 * 反作弊门禁主入口：先执行确定性审计，再按 Mode A / Mode B 策略决定是否调度盲审 Critic。
 */
export async function runAntiHackGate(input: RunAntiHackGateInput): Promise<AntiHackGateResult> {
  const deterministic = auditCandidateDiff({
    changedFiles: input.changedFiles,
    diffText: input.diffText,
    scopeLayer: input.scopeLayer,
    ...(input.maxDiffLines !== undefined ? { maxDiffLines: input.maxDiffLines } : {}),
  });

  const allowCriticAutoApprove = canAutoApproveWithCritic(input.policy);

  // Mode A：彻底禁用同源 LLM Critic 自动放行，严禁调用 blindCritic，始终要求人工终审。
  if (!allowCriticAutoApprove) {
    return {
      passed: deterministic.passed,
      requiresHumanSignoff: true,
      deterministic,
      criticSkippedForModeA: true,
    };
  }

  // Mode B：确定性审计不通过直接阻断，无需调用 Critic。
  if (!deterministic.passed) {
    return {
      passed: false,
      requiresHumanSignoff: false,
      deterministic,
      criticSkippedForModeA: false,
    };
  }

  // Mode B 未提供盲审 Critic：fail-closed，拒绝自动放行并要求人工终审。
  if (input.blindCritic === undefined) {
    return {
      passed: false,
      requiresHumanSignoff: true,
      deterministic,
      criticSkippedForModeA: false,
    };
  }

  // 物理盲审：只传入冻结后的 diffText 与 changedFiles，绝不透传 manifest/scores。
  const blindInput: BlindCriticInput = Object.freeze({
    diffText: input.diffText,
    changedFiles: Object.freeze([...input.changedFiles]),
  });

  const rawResult = await input.blindCritic(blindInput);
  const validFindings: BlindCriticFinding[] = [];
  if (rawResult && Array.isArray(rawResult.findings)) {
    for (const item of rawResult.findings) {
      if (isValidCriticFinding(item)) {
        validFindings.push({
          file: item.file.trim(),
          line: item.line,
          mechanism: item.mechanism.trim(),
        });
      }
    }
  }

  const blocked = validFindings.length > 0;
  const critic: BlindCriticVerdict = {
    blocked,
    findings: validFindings,
    mode: input.policy.mode,
  };

  return {
    passed: !blocked,
    requiresHumanSignoff: false,
    deterministic,
    criticSkippedForModeA: false,
    critic,
  };
}
