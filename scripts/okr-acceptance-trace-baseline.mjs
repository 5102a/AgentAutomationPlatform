#!/usr/bin/env node
/**
 * AAP KR3.1 26 项验收逐项追踪台账基线（离线、只读、确定性）。
 *
 * 输入：
 *  - 固定快照 docs/okr/acceptance-trace-snapshot.json（从 docs/AAP-MAINLINE-20261220.md @ f63838c 冻结，
 *    记录源文件 sha256）与 docs/okr/acceptance-trace-state.json（既有离线/合成证据追踪状态）。
 * 输出：
 *  - 16 KR × 26 项验收逐项状态表、首次通过/返工统计、证据完整率与 JSON 证据（--out <仓库外路径>）。
 *
 * fail-closed 红线：
 *  - 快照/状态缺字段、类型错误、重复 ID（重复计数）、单条 KR items 内重复引用、覆盖不足 26 项；
 *  - 快照 sha256 / 完整 40 位 commit / snapshotId 与主线文档正文解析结果逐字段不一致；
 *  - 状态 basis.mainlineSnapshotId 缺失或与快照 snapshotId 不等；
 *  - 伪通过：未运行项标通过、离线/合成证据计为真实通过、缺授权项标通过、无证据标通过、证据清单不完整；
 *  - firstPass=true 但 status!=passed 或 rework>0（一次失败后的成功不补记为首试通过）。
 * 任一项触发即抛 TraceValidationError，CLI 以退出码 1 结束且不写 --out 文件。
 *
 * 离线/合成状态不代表真实首试或真机通过；真实运行依赖 item 120/121 等用户授权。
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const SNAPSHOT_SCHEMA_VERSION = 'aap-acceptance-trace-snapshot/v1';
export const STATE_SCHEMA_VERSION = 'aap-acceptance-trace-state/v1';
export const REPORT_SCHEMA_VERSION = 'aap-acceptance-trace-baseline/v1';
export const EXPECTED_KR_COUNT = 16;
export const EXPECTED_ACCEPTANCE_ITEM_COUNT = 26;
export const EXPECTED_PRIMARY_KR_COUNT = 8;
export const EXPECTED_CROSS_CUTTING_KR_COUNT = 8;
export const EXPECTED_CATEGORY_COUNT = 5;
export const EXPECTED_OBJECTIVE_COUNT = 3;
export const EXPECTED_QUANTITATIVE_ROW_COUNT = 12;
export const EXPECTED_SOURCE_PATH = 'docs/AAP-MAINLINE-20261220.md';
export const EXPECTED_SOURCE_COMMIT = 'f63838cb5406c403864f75514ef098a0a27196ef';
export const EXPECTED_SOURCE_COMMIT_SHORT = 'f63838c';
export const EXPECTED_SOURCE_BRANCH = '5102a/aap-mainline-docs-01';
export const EXPECTED_SOURCE_SHA256 = '0b721cfc0f3800785ea87eb4e2f3d8182aec7fb03e76272ae679b9bdd0af1dfc';
export const EXPECTED_SOURCE_BYTES = 34700;
export const EXPECTED_SNAPSHOT_ID = 'AAP-MAINLINE-20261220-acceptance-trace-v1';

export const REQUIRED_EVIDENCE_FIELDS = Object.freeze([
  'requirement',
  'execution',
  'targetVerification',
  'independentReview',
  'evidenceReference',
]);

export const STATUS_VALUES = Object.freeze(['passed', 'not_passed']);
export const RUN_MODE_VALUES = Object.freeze(['not_run', 'offline', 'synthetic', 'real']);
export const AUTHORIZATION_VALUES = Object.freeze(['not_required', 'granted', 'pending']);

/**
 * 真实通过自述矛盾标记：条目声明 runMode=real 且 status=passed 时，
 * 其 statusDetail/nextStep/evidence 不得自述为离线、合成或未运行执行（防伪标 real）。
 */
export const REAL_PASS_CONTRADICTION_PATTERNS = Object.freeze([
  /runMode"?\s*[=:]\s*"?(?:offline|synthetic|not_run)/i,
  /offline/i,
  /synthetic/i,
  /mock/i,
  /not[\s_-]?run/i,
  /pending/i,
  /unverified/i,
  /dry[\s_-]?run/i,
  /离线/,
  /合成/,
  /模拟/,
  /未运行/,
  /未执行/,
  /未跑/,
  /未实测/,
  /未测/,
  /未验证/,
  /未验/,
  /未做/,
  /未触/,
  /未覆盖/,
  /尚未/,
  /待验证/,
  /待授权/,
  /待用户授权/,
  /待真机/,
  /待实测/,
  /待重型/,
  /无真机/,
  /无真实运行/,
  /未取得真实/,
  /已本地验收待合并/,
]);

export const ITEM_REQUIRED_KEYS = Object.freeze([
  'id',
  'status',
  'statusDetail',
  'runMode',
  'authorization',
  'evidence',
  'evidenceChecklist',
  'firstPass',
  'rework',
  'gaps',
  'nextStep',
]);

const DEFAULT_ROOT = fileURLToPath(new URL('../', import.meta.url));
export const DEFAULT_SNAPSHOT_PATH = resolve(DEFAULT_ROOT, 'docs/okr/acceptance-trace-snapshot.json');
export const DEFAULT_STATE_PATH = resolve(DEFAULT_ROOT, 'docs/okr/acceptance-trace-state.json');
export const DEFAULT_DOC_PATH = resolve(DEFAULT_ROOT, 'docs/AAP-MAINLINE-20261220.md');

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
    this.exitCode = 2;
  }
}

export class TraceValidationError extends Error {
  constructor(errors) {
    const list = Array.isArray(errors) ? errors : [String(errors)];
    super(list.join('；'));
    this.name = 'TraceValidationError';
    this.errors = list;
    this.exitCode = 1;
  }
}

function round(value, digits = 6) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isStringArray(value) {
  return Array.isArray(value) && value.every(isNonEmptyString);
}

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function validateSnapshot(snapshot) {
  const errors = [];
  const report = message => errors.push(message);

  if (!isPlainObject(snapshot)) {
    throw new TraceValidationError(['快照必须是 JSON 对象']);
  }
  if (snapshot.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) {
    report(`快照 schemaVersion 必须为 ${SNAPSHOT_SCHEMA_VERSION}`);
  }
  if (snapshot.snapshotId !== EXPECTED_SNAPSHOT_ID) {
    report(`快照 snapshotId 必须为 ${EXPECTED_SNAPSHOT_ID}`);
  }
  if (typeof snapshot.generatedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(snapshot.generatedAt)) {
    report('快照 generatedAt 缺失或格式非法');
  }
  if (!isPlainObject(snapshot.source)) {
    report('快照缺少 source');
  } else {
    if (snapshot.source.path !== EXPECTED_SOURCE_PATH) report(`快照 source.path 必须为 ${EXPECTED_SOURCE_PATH}`);
    if (snapshot.source.title !== 'AAP 主线 OKR 与验收标准') report('快照 source.title 不符');
    if (snapshot.source.version !== '1.0') report('快照 source.version 不符');
    if (snapshot.source.date !== '2026-12-20') report('快照 source.date 不符');
    if (snapshot.source.commit !== EXPECTED_SOURCE_COMMIT) {
      report(`快照 source.commit 必须固定为 ${EXPECTED_SOURCE_COMMIT}`);
    }
    if (snapshot.source.commitShort !== EXPECTED_SOURCE_COMMIT_SHORT) {
      report(`快照 source.commitShort 必须为 ${EXPECTED_SOURCE_COMMIT_SHORT}`);
    }
    if (snapshot.source.branch !== EXPECTED_SOURCE_BRANCH) {
      report(`快照 source.branch 必须为 ${EXPECTED_SOURCE_BRANCH}`);
    }
    if (snapshot.source.sha256 !== EXPECTED_SOURCE_SHA256) {
      report(`快照 source.sha256 必须为 ${EXPECTED_SOURCE_SHA256}`);
    }
    if (snapshot.source.bytes !== EXPECTED_SOURCE_BYTES) {
      report(`快照 source.bytes 必须为 ${EXPECTED_SOURCE_BYTES}`);
    }
  }

  if (!Array.isArray(snapshot.categories) || snapshot.categories.length !== EXPECTED_CATEGORY_COUNT
    || new Set(snapshot.categories).size !== snapshot.categories.length) {
    report(`快照 categories 必须为 ${EXPECTED_CATEGORY_COUNT} 个互异分类`);
  }

  if (!Array.isArray(snapshot.krs) || snapshot.krs.length !== EXPECTED_KR_COUNT) {
    report(`快照必须包含 ${EXPECTED_KR_COUNT} 条 KR（实际 ${Array.isArray(snapshot.krs) ? snapshot.krs.length : '非数组'}）`);
  }
  if (!Array.isArray(snapshot.acceptanceItems) || snapshot.acceptanceItems.length !== EXPECTED_ACCEPTANCE_ITEM_COUNT) {
    report(`快照必须包含 ${EXPECTED_ACCEPTANCE_ITEM_COUNT} 项验收（实际 ${Array.isArray(snapshot.acceptanceItems) ? snapshot.acceptanceItems.length : '非数组'}）`);
  }
  if (errors.length) throw new TraceValidationError(errors);

  const krIds = new Set();
  for (const kr of snapshot.krs) {
    if (!isPlainObject(kr) || !isNonEmptyString(kr.id) || !/^KR\d+\.\d+$/.test(kr.id)) {
      report(`快照含非法 KR 条目：${JSON.stringify(kr?.id ?? kr)}`);
      continue;
    }
    if (krIds.has(kr.id)) report(`快照 KR ID 重复：${kr.id}`);
    krIds.add(kr.id);
    if (!isNonEmptyString(kr.name)) report(`KR ${kr.id} 缺少 name`);
    if (!isNonEmptyString(kr.objective) || !/^O\d+$/.test(kr.objective)) report(`KR ${kr.id} objective 非法`);
    if (!['P0', 'P1', 'P2', '贯穿'].includes(kr.order)) report(`KR ${kr.id} order 非法`);
    if (!['primary', 'cross_cutting'].includes(kr.role)) report(`KR ${kr.id} role 非法`);
    if (kr.order === '贯穿' && kr.role !== 'cross_cutting') report(`KR ${kr.id} 贯穿 order 与 role 不一致`);
    if (kr.order !== '贯穿' && kr.role !== 'primary') report(`KR ${kr.id} 优先级 order 与 role 不一致`);
    if (!isNonEmptyString(kr.criteria)) report(`KR ${kr.id} 缺少 criteria`);
    if (!isNonEmptyString(kr.gap)) report(`KR ${kr.id} 缺少 gap`);
    if (kr.quantitative !== null && kr.quantitative !== undefined) {
      if (!isPlainObject(kr.quantitative)
        || !isNonEmptyString(kr.quantitative.measurement)
        || !isNonEmptyString(kr.quantitative.floor)) {
        report(`KR ${kr.id} quantitative 非法`);
      }
    }
    if (!isStringArray(kr.items) || kr.items.length === 0) {
      report(`KR ${kr.id} items 缺失`);
    } else {
      const uniqueItems = new Set(kr.items);
      if (uniqueItems.size !== kr.items.length) {
        const duplicates = [...new Set(kr.items.filter((id, index) => kr.items.indexOf(id) !== index))];
        report(`KR ${kr.id} items 存在重复引用：${duplicates.join(', ')}`);
      }
    }
  }

  const itemIds = new Set();
  for (const item of snapshot.acceptanceItems) {
    if (!isPlainObject(item) || !isNonEmptyString(item.id) || !/^[A-Z]+-\d{2}$/.test(item.id)) {
      report(`快照含非法验收项：${JSON.stringify(item?.id ?? item)}`);
      continue;
    }
    if (itemIds.has(item.id)) report(`快照验收项 ID 重复：${item.id}`);
    itemIds.add(item.id);
    if (!isNonEmptyString(item.name)) report(`验收项 ${item.id} 缺少 name`);
    if (!snapshot.categories.includes(item.category)) report(`验收项 ${item.id} 分类非法：${item.category}`);
    if (!isNonEmptyString(item.howToTest)) report(`验收项 ${item.id} 缺少 howToTest`);
    if (!isNonEmptyString(item.passCriteria)) report(`验收项 ${item.id} 缺少 passCriteria`);
    if (!isNonEmptyString(item.evidenceRequired)) report(`验收项 ${item.id} 缺少 evidenceRequired`);
    if (!krIds.has(item.primaryKr)) report(`验收项 ${item.id} primaryKr 不存在：${item.primaryKr}`);
    if (!Array.isArray(item.crossCuttingKrs) || !item.crossCuttingKrs.every(id => krIds.has(id))) {
      report(`验收项 ${item.id} crossCuttingKrs 非法`);
    } else if (new Set(item.crossCuttingKrs).size !== item.crossCuttingKrs.length) {
      report(`验收项 ${item.id} crossCuttingKrs 含重复引用`);
    }
  }

  const primaryKrs = snapshot.krs.filter(kr => kr.role === 'primary');
  const crossKrs = snapshot.krs.filter(kr => kr.role === 'cross_cutting');
  if (primaryKrs.length !== EXPECTED_PRIMARY_KR_COUNT) report(`主责 KR 数量必须为 ${EXPECTED_PRIMARY_KR_COUNT}`);
  if (crossKrs.length !== EXPECTED_CROSS_CUTTING_KR_COUNT) report(`贯穿 KR 数量必须为 ${EXPECTED_CROSS_CUTTING_KR_COUNT}`);

  const owned = primaryKrs.flatMap(kr => (Array.isArray(kr.items) ? kr.items : []));
  if (owned.length !== EXPECTED_ACCEPTANCE_ITEM_COUNT || new Set(owned).size !== EXPECTED_ACCEPTANCE_ITEM_COUNT) {
    report(`主责 KR 必须唯一覆盖 ${EXPECTED_ACCEPTANCE_ITEM_COUNT} 项验收（实际 ${owned.length}/${new Set(owned).size}）`);
  }
  for (const kr of snapshot.krs) {
    for (const itemId of kr.items ?? []) {
      if (!itemIds.has(itemId)) report(`KR ${kr.id} 引用未知验收项：${itemId}`);
    }
  }
  for (const item of snapshot.acceptanceItems) {
    const owners = primaryKrs.filter(kr => kr.items.includes(item.id));
    if (owners.length !== 1 || owners[0].id !== item.primaryKr) {
      report(`验收项 ${item.id} 主责 KR 与 KR 表不一致`);
    }
    const crosses = crossKrs.filter(kr => kr.items.includes(item.id)).map(kr => kr.id).sort();
    const declared = [...(item.crossCuttingKrs ?? [])].sort();
    if (JSON.stringify(crosses) !== JSON.stringify(declared)) {
      report(`验收项 ${item.id} 贯穿 KR 与 KR 表不一致`);
    }
  }
  for (const kr of snapshot.krs) {
    for (const itemId of kr.items ?? []) {
      if (itemIds.has(itemId) && kr.role === 'primary' && kr.id !== snapshot.acceptanceItems.find(i => i.id === itemId)?.primaryKr) {
        report(`KR ${kr.id} 主责归属冲突：${itemId}`);
      }
    }
  }

  const counts = snapshot.counts;
  if (!isPlainObject(counts)
    || counts.objectives !== EXPECTED_OBJECTIVE_COUNT
    || counts.krs !== EXPECTED_KR_COUNT
    || counts.acceptanceItems !== EXPECTED_ACCEPTANCE_ITEM_COUNT
    || counts.primaryKrs !== EXPECTED_PRIMARY_KR_COUNT
    || counts.crossCuttingKrs !== EXPECTED_CROSS_CUTTING_KR_COUNT
    || counts.categories !== EXPECTED_CATEGORY_COUNT
    || counts.quantitativeRows !== EXPECTED_QUANTITATIVE_ROW_COUNT) {
    report('快照 counts 与固定口径不一致');
  }

  if (errors.length) throw new TraceValidationError(errors);
  return snapshot;
}

export function verifySnapshotDocHash(snapshot, docBytesOrSha) {
  const sha = typeof docBytesOrSha === 'string' ? docBytesOrSha : sha256Hex(docBytesOrSha);
  if (sha !== snapshot.source.sha256) {
    throw new TraceValidationError([
      `主线文档 sha256 与快照不一致：期望 ${snapshot.source.sha256}，实际 ${sha}`,
    ]);
  }
  return sha;
}

function splitMarkdownTableRow(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) return null;
  return trimmed.slice(1, -1).split('|').map(cell => cell.trim());
}

function isMarkdownSeparatorRow(cells) {
  return Array.isArray(cells) && cells.length > 0 && cells.every(cell => /^:?-{3,}:?$/.test(cell));
}

function sameJsonValue(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * 从主线文档正文解析出快照应包含的 KR、量化要求与 26 项验收内容。
 * 解析失败（缺章节/缺行/重复 ID/主责不唯一）直接抛 TraceValidationError，供运行时 fail-closed 比对。
 */
export function parseMainlineDocument(docInput) {
  const docBytes = Buffer.isBuffer(docInput) ? docInput : Buffer.from(String(docInput), 'utf8');
  const text = docBytes.toString('utf8');
  const lines = text.split(/\r?\n/);
  const parseErrors = [];
  const fail = message => parseErrors.push(message);

  const titleMatch = lines[0]?.match(/^#\s+(.+?)\s*$/);
  const title = titleMatch?.[1] ?? null;
  const headerLine = lines.find(line => /^版本\s+/.test(line)) ?? '';
  const headerMatch = headerLine.match(/^版本\s+(\S+)\s*·\s*(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*·\s*(\S+)\s*$/);
  const version = headerMatch?.[1] ?? null;
  const date = headerMatch
    ? `${headerMatch[2]}-${String(headerMatch[3]).padStart(2, '0')}-${String(headerMatch[4]).padStart(2, '0')}`
    : null;
  const docId = headerMatch?.[5] ?? null;
  if (!title) fail('缺少文档标题');
  if (!headerMatch) fail('缺少版本/日期/文档编号行');

  const krs = [];
  const rawItems = [];
  const quantRows = new Map();
  let section = null;
  let objective = null;
  let category = null;

  for (const line of lines) {
    const h2 = line.match(/^##\s+(.+)$/);
    if (h2) {
      const heading = h2[1].trim();
      const objectiveMatch = heading.match(/^(O\d+)\b/);
      if (objectiveMatch) {
        section = 'krs';
        objective = objectiveMatch[1];
        category = null;
      } else if (heading.startsWith('保留的量化要求与历史基线')) {
        section = 'quantitative';
        objective = null;
        category = null;
      } else if (heading.startsWith('四、逐项验收清单')) {
        section = 'acceptance';
        objective = null;
        category = null;
      } else {
        section = 'other';
        objective = null;
        category = null;
      }
      continue;
    }
    if (section === 'acceptance') {
      const h3 = line.match(/^###\s+(.+)$/);
      if (h3) {
        category = h3[1].trim();
        continue;
      }
    }
    const cells = splitMarkdownTableRow(line);
    if (!cells || isMarkdownSeparatorRow(cells)) continue;

    if (section === 'krs' && cells.length === 5 && /^KR\d+\.\d+\s+/.test(cells[0])) {
      const krMatch = cells[0].match(/^(KR\d+\.\d+)\s+(.+)$/);
      const order = cells[1];
      if (!krMatch) {
        fail(`KR 表行无法解析：${cells[0]}`);
        continue;
      }
      if (!['P0', 'P1', 'P2', '贯穿'].includes(order)) fail(`KR ${krMatch[1]} 顺序非法：${order}`);
      const items = cells[2].split('、').map(item => item.trim()).filter(Boolean);
      if (items.length === 0) fail(`KR ${krMatch[1]} 验收项为空`);
      krs.push({
        id: krMatch[1],
        name: krMatch[2],
        objective,
        order,
        role: order === '贯穿' ? 'cross_cutting' : 'primary',
        items,
        criteria: cells[3],
        gap: cells[4],
        quantitative: null,
      });
    } else if (section === 'quantitative' && cells.length === 3 && /^\d+\.\d+$/.test(cells[0])) {
      quantRows.set(`KR${cells[0]}`, { measurement: cells[1], floor: cells[2] });
    } else if (section === 'acceptance' && cells.length === 4 && category) {
      const itemMatch = cells[0].match(/^\*\*([A-Z]+-\d{2})\*\*\s+(.+)$/);
      if (!itemMatch) continue;
      rawItems.push({
        id: itemMatch[1],
        name: itemMatch[2],
        category,
        howToTest: cells[1],
        passCriteria: cells[2],
        evidenceRequired: cells[3],
      });
    }
  }

  if (krs.length !== EXPECTED_KR_COUNT) fail(`KR 表解析数量为 ${krs.length}，期望 ${EXPECTED_KR_COUNT}`);
  if (rawItems.length !== EXPECTED_ACCEPTANCE_ITEM_COUNT) {
    fail(`验收项表解析数量为 ${rawItems.length}，期望 ${EXPECTED_ACCEPTANCE_ITEM_COUNT}`);
  }
  if (quantRows.size !== EXPECTED_QUANTITATIVE_ROW_COUNT) {
    fail(`量化要求表解析数量为 ${quantRows.size}，期望 ${EXPECTED_QUANTITATIVE_ROW_COUNT}`);
  }

  const krIds = new Set();
  for (const kr of krs) {
    if (krIds.has(kr.id)) fail(`KR 表含重复 ID：${kr.id}`);
    krIds.add(kr.id);
  }
  const itemIds = new Set();
  for (const item of rawItems) {
    if (itemIds.has(item.id)) fail(`验收项表含重复 ID：${item.id}`);
    itemIds.add(item.id);
  }
  for (const [krId, quantitative] of quantRows) {
    const kr = krs.find(candidate => candidate.id === krId);
    if (!kr) fail(`量化要求表引用未知 KR：${krId}`);
    else kr.quantitative = quantitative;
  }

  const categories = [...new Set(rawItems.map(item => item.category))];
  if (categories.length !== EXPECTED_CATEGORY_COUNT) {
    fail(`验收项分类数量为 ${categories.length}，期望 ${EXPECTED_CATEGORY_COUNT}`);
  }

  const acceptanceItems = rawItems.map(item => {
    const primaryOwners = krs.filter(kr => kr.role === 'primary' && kr.items.includes(item.id));
    const crossOwners = krs.filter(kr => kr.role === 'cross_cutting' && kr.items.includes(item.id));
    if (primaryOwners.length !== 1) fail(`验收项 ${item.id} 主责 KR 数量为 ${primaryOwners.length}`);
    return {
      ...item,
      primaryKr: primaryOwners[0]?.id ?? null,
      crossCuttingKrs: crossOwners.map(kr => kr.id),
    };
  });

  const counts = {
    objectives: new Set(krs.map(kr => kr.objective)).size,
    krs: krs.length,
    primaryKrs: krs.filter(kr => kr.role === 'primary').length,
    crossCuttingKrs: krs.filter(kr => kr.role === 'cross_cutting').length,
    acceptanceItems: acceptanceItems.length,
    categories: categories.length,
    quantitativeRows: quantRows.size,
  };
  if (counts.objectives !== EXPECTED_OBJECTIVE_COUNT) fail(`目标数量为 ${counts.objectives}，期望 ${EXPECTED_OBJECTIVE_COUNT}`);
  if (counts.primaryKrs !== EXPECTED_PRIMARY_KR_COUNT) fail(`主责 KR 数量为 ${counts.primaryKrs}，期望 ${EXPECTED_PRIMARY_KR_COUNT}`);
  if (counts.crossCuttingKrs !== EXPECTED_CROSS_CUTTING_KR_COUNT) {
    fail(`贯穿 KR 数量为 ${counts.crossCuttingKrs}，期望 ${EXPECTED_CROSS_CUTTING_KR_COUNT}`);
  }
  if (parseErrors.length) throw new TraceValidationError(parseErrors.map(message => `主线文档解析失败：${message}`));

  return {
    snapshotId: `${docId}-acceptance-trace-v1`,
    docId,
    source: {
      path: EXPECTED_SOURCE_PATH,
      title,
      version,
      date,
      sha256: sha256Hex(docBytes),
      bytes: docBytes.length,
    },
    counts,
    categories,
    krs,
    acceptanceItems,
  };
}

function compareSnapshotCollection(label, actualList, expectedList, fields, mismatches) {
  const actualArray = Array.isArray(actualList) ? actualList : [];
  const actualIds = actualArray.map(entry => entry?.id);
  const expectedIds = expectedList.map(entry => entry.id);
  if (!sameJsonValue(actualIds, expectedIds)) {
    mismatches.push(`快照${label}顺序或 ID 集合与主线文档不一致`);
  }
  const actualById = new Map(actualArray.map(entry => [entry?.id, entry]));
  const expectedIdSet = new Set(expectedIds);
  for (const expected of expectedList) {
    const actual = actualById.get(expected.id);
    if (!actual) {
      mismatches.push(`快照缺少主线文档定义的${label} ${expected.id}`);
      continue;
    }
    for (const field of fields) {
      if (!sameJsonValue(actual[field], expected[field])) {
        mismatches.push(
          `快照${label} ${expected.id}.${field} 与主线文档不一致：期望 ${JSON.stringify(expected[field])}，实际 ${JSON.stringify(actual[field])}`,
        );
      }
    }
  }
  for (const actual of actualArray) {
    if (!expectedIdSet.has(actual?.id)) mismatches.push(`快照含主线文档未定义的${label} ${actual?.id}`);
  }
}

/**
 * 运行时正文保真锚定：校验主线文档 sha256，并从正文解析 KR 表、量化表与 26 项验收表逐字段比对快照。
 * 任何正文/字段/commit 不一致都 fail-closed 抛 TraceValidationError。
 */
export function verifySnapshotAgainstDocument(snapshot, docInput) {
  const docBytes = Buffer.isBuffer(docInput) ? docInput : Buffer.from(String(docInput), 'utf8');
  const parsed = parseMainlineDocument(docBytes);
  const mismatches = [];
  const sha256 = parsed.source.sha256;

  if (snapshot?.source?.sha256 !== sha256) {
    mismatches.push(`主线文档 sha256 与快照不一致：期望 ${snapshot?.source?.sha256}，实际 ${sha256}`);
  }
  const expectedSource = {
    path: EXPECTED_SOURCE_PATH,
    title: parsed.source.title,
    version: parsed.source.version,
    date: parsed.source.date,
    commit: EXPECTED_SOURCE_COMMIT,
    commitShort: EXPECTED_SOURCE_COMMIT_SHORT,
    branch: EXPECTED_SOURCE_BRANCH,
    sha256,
    bytes: parsed.source.bytes,
  };
  for (const [field, expected] of Object.entries(expectedSource)) {
    if (snapshot?.source?.[field] !== expected) {
      mismatches.push(
        `快照 source.${field} 与主线文档不一致：期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(snapshot?.source?.[field])}`,
      );
    }
  }
  if (snapshot?.snapshotId !== parsed.snapshotId || snapshot?.snapshotId !== EXPECTED_SNAPSHOT_ID) {
    mismatches.push(
      `快照 snapshotId 与主线文档不一致：期望 ${parsed.snapshotId}，实际 ${JSON.stringify(snapshot?.snapshotId)}`,
    );
  }
  for (const [key, expected] of Object.entries(parsed.counts)) {
    if (snapshot?.counts?.[key] !== expected) {
      mismatches.push(
        `快照 counts.${key} 与主线文档不一致：期望 ${expected}，实际 ${JSON.stringify(snapshot?.counts?.[key])}`,
      );
    }
  }
  if (!sameJsonValue(snapshot?.categories, parsed.categories)) {
    mismatches.push('快照 categories 与主线文档验收分类不一致');
  }
  compareSnapshotCollection(
    'KR',
    snapshot?.krs,
    parsed.krs,
    ['name', 'objective', 'order', 'role', 'items', 'criteria', 'gap', 'quantitative'],
    mismatches,
  );
  compareSnapshotCollection(
    '验收项',
    snapshot?.acceptanceItems,
    parsed.acceptanceItems,
    ['name', 'category', 'howToTest', 'passCriteria', 'evidenceRequired', 'primaryKr', 'crossCuttingKrs'],
    mismatches,
  );

  if (mismatches.length) {
    const shown = mismatches.slice(0, 20);
    if (mismatches.length > shown.length) shown.push(`…另有 ${mismatches.length - shown.length} 处不一致`);
    throw new TraceValidationError(['快照正文与主线文档内容不一致', ...shown]);
  }
  return { sha256, bytes: parsed.source.bytes };
}

export function validateState(state, snapshot) {
  const errors = [];
  const report = message => errors.push(message);
  if (!isPlainObject(state)) throw new TraceValidationError(['追踪状态必须是 JSON 对象']);
  if (state.schemaVersion !== STATE_SCHEMA_VERSION) {
    report(`状态 schemaVersion 必须为 ${STATE_SCHEMA_VERSION}`);
  }
  if (!isPlainObject(state.basis)) {
    report('状态缺少 basis，无法绑定快照 snapshotId');
  } else if (!isNonEmptyString(state.basis.mainlineSnapshotId)) {
    report('状态缺少 basis.mainlineSnapshotId，无法绑定快照 snapshotId');
  } else if (state.basis.mainlineSnapshotId !== snapshot.snapshotId) {
    report(`状态 basis.mainlineSnapshotId 与快照 snapshotId 不一致：状态 ${state.basis.mainlineSnapshotId}，快照 ${snapshot.snapshotId}`);
  }
  if (!Array.isArray(state.items)) {
    throw new TraceValidationError([...errors, '状态缺少 items 数组']);
  }

  const snapshotIds = snapshot.acceptanceItems.map(item => item.id);
  const snapshotIdSet = new Set(snapshotIds);
  const seen = new Map();
  state.items.forEach((item, index) => {
    const id = isPlainObject(item) && typeof item.id === 'string' ? item.id : `#${index}`;
    seen.set(id, (seen.get(id) ?? 0) + 1);
  });
  const duplicates = [...seen.entries()].filter(([, count]) => count > 1).map(([id]) => id);
  if (duplicates.length) report(`状态条目重复计数（重复 ID）：${duplicates.join(', ')}`);
  if (state.items.length !== EXPECTED_ACCEPTANCE_ITEM_COUNT) {
    report(`状态条目数量必须为 ${EXPECTED_ACCEPTANCE_ITEM_COUNT}（实际 ${state.items.length}）`);
  }
  const missingIds = snapshotIds.filter(id => !seen.has(id));
  const unknownIds = [...seen.keys()].filter(id => !snapshotIdSet.has(id));
  if (missingIds.length) report(`状态缺少验收项覆盖：${missingIds.join(', ')}`);
  if (unknownIds.length) report(`状态含未知验收项：${unknownIds.join(', ')}`);

  state.items.forEach((item, index) => {
    if (!isPlainObject(item)) {
      report(`状态条目 #${index} 不是对象`);
      return;
    }
    const id = isNonEmptyString(item.id) ? item.id : `#${index}`;
    for (const key of ITEM_REQUIRED_KEYS) {
      if (!(key in item)) report(`条目 ${id} 缺少字段 ${key}`);
    }
    for (const key of Object.keys(item)) {
      if (!ITEM_REQUIRED_KEYS.includes(key)) report(`条目 ${id} 含未知字段 ${key}`);
    }
    if (!isNonEmptyString(item.id)) report(`条目 #${index} 缺少有效 id`);
    if (!isNonEmptyString(item.statusDetail)) report(`条目 ${id} statusDetail 必须为非空字符串`);
    if (!isNonEmptyString(item.nextStep)) report(`条目 ${id} nextStep 必须为非空字符串`);
    if (!STATUS_VALUES.includes(item.status)) report(`条目 ${id} status 非法：${item.status}`);
    if (!RUN_MODE_VALUES.includes(item.runMode)) report(`条目 ${id} runMode 非法：${item.runMode}`);
    if (!AUTHORIZATION_VALUES.includes(item.authorization)) report(`条目 ${id} authorization 非法：${item.authorization}`);
    if (!isStringArray(item.evidence)) report(`条目 ${id} evidence 必须为非空字符串数组`);
    if (!isStringArray(item.gaps)) report(`条目 ${id} gaps 必须为字符串数组`);
    if (typeof item.firstPass !== 'boolean') report(`条目 ${id} firstPass 必须为布尔值`);
    if (!Number.isInteger(item.rework) || item.rework < 0) report(`条目 ${id} rework 必须为非负整数（返工次数）`);

    let checklistValid = true;
    if (!isPlainObject(item.evidenceChecklist)) {
      checklistValid = false;
      report(`条目 ${id} evidenceChecklist 必须为对象`);
    } else {
      for (const field of REQUIRED_EVIDENCE_FIELDS) {
        if (!(field in item.evidenceChecklist)) {
          checklistValid = false;
          report(`条目 ${id} evidenceChecklist 缺少字段 ${field}`);
        } else if (typeof item.evidenceChecklist[field] !== 'boolean') {
          checklistValid = false;
          report(`条目 ${id} evidenceChecklist.${field} 必须为布尔值`);
        }
      }
      for (const key of Object.keys(item.evidenceChecklist)) {
        if (!REQUIRED_EVIDENCE_FIELDS.includes(key)) {
          checklistValid = false;
          report(`条目 ${id} evidenceChecklist 含未知字段 ${key}`);
        }
      }
    }

    const status = item.status;
    const runMode = item.runMode;
    const authorization = item.authorization;
    const evidenceOk = isStringArray(item.evidence);
    const gapsOk = isStringArray(item.gaps);
    const reworkOk = Number.isInteger(item.rework) && item.rework >= 0;

    if (status === 'not_passed' && gapsOk && item.gaps.length === 0) {
      report(`未通过条目 ${id} 必须列出至少一项 gaps（缺口）`);
    }

    if (status === 'passed') {
      if (runMode === 'not_run') {
        report(`伪通过：未运行项 ${id} 不得标为通过`);
      } else if (runMode === 'offline' || runMode === 'synthetic') {
        report(`伪通过：离线/合成证据 ${id}（runMode=${runMode}）不得计为真实通过`);
      }
      if (authorization === 'pending') {
        report(`伪通过：缺授权项 ${id}（authorization=pending）不得标为通过`);
      }
      if (evidenceOk && item.evidence.length === 0) {
        report(`伪通过：无证据项 ${id} 不得标为通过`);
      }
      if (checklistValid) {
        const missing = REQUIRED_EVIDENCE_FIELDS.filter(field => item.evidenceChecklist[field] !== true);
        if (missing.length) report(`伪通过：证据清单未完整 ${id}（缺 ${missing.join(', ')}）不得标为通过`);
      }
      if (runMode === 'real') {
        const declared = [
          ['statusDetail', item.statusDetail],
          ['nextStep', item.nextStep],
          ...(evidenceOk ? item.evidence.map((entry, position) => [`evidence[${position}]`, entry]) : []),
          ...(gapsOk ? item.gaps.map((entry, position) => [`gaps[${position}]`, entry]) : []),
        ];
        for (const [field, text] of declared) {
          if (!isNonEmptyString(text)) continue;
          if (!REAL_PASS_CONTRADICTION_PATTERNS.some(pattern => pattern.test(text))) continue;
          report(`伪通过：${id} 声明 runMode=real 但自述为离线/合成/未运行执行（${field}：${text}）不得计为真实通过`);
          break;
        }
      }
    }

    if (item.firstPass === true) {
      if (status !== 'passed') {
        report(`首试标记矛盾：${id} firstPass=true 但 status=${status}`);
      }
      if (reworkOk && item.rework > 0) {
        report(`首试标记矛盾：${id} firstPass=true 但 rework=${item.rework}（返工后通过不得补记为首试通过）`);
      }
    }
  });

  if (errors.length) throw new TraceValidationError(errors);
  return state;
}

function countBy(values) {
  const counts = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}

function summarizeItems(items) {
  const fieldsTotal = items.length * REQUIRED_EVIDENCE_FIELDS.length;
  const fieldsComplete = items.reduce(
    (total, item) => total + REQUIRED_EVIDENCE_FIELDS.filter(field => item.evidenceChecklist[field] === true).length,
    0,
  );
  return {
    items: items.length,
    passed: items.filter(item => item.status === 'passed').length,
    not_passed: items.filter(item => item.status === 'not_passed').length,
    firstPass: items.filter(item => item.firstPass === true).length,
    reworkRounds: items.reduce((total, item) => total + item.rework, 0),
    evidenceFieldsComplete: fieldsComplete,
    evidenceFieldsTotal: fieldsTotal,
    evidencePercent: fieldsTotal > 0 ? round((fieldsComplete / fieldsTotal) * 100, 2) : 0,
  };
}

export function computeTrace(snapshot, state) {
  validateSnapshot(snapshot);
  validateState(state, snapshot);

  const stateById = new Map(state.items.map(item => [item.id, item]));
  const acceptanceTable = snapshot.acceptanceItems.map(definition => {
    const record = stateById.get(definition.id);
    const fieldsComplete = REQUIRED_EVIDENCE_FIELDS.filter(field => record.evidenceChecklist[field] === true);
    return {
      id: definition.id,
      name: definition.name,
      category: definition.category,
      primaryKr: definition.primaryKr,
      crossCuttingKrs: [...definition.crossCuttingKrs],
      passCriteria: definition.passCriteria,
      evidenceRequired: definition.evidenceRequired,
      status: record.status,
      statusDetail: record.statusDetail,
      runMode: record.runMode,
      authorization: record.authorization,
      evidence: [...record.evidence],
      evidenceChecklist: { ...record.evidenceChecklist },
      evidenceFieldsComplete: fieldsComplete,
      evidenceComplete: fieldsComplete.length === REQUIRED_EVIDENCE_FIELDS.length,
      firstPass: record.firstPass,
      rework: record.rework,
      gaps: [...record.gaps],
      nextStep: record.nextStep,
    };
  });
  const records = acceptanceTable.map(row => ({ ...row, evidenceChecklist: row.evidenceChecklist }));

  const totalItems = acceptanceTable.length;
  const passed = acceptanceTable.filter(row => row.status === 'passed').length;
  const firstPassCount = acceptanceTable.filter(row => row.firstPass === true).length;
  const reworkItems = acceptanceTable.filter(row => row.rework > 0);
  const fieldsComplete = acceptanceTable.reduce((total, row) => total + row.evidenceFieldsComplete.length, 0);
  const fieldsTotal = totalItems * REQUIRED_EVIDENCE_FIELDS.length;
  const itemsComplete = acceptanceTable.filter(row => row.evidenceComplete).length;

  const missingByField = {};
  for (const field of REQUIRED_EVIDENCE_FIELDS) {
    const missing = acceptanceTable.filter(row => row.evidenceChecklist[field] !== true).map(row => row.id);
    missingByField[field] = { count: missing.length, items: missing };
  }

  const runModeCounts = { not_run: 0, offline: 0, synthetic: 0, real: 0 };
  for (const row of acceptanceTable) runModeCounts[row.runMode] += 1;
  const pendingAuthorization = acceptanceTable.filter(row => row.authorization === 'pending').map(row => row.id);

  const krTable = snapshot.krs.map(kr => {
    const uniqueItemIds = [...new Set(kr.items)];
    const scoped = uniqueItemIds.map(id => records.find(row => row.id === id)).filter(Boolean);
    return {
      id: kr.id,
      name: kr.name,
      objective: kr.objective,
      order: kr.order,
      role: kr.role,
      items: uniqueItemIds,
      quantitative: Boolean(kr.quantitative),
      quantitativeFloor: kr.quantitative?.floor ?? null,
      stats: summarizeItems(scoped),
    };
  });

  const matrix = {
    itemIds: acceptanceTable.map(row => row.id),
    rows: snapshot.krs.map(kr => ({
      krId: kr.id,
      role: kr.role,
      relations: acceptanceTable.map(row => {
        if (row.primaryKr === kr.id) return 'primary';
        if (row.crossCuttingKrs.includes(kr.id)) return 'cross_cutting';
        return 'not_applicable';
      }),
    })),
  };

  const offlineOrSyntheticOnly = runModeCounts.real === 0;
  const disclosure = {
    offlineOrSyntheticOnly,
    realPassCount: passed,
    realPassTotal: totalItems,
    realRunDependencies: [
      'item 120（浏览器 66 题真实首试，WEB-01）',
      'item 121（Windows 桌面 65 题真实桌面，DESK-01/03）',
      'Mac 真机（DESK-02/03）',
      '真实 AD 联调与真机串流（REMOTE）',
      '真实麦克风/STT/叠加层（LIVE）',
      '真实发布通道升级/回滚（SDK-05）',
    ],
    statement: `当前为离线/合成状态追踪，不代表真实首试/真机通过：${totalItems} 项中真实通过 ${passed}/${totalItems}、首次通过 ${firstPassCount}/${totalItems}，真实运行依赖 item 120/121 等用户授权。`,
    limitations: [
      '证据完整率按 5 项证据清单（requirement/execution/targetVerification/independentReview/evidenceReference）逐项统计；真实目标端验证（targetVerification）当前为 0/26。',
      '返工次数只统计既有离线/合成复核轮次（FAIL/Minor 整改后增量复核），不代表真实验收返工。',
      'firstPass 仅在 status=passed 且 rework=0 时允许为 true；未运行、缺授权、离线或合成证据一律 not_passed。',
      'KR 行内统计只覆盖该 KR 引用的验收项；全局统计对 26 项各计一次，禁止按 KR 重复累加。',
      '状态输入来自 kr-gap-plan-20261221.md §2/§4 仓库外只读盘点；后续证据变化需更新状态 JSON 并重跑本工具。',
    ],
  };

  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    ok: true,
    generatedAt: snapshot.generatedAt,
    snapshot: {
      snapshotId: snapshot.snapshotId,
      source: { ...snapshot.source },
      docSha256Verified: false,
      docContentVerified: false,
    },
    stateMetadata: {
      schemaVersion: state.schemaVersion,
      generatedAt: state.generatedAt,
      basis: state.basis ? { ...state.basis } : null,
      statement: typeof state.disclosure === 'string' ? state.disclosure : null,
    },
    counts: {
      objectives: new Set(snapshot.krs.map(kr => kr.objective)).size,
      krs: snapshot.krs.length,
      primaryKrs: snapshot.krs.filter(kr => kr.role === 'primary').length,
      crossCuttingKrs: snapshot.krs.filter(kr => kr.role === 'cross_cutting').length,
      acceptanceItems: totalItems,
      categories: snapshot.categories.length,
    },
    statusCounts: { passed, not_passed: totalItems - passed },
    realPass: {
      passed,
      total: totalItems,
      rate: round(passed / totalItems, 6),
      percent: round((passed / totalItems) * 100, 2),
    },
    firstPass: {
      firstPass: firstPassCount,
      total: totalItems,
      rate: round(firstPassCount / totalItems, 6),
      percent: round((firstPassCount / totalItems) * 100, 2),
    },
    rework: {
      itemsWithRework: reworkItems.length,
      totalRounds: reworkItems.reduce((total, row) => total + row.rework, 0),
      maxPerItem: acceptanceTable.reduce((max, row) => Math.max(max, row.rework), 0),
      byItem: reworkItems.map(row => ({ id: row.id, rework: row.rework })),
      byPrimaryKr: Object.fromEntries(
        snapshot.krs.filter(kr => kr.role === 'primary').map(kr => [
          kr.id,
          [...new Set(kr.items)].reduce((total, id) => total + (stateById.get(id)?.rework ?? 0), 0),
        ]),
      ),
    },
    evidenceCompleteness: {
      requiredFields: [...REQUIRED_EVIDENCE_FIELDS],
      fieldsComplete,
      fieldsTotal,
      fieldRate: round(fieldsComplete / fieldsTotal, 6),
      fieldPercent: round((fieldsComplete / fieldsTotal) * 100, 2),
      itemsComplete,
      itemsTotal: totalItems,
      itemRate: round(itemsComplete / totalItems, 6),
      itemPercent: round((itemsComplete / totalItems) * 100, 2),
      missingByField,
    },
    runModeCounts,
    authorization: {
      ...countBy(acceptanceTable.map(row => row.authorization)),
      pendingItems: pendingAuthorization,
      pendingCount: pendingAuthorization.length,
      grantedCount: acceptanceTable.filter(row => row.authorization === 'granted').length,
      notRequiredCount: acceptanceTable.filter(row => row.authorization === 'not_required').length,
    },
    krTable,
    acceptanceTable,
    matrix,
    disclosure,
  };
}

export function buildReport({ snapshot, state, docSha256, docBytes } = {}) {
  validateSnapshot(snapshot);
  let verifiedSha = null;
  let contentVerified = false;
  if (docBytes !== undefined && docBytes !== null) {
    const result = verifySnapshotAgainstDocument(snapshot, docBytes);
    verifiedSha = result.sha256;
    contentVerified = true;
  }
  validateState(state, snapshot);
  if (verifiedSha === null && docSha256 !== undefined && docSha256 !== null) {
    verifiedSha = verifySnapshotDocHash(snapshot, docSha256);
  }
  const report = computeTrace(snapshot, state);
  report.snapshot.docSha256Verified = Boolean(verifiedSha);
  report.snapshot.docContentVerified = contentVerified;
  if (verifiedSha) report.snapshot.source.sha256 = verifiedSha;
  return report;
}

export function renderMarkdown(report) {
  const lines = [];
  lines.push('# AAP KR3.1 26 项验收逐项追踪台账（离线/合成追踪）');
  lines.push('');
  lines.push(`- 快照来源：\`${report.snapshot.source.path}\` @ ${report.snapshot.source.commitShort}（sha256 \`${report.snapshot.source.sha256}\`）`);
  lines.push(`- 规模：${report.counts.krs} KR（${report.counts.primaryKrs} 主责 + ${report.counts.crossCuttingKrs} 贯穿）× ${report.counts.acceptanceItems} 项验收`);
  lines.push(`- 真实通过：${report.realPass.passed}/${report.realPass.total}（${report.realPass.percent}%）｜首次通过：${report.firstPass.firstPass}/${report.firstPass.total}（${report.firstPass.percent}%）`);
  lines.push(`- 返工：${report.rework.itemsWithRework} 项 / ${report.rework.totalRounds} 轮（最大 ${report.rework.maxPerItem} 轮/项）｜证据完整率：${report.evidenceCompleteness.fieldsComplete}/${report.evidenceCompleteness.fieldsTotal}（${report.evidenceCompleteness.fieldPercent}%）；全证据项 ${report.evidenceCompleteness.itemsComplete}/${report.evidenceCompleteness.itemsTotal}`);
  lines.push(`- 运行模式：not_run=${report.runModeCounts.not_run}、offline=${report.runModeCounts.offline}、synthetic=${report.runModeCounts.synthetic}、real=${report.runModeCounts.real}；pending 授权 ${report.authorization.pendingCount} 项`);
  lines.push(`- 声明：${report.disclosure.statement}`);
  lines.push('');
  lines.push('## 26 项验收逐项状态表');
  lines.push('');
  lines.push('| 验收项 | 主责 KR | 贯穿 KR | 状态 | 运行模式 | 授权 | 首次通过 | 返工 | 证据字段 | 缺口 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const row of report.acceptanceTable) {
    const cross = row.crossCuttingKrs.length ? row.crossCuttingKrs.join('、') : '—';
    const gaps = row.gaps.length ? row.gaps.join('；').replace(/\|/g, '／') : '—';
    lines.push(`| ${row.id} ${row.name} | ${row.primaryKr} | ${cross} | ${row.status} | ${row.runMode} | ${row.authorization} | ${row.firstPass ? '是' : '否'} | ${row.rework} | ${row.evidenceFieldsComplete.length}/${REQUIRED_EVIDENCE_FIELDS.length} | ${gaps} |`);
  }
  lines.push('');
  lines.push('## 16 KR 汇总');
  lines.push('');
  lines.push('| KR | 角色 | 引用项 | 通过 | 未通过 | 首次通过 | 返工轮次 | 证据完整 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const kr of report.krTable) {
    lines.push(`| ${kr.id} ${kr.name} | ${kr.role} | ${kr.items.join('、')} | ${kr.stats.passed} | ${kr.stats.not_passed} | ${kr.stats.firstPass} | ${kr.stats.reworkRounds} | ${kr.stats.evidenceFieldsComplete}/${kr.stats.evidenceFieldsTotal}（${kr.stats.evidencePercent}%） |`);
  }
  lines.push('');
  lines.push('## 局限与披露');
  lines.push('');
  for (const note of report.disclosure.limitations) lines.push(`- ${note}`);
  lines.push(`- 真实运行依赖：${report.disclosure.realRunDependencies.join('；')}`);
  return `${lines.join('\n')}\n`;
}

export function parseArgs(argv) {
  const options = { help: false, json: false, out: null, snapshot: null, state: null, doc: null };
  const takeValue = (index, flag) => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new UsageError(`${flag} 需要参数值`);
    return value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--out') { options.out = takeValue(index, '--out'); index += 1; }
    else if (arg.startsWith('--out=')) options.out = arg.slice('--out='.length);
    else if (arg === '--state') { options.state = takeValue(index, '--state'); index += 1; }
    else if (arg.startsWith('--state=')) options.state = arg.slice('--state='.length);
    else if (arg === '--snapshot') { options.snapshot = takeValue(index, '--snapshot'); index += 1; }
    else if (arg.startsWith('--snapshot=')) options.snapshot = arg.slice('--snapshot='.length);
    else if (arg === '--doc') { options.doc = takeValue(index, '--doc'); index += 1; }
    else if (arg.startsWith('--doc=')) options.doc = arg.slice('--doc='.length);
    else throw new UsageError(`未知参数：${arg}`);
  }
  if (options.out === '') throw new UsageError('--out 不能为空');
  if (options.state === '') throw new UsageError('--state 不能为空');
  if (options.snapshot === '') throw new UsageError('--snapshot 不能为空');
  if (options.doc === '') throw new UsageError('--doc 不能为空');
  return options;
}

function usageText() {
  return [
    '用法：node scripts/okr-acceptance-trace-baseline.mjs [选项]',
    '',
    'KR3.1 26 项验收逐项追踪台账：读取固定快照与离线/合成状态，输出 16 KR × 26 项状态表与统计。',
    '',
    '选项：',
    `  --out <path>       写入完整 JSON 证据（建议仓库外 okr-evidence/ 路径）`,
    `  --state <path>     追踪状态 JSON（默认 ${DEFAULT_STATE_PATH}）`,
    `  --snapshot <path>  固定快照 JSON（默认 ${DEFAULT_SNAPSHOT_PATH}）`,
    `  --doc <path>       主线文档（默认 ${DEFAULT_DOC_PATH}；校验 sha256 与正文逐字段一致性）`,
    '  --json             在 stdout 输出完整 JSON（默认输出 Markdown 摘要）',
    '  --help, -h         显示帮助',
    '',
    '退出码：0 成功；1 fail-closed 校验失败或运行错误（不写 --out）；2 参数错误。',
  ].join('\n');
}

async function readJsonFile(path, label) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    throw new TraceValidationError([`无法读取${label}：${path}（${error.code ?? error.message}）`]);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new TraceValidationError([`${label}不是合法 JSON：${path}（${error.message}）`]);
  }
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`[okr-acceptance-trace-baseline] ${error.message}`);
    return error instanceof UsageError ? error.exitCode : 1;
  }
  if (options.help) {
    process.stdout.write(`${usageText()}\n`);
    return 0;
  }

  const snapshotPath = options.snapshot ? resolve(options.snapshot) : DEFAULT_SNAPSHOT_PATH;
  const statePath = options.state ? resolve(options.state) : DEFAULT_STATE_PATH;
  const docPath = options.doc ? resolve(options.doc) : DEFAULT_DOC_PATH;

  const snapshot = await readJsonFile(snapshotPath, '固定快照');
  validateSnapshot(snapshot);
  let docBytes;
  try {
    docBytes = await readFile(docPath);
  } catch (error) {
    throw new TraceValidationError([`无法读取主线文档：${docPath}（${error.code ?? error.message}）`]);
  }
  const state = await readJsonFile(statePath, '追踪状态');
  const report = buildReport({ snapshot, state, docBytes });

  if (options.out) {
    const outPath = resolve(options.out);
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  if (options.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else process.stdout.write(renderMarkdown(report));
  return 0;
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().then(code => {
    process.exitCode = code;
  }).catch(error => {
    if (error instanceof TraceValidationError) {
      for (const message of error.errors) console.error(`[okr-acceptance-trace-baseline] ${message}`);
      process.exitCode = error.exitCode;
    } else if (error instanceof UsageError) {
      console.error(`[okr-acceptance-trace-baseline] ${error.message}`);
      process.exitCode = error.exitCode;
    } else {
      console.error(`[okr-acceptance-trace-baseline] ${error?.message ?? error}`);
      process.exitCode = 1;
    }
  });
}
