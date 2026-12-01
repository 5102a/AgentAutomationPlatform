import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';

/**
 * 同名遮蔽导致的暂时性死区。
 *
 * 真实缺陷：写成 `const currentUrl = await currentUrl(page)`，
 * 同一作用域内的同名声明会遮蔽外层函数，右侧求值时变量仍在 TDZ，
 * 必然抛 "Cannot access 'currentUrl' before initialization"。
 *
 * 后果比崩溃本身更隐蔽：WAIT_TIMEOUT 是**诊断路径**，它的责任是告诉
 * 调用方"等了哪个条件、等了多久、现在在哪一页"。因为这一行，这条诊断
 * 从来没成功输出过，调用方看到的始终是一个莫名的 TDZ 错误。
 * 这正是错误保真的对立面——诊断代码本身不能先把原因吃掉。
 *
 * 这里对整个 MCP 目录做模式扫描，防止以后再写出来。
 */

const DIR = new URL('./', import.meta.url);

async function mcpSources() {
  const entries = await readdir(DIR, { withFileTypes: true });
  return entries
    .filter(e => e.isFile() && e.name.endsWith('.mjs') && !e.name.endsWith('.test.mjs'))
    .map(e => e.name);
}

test('不存在 const x = await x(...) 形式的自我遮蔽', async () => {
  const offenders = [];
  for (const name of await mcpSources()) {
    const source = await readFile(new URL(name, DIR), 'utf8');
    const lines = source.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      // 跳过注释行：说明这个坑的文字本身不该被判为坑
      const trimmed = lines[i].trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
      const match = /\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?\1\s*\(/.exec(lines[i]);
      if (match) offenders.push(`${name}:${i + 1} const ${match[1]} = ${match[1]}(...)`);
    }
  }
  assert.deepEqual(offenders, [], `发现自我遮蔽声明：\n${offenders.join('\n')}`);
});

test('WAIT_TIMEOUT 使用独立变量名记录当前地址', async () => {
  const source = await readFile(new URL('./stagehand-paired-browser.mjs', DIR), 'utf8');
  const idx = source.indexOf('WAIT_TIMEOUT: waited');
  assert.ok(idx > 0, '应当存在 WAIT_TIMEOUT 诊断');
  const before = source.slice(Math.max(0, idx - 400), idx);
  assert.match(before, /observedUrl/, '应当用与函数同名的变量记录地址，避免遮蔽');
});

/**
 * 闭包作用域一致性。
 *
 * 真实缺陷：captureInlinePreview 与 savePng 依赖 captureRawImage，
 * 但后者定义在 createStagehandPairedBrowser 内部，前两者却在顶层，
 * 运行时报 "captureRawImage is not defined"——截图能力整个失效，
 * 而错误信息只说"未定义"，很难联想到作用域。
 *
 * 这里断言三个函数处在同一深度，防止重构时被拆散。
 */
test('截图相关函数必须在同一个闭包里', async () => {
  const source = await readFile(new URL('./stagehand-paired-browser.mjs', DIR), 'utf8');
  const lines = source.split(/\r?\n/);
  const depthAt = [];
  let depth = 0;
  for (let i = 0; i < lines.length; i += 1) {
    depthAt[i] = depth;
    for (const ch of lines[i]) {
      if (ch === '{') depth += 1;
      if (ch === '}') depth -= 1;
    }
  }
  const locate = name => lines.findIndex(l => l.includes(`async function ${name}(`));
  const raw = locate('captureRawImage');
  const inline = locate('captureInlinePreview');
  const save = locate('savePng');
  assert.ok(raw > 0 && inline > 0 && save > 0, '三个函数都应存在');
  assert.equal(depthAt[inline], depthAt[raw], 'captureInlinePreview 必须与 captureRawImage 同深度');
  assert.equal(depthAt[save], depthAt[raw], 'savePng 必须与 captureRawImage 同深度');
});
