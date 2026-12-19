import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { PHOSPHOR_PATHS, PHOSPHOR_VIEWBOX, createIconElement, renderIconSvg } from './icons.mjs';
import { runNegativeSelfTests, verifyDesignTokens } from '../../../scripts/check-design-tokens.mjs';

const EXT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(EXT_DIR, '../../..');

test('design tokens verifier passes on current repository with zero violations', async () => {
  const result = await verifyDesignTokens({ root: REPO_ROOT });
  assert.equal(result.ok, true, `Unexpected violations:\n${result.violations.join('\n')}`);
  assert.equal(result.violations.length, 0);
  assert.ok(result.stats.tokenCount >= 60, `Expected rich token set, got ${result.stats.tokenCount}`);
  assert.ok(result.stats.htmlFiles >= 1);
  assert.ok(result.stats.cssFiles >= 1);
  assert.ok(result.stats.jsFiles >= 2);
});

test('design tokens verifier rejects all negative fixture cases', async () => {
  const results = await runNegativeSelfTests({ root: REPO_ROOT });
  assert.ok(results.length >= 18);
  const failed = results.filter(r => !r.passed);
  assert.deepEqual(failed, [], `Negative cases not caught: ${failed.map(f => f.name).join(', ')}`);
});

test('design tokens verifier accepts reduced-motion block placed before trailing rules', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'aap-ds-pos-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const uiDir = path.join(temp, 'ui');
  await mkdir(uiDir, { recursive: true });
  const json = await readFile(path.join(EXT_DIR, 'design-tokens.json'), 'utf8');
  const tokensCss = await readFile(path.join(EXT_DIR, 'tokens.css'), 'utf8');
  const tokensWithTrailingRule = `${tokensCss}\n@layer utilities {\n  .after-reduced-motion { display: block; }\n}\n`;
  await writeFile(path.join(uiDir, 'design-tokens.json'), json, 'utf8');
  await writeFile(path.join(uiDir, 'tokens.css'), tokensWithTrailingRule, 'utf8');
  await writeFile(path.join(uiDir, 'panel.html'), '<!doctype html><html lang="zh-CN"><head><link rel="stylesheet" href="tokens.css"><link rel="stylesheet" href="panel.css"></head><body><button type="button">ok</button></body></html>', 'utf8');
  await writeFile(path.join(uiDir, 'panel.css'), '.ok { color: var(--fg); }', 'utf8');

  const result = await verifyDesignTokens({ root: temp, uiDir: 'ui' });
  assert.equal(result.ok, true, `Expected pass with trailing rule after reduced-motion, got:\n${result.violations.join('\n')}`);
});

test('icons helper renders Phosphor 256x256 SVGs and rejects unknown icons', () => {
  for (const name of Object.keys(PHOSPHOR_PATHS)) {
    const svg = renderIconSvg(name, 'sm', 'demo');
    assert.ok(svg.includes(`viewBox="${PHOSPHOR_VIEWBOX}"`), `${name} missing 256x256 viewBox`);
    assert.ok(svg.includes('aria-hidden="true"'), `${name} missing aria-hidden`);
    assert.ok(svg.includes('focusable="false"'), `${name} missing focusable=false`);
    assert.ok(svg.includes('fill="currentColor"'), `${name} missing fill=currentColor`);
  }

  const fakeDoc = {
    createElementNS(ns, tag) {
      return {
        ns,
        tag,
        attrs: {},
        children: [],
        setAttribute(k, v) { this.attrs[k] = v; },
        appendChild(child) { this.children.push(child); },
      };
    },
  };
  const el = createIconElement('check', 'sm', 'dd-ic', fakeDoc);
  assert.equal(el.tag, 'svg');
  assert.equal(el.attrs.viewBox, PHOSPHOR_VIEWBOX);
  assert.equal(el.attrs.width, '14');
  assert.equal(el.attrs['aria-hidden'], 'true');
  assert.equal(el.children.length, 1);
  assert.equal(el.children[0].tag, 'path');
  assert.equal(el.children[0].attrs.d, PHOSPHOR_PATHS.check);

  assert.throws(() => renderIconSvg('nonexistent-icon'), /Unknown Phosphor icon/);
  assert.throws(() => createIconElement('nonexistent-icon', 'sm', '', fakeDoc), /Unknown Phosphor icon/);
});

test('icons.mjs includes full upstream Phosphor Icons MIT copyright and license notice', async () => {
  const src = await readFile(path.join(EXT_DIR, 'icons.mjs'), 'utf8');
  assert.match(src, /Copyright \(c\) 2020-2021 Phosphor Icons/);
  assert.match(src, /MIT License/);
  assert.match(src, /Permission is hereby granted, free of charge/);
  assert.match(src, /THE SOFTWARE IS PROVIDED "AS IS"/);
  assert.match(src, /@phosphor-icons\/web\/-\/web-2\.1\.1\.tgz/);
});

test('pair.html loads tokens before popup.css and preserves critical controls and ARIA wiring', async () => {
  const html = await readFile(path.join(EXT_DIR, 'pair.html'), 'utf8');
  const pairJs = await readFile(path.join(EXT_DIR, 'pair.js'), 'utf8');
  const tokensPos = html.indexOf('href="tokens.css"');
  const popupPos = html.indexOf('href="popup.css"');
  assert.ok(tokensPos > 0 && popupPos > tokensPos, 'tokens.css must be linked before popup.css');
  assert.ok(html.includes('<meta name="color-scheme" content="dark light">'));

  // Key IDs and safety notices must stay intact for pair.js & worker integration
  for (const id of [
    'master-toggle', 'master-label', 'conn-jump', 'conn-dot', 'conn-text',
    'tab-headers', 'tab-pair', 'tab-btn-headers', 'tab-btn-pair',
    'profile-trigger', 'profile-menu', 'headers-list', 'btn-add-header',
    'status', 'provider', 'allow-current', 'allow', 'unpair', 'overview',
    'mcp-strip', 'mcp-strip-title-text', 'mcp-tasks-box', 'residual-strip',
    'modal-io', 'modal-dup', 'modal-del', 'toast',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `pair.html missing #${id}`);
  }
  assert.ok(html.includes('忽略插件手动配置'), 'MCP isolation badge text missing');
  assert.ok(html.includes('role="tablist"'));
  assert.ok(html.includes('role="tabpanel"'));
  assert.ok(html.includes('aria-controls="tab-headers"'));
  assert.ok(html.includes('aria-controls="tab-pair"'));
  assert.ok(html.includes('aria-labelledby="tab-btn-headers"'));
  assert.ok(html.includes('aria-labelledby="tab-btn-pair"'));
  assert.match(html, /id="tab-btn-headers"[\s\S]*?tabindex="0"/);
  assert.match(html, /id="tab-btn-pair"[\s\S]*?tabindex="-1"/);
  assert.match(pairJs, /btn\.setAttribute\('tabindex',\s*isAct\s*\?\s*'0'\s*:\s*'-1'\)/);
  assert.ok(html.includes('<button type="button" id="conn-jump"'), 'conn-jump should be a focusable button');
});

test('popup.css stays token-driven and tokens.css covers dark, light, and reduced-motion', async () => {
  const tokensCss = await readFile(path.join(EXT_DIR, 'tokens.css'), 'utf8');
  const popupCss = await readFile(path.join(EXT_DIR, 'popup.css'), 'utf8');

  assert.match(tokensCss, /@layer\s+reset,\s*tokens,\s*base,\s*components,\s*utilities;/);
  assert.match(tokensCss, /color-scheme:\s*dark;/);
  assert.match(tokensCss, /@media\s*\(prefers-color-scheme:\s*light\)/);
  assert.match(tokensCss, /\[data-theme="light"\],\s*\.light/);
  assert.match(tokensCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);

  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(popupCss), false, 'popup.css must not hardcode hex colors');
  assert.equal(/rgba?\s*\(/i.test(popupCss), false, 'popup.css must not hardcode rgb/rgba colors');
  assert.equal(/font-weight\s*:\s*(?:700|800|900|bold|bolder)/i.test(popupCss), false, 'popup.css must not use >=700 weights');
  assert.match(popupCss, /font-variant-numeric:\s*tabular-nums;/);
  assert.match(popupCss, /:focus-visible/);
});
