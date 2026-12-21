/**
 * SDK 公共契约版本与兼容检查（离线、零第三方依赖、HOST-SAFE-01）。
 *
 * 区分两类版本：
 * - SDK_VERSION（package.json version）：包/发布版本，仅用于展示和发布通道。
 * - SDK_CONTRACT_VERSION：调用方契约版本，按 SemVer 约束公开入口、字段、错误码与事件类型。
 *
 * 同一 major 内只允许向后兼容的新增；删除/重命名/语义破坏必须提升 major，
 * 并同步新增冻结契约夹具与迁移说明。
 */
export const SDK_CONTRACT_VERSION = '1.1.0';

const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function parseSemver(value) {
  if (typeof value !== 'string') return null;
  const match = SEMVER_PATTERN.exec(value.trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

export function checkCallerCompatibility(callerVersion, sdkVersion = SDK_CONTRACT_VERSION) {
  const caller = parseSemver(callerVersion);
  const sdk = parseSemver(sdkVersion);
  if (!caller || !sdk) {
    return {
      ok: false,
      compatible: false,
      callerContractVersion: typeof callerVersion === 'string' ? callerVersion : null,
      sdkContractVersion: typeof sdkVersion === 'string' ? sdkVersion : null,
      reason: 'invalid_contract_version',
    };
  }
  const base = {
    ok: true,
    compatible: false,
    callerContractVersion: String(callerVersion).trim(),
    sdkContractVersion: String(sdkVersion).trim(),
  };
  if (caller.major !== sdk.major) {
    return { ...base, reason: 'major_mismatch' };
  }
  if (caller.minor > sdk.minor) {
    return { ...base, reason: 'caller_requires_newer_minor' };
  }
  return { ...base, compatible: true, reason: 'compatible' };
}

const SURFACE_GROUPS = [
  'sdkMethods',
  'capabilityFields',
  'bindingFields',
  'executeResultFields',
  'readbackEnvelopeFields',
  'operationFields',
  'domains',
  'actionTypes',
  'syntheticDriverMethods',
  'errorCodes',
  'eventTypes',
];

const REQUIRED_CONTRACT_FIELDS = ['schemaVersion', 'contractVersion'];
const REQUIRED_PACKAGE_GROUPS = [
  ['packageExports', 'requiredExports'],
  ['entryExports', 'requiredEntryExports'],
];

export function checkContractSurface(contract, surface = {}) {
  const issues = [];
  if (!contract || typeof contract !== 'object' || Array.isArray(contract)) {
    return { ok: false, issues: ['contract is missing'] };
  }
  for (const field of REQUIRED_CONTRACT_FIELDS) {
    if (contract[field] === undefined || contract[field] === null || contract[field] === '') {
      issues.push(`contract.${field}`);
    }
  }
  if (!contract.surface || typeof contract.surface !== 'object' || Array.isArray(contract.surface)) {
    issues.push('contract.surface');
    return { ok: false, issues };
  }
  // Only fixtures that explicitly declare themselves incompatible may list a
  // partial surface (for example, only the breaking deltas). Compatible
  // contract fixtures must be complete and fail closed when groups are missing.
  const partialAllowed = contract.declaredIncompatible === true;
  const checkList = (group, required, actual) => {
    if (!Array.isArray(actual)) {
      issues.push(`${group}.*`);
      return;
    }
    for (const item of required) {
      if (!actual.includes(item)) issues.push(`${group}.${item}`);
    }
  };
  const pkg = contract.package && typeof contract.package === 'object' && !Array.isArray(contract.package)
    ? contract.package
    : null;
  if (!pkg) {
    issues.push('contract.package');
  } else {
    for (const [group, field] of REQUIRED_PACKAGE_GROUPS) {
      const required = pkg[field];
      if (required === undefined) {
        if (!partialAllowed) issues.push(`contract.package.${field}`);
        continue;
      }
      if (!Array.isArray(required)) {
        issues.push(`contract.package.${field}`);
        continue;
      }
      checkList(group, required, surface[group]);
    }
  }
  for (const group of SURFACE_GROUPS) {
    const required = contract.surface[group];
    if (required === undefined) {
      if (!partialAllowed) issues.push(`contract.surface.${group}`);
      continue;
    }
    if (!Array.isArray(required)) {
      issues.push(`contract.surface.${group}`);
      continue;
    }
    checkList(group, required, surface[group]);
  }
  return { ok: issues.length === 0, issues };
}
