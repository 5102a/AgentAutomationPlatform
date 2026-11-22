import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { test } from 'node:test';
import { chooseRange, readSource } from '../src/mv/source.ts';

// ACP 成片引用的路径安全边界：`src/mv/source.ts` 的 `asset()` 只接受相对路径，
// 并在 `realpath` 之后判断是否仍在运行目录内。三条边界必须各自独立成立：
// 绝对路径直接拒绝、`..` 穿越拒绝、指向运行目录外的链接在解析真实路径后拒绝。
// 若只看字符串前缀（不 realpath），第三条会被绕过；若只 realpath（不先拒绝绝对路径），
// 第一条在「绝对路径恰好落在目录内」时会被放行。
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const MV_SHA = sha256('aap-mv-fixture');
const PROPOSAL_DIGEST = sha256('aap-mv-proposal');
const CONFIRMED_AT = '2026-11-23T00:00:00.000Z';

// 写入一份完全合法的最小 ACP 目录，只有 `proposal.mv.path` 由用例指定。
// 其余字段一次写对，失败就只可能来自被测的那条路径边界。
async function writeAcdSource(root: string, mvPath: string) {
  const put = async (path: string, body: unknown) => {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), JSON.stringify(body), 'utf8');
  };
  await put('proposal/proposal.json', {
    mv: { path: mvPath, sha256: MV_SHA },
    proposal_digest: PROPOSAL_DIGEST,
    scope: 'full',
    aspect_ratio: '16:9',
  });
  await put('attach/attach-receipt.json', {
    schema: 'mv-attach-receipt-v1',
    video: { sha256: MV_SHA },
    aspect_ratio: '16:9',
    confirmation: {
      decision: 'approve',
      mv_sha256: MV_SHA,
      proposal_digest: PROPOSAL_DIGEST,
      confirmed_at: CONFIRMED_AT,
    },
  });
  await put(`clips/${MV_SHA.slice(0, 12)}/clips.json`, {
    schema: 'mv-clips-v1',
    mv_sha256: MV_SHA,
    clips: [{
      clip_id: 'clip-1', start_sec: 3, end_sec: 28, lines: ['第一句'], subtitles_burned: true,
    }],
  });
}

async function fixture() {
  const base = await mkdtemp(join(tmpdir(), 'aap-mv-source-'));
  const root = join(base, 'run');
  await mkdir(root, { recursive: true });
  return { base, root };
}

// 与 release / harness 测试一致：只删除本次 mkdtemp 在临时根内创建的目录。
async function dispose(base: string) {
  const temp = await realpath(tmpdir());
  const actual = await realpath(base);
  const inside = actual !== temp && actual.startsWith(temp.endsWith(sep) ? temp : `${temp}${sep}`);
  if (!inside || !basename(actual).startsWith('aap-mv-source-')) {
    throw new Error(`拒绝清理非本次临时目录：${actual}`);
  }
  await rm(actual, { recursive: true, force: true });
}

test('readSource accepts a relative path that stays inside the run directory', async () => {
  const { base, root } = await fixture();
  try {
    await mkdir(join(root, 'media'), { recursive: true });
    await writeFile(join(root, 'media', 'final.mp4'), 'BYTES', 'utf8');
    await writeAcdSource(root, 'media/final.mp4');
    const source = await readSource(root, '成片标题');
    assert.equal(source.title, '成片标题');
    assert.equal(source.sha256, MV_SHA);
    assert.equal(source.aspect, '16:9');
    assert.equal(source.confirmedAt, CONFIRMED_AT);
    assert.equal(await realpath(source.path), await realpath(join(root, 'media', 'final.mp4')));
    assert.equal(source.candidates.length, 1);
    assert.deepEqual(source.candidates[0], { id: 'clip-1', start: 3, end: 28, lineCount: 1 });
    // sourceRef 只由「母片摘要 + 画幅 + 候选」确定性推导，与路径无关。
    assert.equal(source.sourceRef, createHash('sha256')
      .update(JSON.stringify([MV_SHA, '16:9', source.candidates]))
      .digest('hex'));
  } finally {
    await dispose(base);
  }
});

test('readSource rejects an absolute mv path even when it points inside the run directory', async () => {
  const { base, root } = await fixture();
  try {
    await mkdir(join(root, 'media'), { recursive: true });
    const inside = join(root, 'media', 'final.mp4');
    await writeFile(inside, 'BYTES', 'utf8');
    // 绝对路径即使落在运行目录内也必须拒绝：发行链只接受相对引用，
    // 否则同一份产物在不同机器上会因为宿主路径不同而不可复现。
    await writeAcdSource(root, inside);
    await assert.rejects(readSource(root, '成片标题'), /ACP 产物引用必须是相对路径/);
  } finally {
    await dispose(base);
  }
});

test('readSource rejects a .. traversal that escapes the run directory', async () => {
  const { base, root } = await fixture();
  try {
    // 逃逸目标真实存在：拒绝必须来自边界判定，而不是「文件不存在」。
    await writeFile(join(base, 'escape.mp4'), 'OUTSIDE', 'utf8');
    await mkdir(join(root, 'media'), { recursive: true });
    await writeFile(join(base, 'run', 'media', 'inner.mp4'), 'INNER', 'utf8');
    await writeAcdSource(root, '../escape.mp4');
    await assert.rejects(readSource(root, '成片标题'), /ACP 产物引用超出运行目录/);

    // 先进入子目录再逐级回溯的等价写法同样拒绝。
    await writeAcdSource(root, 'media/../../escape.mp4');
    await assert.rejects(readSource(root, '成片标题'), /ACP 产物引用超出运行目录/);
  } finally {
    await dispose(base);
  }
});

test('readSource rejects a link that points outside the run directory', async () => {
  const { base, root } = await fixture();
  try {
    const outside = join(base, 'outside');
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, 'final.mp4'), 'OUTSIDE', 'utf8');
    // 链接的**文本路径**仍在运行目录内，只有 realpath 之后才看得出越界。
    // 这条边界是这个用例的核心：不做 realpath 的字符串前缀检查会直接放行。
    await symlink(outside, join(root, 'link'), 'junction');
    await writeAcdSource(root, 'link/final.mp4');
    await assert.rejects(readSource(root, '成片标题'), /ACP 产物引用超出运行目录/);
  } finally {
    await dispose(base);
  }
});

test('chooseRange picks the closest registered clip and rejects an empty candidate set', () => {
  const candidate = (id: string, start: number, end: number) => ({
    id, start, end, lineCount: 1,
  });
  const candidates = [
    candidate('short', 0, 10), // 10 秒，低于 20 秒下限
    candidate('best', 100, 125), // 25 秒，最接近 25 秒目标
    candidate('long', 200, 236), // 36 秒，高于 35 秒上限
    candidate('near', 300, 327), // 27 秒，次优
  ];
  assert.equal(chooseRange(candidates, 25).id, 'best');
  assert.equal(chooseRange(candidates, 30).id, 'near');
  // 只保留 20 至 35 秒的片段；没有候选时明确报错而不是返回 undefined。
  assert.throws(() => chooseRange([candidate('short', 0, 10)], 25), /20 至 35 秒/);
  assert.throws(() => chooseRange([], 25), /20 至 35 秒/);
});
