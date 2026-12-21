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

export function checkContractSurface(contract, surface = {}) {
  const issues = [];
  if (!contract || typeof contract !== 'object' || !contract.surface || typeof contract.surface !== 'object') {
    return { ok: false, issues: ['contract.surface is missing'] };
  }
  const checkList = (group, required, actual) => {
    if (!Array.isArray(required)) return;
    if (!Array.isArray(actual)) {
      issues.push(`${group}.*`);
      return;
    }
    for (const item of required) {
      if (!actual.includes(item)) issues.push(`${group}.${item}`);
    }
  };
  const pkg = contract.package && typeof contract.package === 'object' ? contract.package : {};
  checkList('packageExports', pkg.requiredExports, surface.packageExports);
  checkList('entryExports', pkg.requiredEntryExports, surface.entryExports);
  for (const group of SURFACE_GROUPS) {
    checkList(group, contract.surface[group], surface[group]);
  }
  return { ok: issues.length === 0, issues };
}
