// Official Phosphor Icons Regular v2.1.1 (256x256 optical grid)
// Vendored subset for AAP Stagehand extension popup — zero runtime dependencies.
// Source: https://registry.npmjs.org/@phosphor-icons/web/-/web-2.1.1.tgz
/*
MIT License

Copyright (c) 2020-2021 Phosphor Icons

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
export const PHOSPHOR_VIEWBOX = '0 0 256 256';

export const PHOSPHOR_SIZES = Object.freeze({
  xs: 12,
  sm: 14,
  md: 16,
  lg: 18,
});

export const PHOSPHOR_PATHS = Object.freeze({
  plus: 'M224,128a8,8,0,0,1-8,8H136v80a8,8,0,0,1-16,0V136H40a8,8,0,0,1,0-16h80V40a8,8,0,0,1,16,0v80h80A8,8,0,0,1,224,128Z',
  copy: 'M216,32H88a8,8,0,0,0-8,8V80H40a8,8,0,0,0-8,8V216a8,8,0,0,0,8,8H168a8,8,0,0,0,8-8V176h40a8,8,0,0,0,8-8V40A8,8,0,0,0,216,32ZM160,208H48V96H160Zm48-48H176V88a8,8,0,0,0-8-8H96V48H208Z',
  x: 'M205.66,194.34a8,8,0,0,1-11.32,11.32L128,139.31,61.66,205.66a8,8,0,0,1-11.32-11.32L116.69,128,50.34,61.66A8,8,0,0,1,61.66,50.34L128,116.69l66.34-66.35a8,8,0,0,1,11.32,11.32L139.31,128Z',
  swap: 'M213.66,181.66l-32,32a8,8,0,0,1-11.32-11.32L188.69,184H48a8,8,0,0,1,0-16H188.69l-18.35-18.34a8,8,0,0,1,11.32-11.32l32,32A8,8,0,0,1,213.66,181.66Zm-139.32-64a8,8,0,0,0,11.32-11.32L67.31,88H208a8,8,0,0,0,0-16H67.31L85.66,53.66A8,8,0,0,0,74.34,42.34l-32,32a8,8,0,0,0,0,11.32Z',
  lightning: 'M215.79,118.17a8,8,0,0,0-5-5.66L153.18,90.9l14.66-73.33a8,8,0,0,0-13.69-7l-112,120a8,8,0,0,0,3,13l57.63,21.61L88.16,238.43a8,8,0,0,0,13.69,7l112-120A8,8,0,0,0,215.79,118.17ZM109.37,214l10.47-52.38a8,8,0,0,0-5-9.06L62,132.71l84.62-90.66L136.16,94.43a8,8,0,0,0,5,9.06l52.8,19.8Z',
  caretDown: 'M213.66,101.66l-80,80a8,8,0,0,1-11.32,0l-80-80A8,8,0,0,1,53.66,90.34L128,164.69l74.34-74.35a8,8,0,0,1,11.32,11.32Z',
  check: 'M229.66,77.66l-128,128a8,8,0,0,1-11.32,0l-56-56a8,8,0,0,1,11.32-11.32L96,188.69,218.34,66.34a8,8,0,0,1,11.32,11.32Z',
});

export function iconSizePx(size = 'sm') {
  return typeof size === 'number' ? size : (PHOSPHOR_SIZES[size] ?? PHOSPHOR_SIZES.sm);
}

export function renderIconSvg(name, size = 'sm', className = '') {
  const pathData = PHOSPHOR_PATHS[name];
  if (!pathData) throw new Error(`Unknown Phosphor icon: ${name}`);
  const px = iconSizePx(size);
  const cls = className ? `ph-ic ${className}` : 'ph-ic';
  return `<svg class="${cls}" width="${px}" height="${px}" viewBox="${PHOSPHOR_VIEWBOX}" fill="currentColor" aria-hidden="true" focusable="false"><path d="${pathData}"/></svg>`;
}

export function createIconElement(name, size = 'sm', className = '', doc = globalThis.document) {
  const pathData = PHOSPHOR_PATHS[name];
  if (!pathData) throw new Error(`Unknown Phosphor icon: ${name}`);
  const ns = 'http://www.w3.org/2000/svg';
  const px = String(iconSizePx(size));
  const svg = doc.createElementNS(ns, 'svg');
  svg.setAttribute('class', className ? `ph-ic ${className}` : 'ph-ic');
  svg.setAttribute('width', px);
  svg.setAttribute('height', px);
  svg.setAttribute('viewBox', PHOSPHOR_VIEWBOX);
  svg.setAttribute('fill', 'currentColor');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = doc.createElementNS(ns, 'path');
  path.setAttribute('d', pathData);
  svg.appendChild(path);
  return svg;
}
