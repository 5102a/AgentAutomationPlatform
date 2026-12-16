const FORBIDDEN_HEADERS = new Set([
  'host', 'content-length', 'connection', 'keep-alive', 'transfer-encoding',
  'upgrade', 'te', 'trailer', 'via', 'expect', 'date', '__proto__', 'constructor', 'prototype',
]);
const SENSITIVE_HEADER_RE = /^(?:authorization|cookie2?|set-cookie|x-api-key|api-key|x-auth-token|x-csrf-token|x-xsrf-token|proxy-authorization)$/i;
const MCP_RESERVED_RE = /^(?:accept|authorization|connection|content-length|cookie2?|date|dnt|expect|host|keep-alive|origin|referer|te|trailer|transfer-encoding|upgrade|via|set-cookie|user-agent|x-api-key|api-key|x-auth-token|x-csrf-token|x-xsrf-token|x-http-method-override|x-http-method|x-method-override|__proto__|constructor|prototype)$|^(?:access-control-request-|proxy-|sec-)/i;
const CURL_NOISE_RE = /^(?:host|content-length|connection|keep-alive|transfer-encoding|upgrade|te|trailer|via|expect|date|accept|accept-encoding|accept-language|user-agent|origin|referer|cookie2?|cache-control|pragma|priority|dnt|upgrade-insecure-requests|content-type)$|^(?:sec-|proxy-|access-control-request-)/i;
const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9a-z-]{1,128}$/i;
const HEADER_VALUE_RE = /^[ -~]{0,1024}$/;

const $ = id => document.getElementById(id);

const statusEl = $('status');
const extVersion = $('ext-version');
const providerSelect = $('provider');
const allowCurrentBtn = $('allow-current');
const allowCurrentNote = $('allow-current-note');
const allowBtn = $('allow');
const unpairBtn = $('unpair');
const overviewBox = $('overview-box');
const overviewList = $('overview');
const connDot = $('conn-dot');
const connText = $('conn-text');
const syncNote = $('sync-note');

const masterToggle = $('master-toggle');
const masterLabel = $('master-label');
const tabActiveCount = $('tab-active-count');
const profileDropdown = $('profile-dropdown');
const profileTrigger = $('profile-trigger');
const profileTriggerDot = $('profile-trigger-dot');
const profileTriggerLabel = $('profile-trigger-label');
const profileTriggerMeta = $('profile-trigger-meta');
const profileMenu = $('profile-menu');
const profileSearchWrap = $('profile-search-wrap');
const profileSearchInput = $('profile-search-input');
const profileMenuList = $('profile-menu-list');
const profileMetaBar = $('profile-meta-bar');
const profileMetaDot = $('profile-meta-dot');
const profileMetaText = $('profile-meta-text');
const emptyCard = $('empty-card');
const headersList = $('headers-list');
const addHeaderBtn = $('btn-add-header');
const mcpStrip = $('mcp-strip');
const mcpStripTitle = $('mcp-strip-title');
const mcpTasksBox = $('mcp-tasks-box');
const residualStrip = $('residual-strip');
const residualText = $('residual-text');
const cleanupTabsBtn = $('btn-cleanup-tabs');

const manifestVersion = chrome.runtime?.getManifest?.()?.version;
if (extVersion && manifestVersion) {
  extVersion.textContent = `v${manifestVersion}`;
  extVersion.title = `AAP Stagehand Runtime v${manifestVersion}`;
}

let activeTab = 'headers';
let pairState = null;
let currentProvider = '';
let headerStore = {
  schema: 'aap.header-profiles',
  version: 1,
  masterEnabled: true,
  activeProfileId: null,
  updatedAt: '',
  profiles: [],
};
let activeMcpTasks = [];
let managedTabsStatus = { activeTaskCount: 0, liveTabCount: 0, aapGroupTabCount: 0, residualTabCount: 0 };
let parsedCurlEntries = [];
let saveDebounceTimer = null;
let toastTimer = null;
let dropdownOpen = false;
let dropdownQuery = '';
let dropdownHighlightIdx = -1;

function makeId(prefix) {
  if (typeof crypto?.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function showToast(msg) {
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2200);
}

function validateHeaderName(rawName) {
  const name = String(rawName || '').trim();
  const lower = name.toLowerCase();
  if (!name) return { level: 'empty', lower: '' };
  if (!HEADER_NAME_RE.test(name) || FORBIDDEN_HEADERS.has(lower)) {
    return { level: 'err', lower, text: `禁止修改底层协议头 "${lower || name}"` };
  }
  if (SENSITIVE_HEADER_RE.test(lower) || MCP_RESERVED_RE.test(lower)) {
    return { level: 'warn', lower, text: '敏感/保留头：仅本地普通 Tab 生效，MCP 与导出默认脱敏' };
  }
  return { level: 'ok', lower };
}

function currentProfile() {
  return (headerStore.profiles || []).find(p => p.id === headerStore.activeProfileId) || null;
}

function getEffectiveManualHeaders() {
  const p = currentProfile();
  if (!headerStore.masterEnabled || !p) return [];
  const map = new Map();
  for (const h of p.headers || []) {
    if (h.enabled === false) continue;
    const check = validateHeaderName(h.name);
    if (check.level === 'empty' || check.level === 'err') continue;
    const val = String(h.value ?? '').trim();
    if (!HEADER_VALUE_RE.test(val)) continue;
    map.set(check.lower, { name: h.name.trim(), lower: check.lower, value: val });
  }
  return [...map.values()];
}

function sanitizeStoreForSave() {
  return {
    schema: 'aap.header-profiles',
    version: 1,
    provider: currentProvider || headerStore.provider || '',
    masterEnabled: headerStore.masterEnabled !== false,
    activeProfileId: headerStore.activeProfileId || null,
    profiles: (headerStore.profiles || []).map(p => ({
      id: p.id,
      name: String(p.name || '').trim(),
      headers: (p.headers || [])
        .filter(h => {
          const name = String(h.name || '').trim();
          if (!name) return false;
          const chk = validateHeaderName(name);
          const val = String(h.value ?? '').trim();
          return chk.level !== 'err' && HEADER_VALUE_RE.test(val);
        })
        .map(h => ({
          id: h.id,
          name: String(h.name).trim(),
          value: String(h.value ?? '').trim(),
          enabled: h.enabled !== false,
        })),
    })),
  };
}

async function persistHeadersNow() {
  clearTimeout(saveDebounceTimer);
  const payload = sanitizeStoreForSave();
  try {
    const res = await chrome.runtime.sendMessage({ type: 'headers_save', store: payload });
    if (res?.ok) {
      if (res.provider) currentProvider = res.provider;
      if (Array.isArray(res.activeTasks)) activeMcpTasks = res.activeTasks;
      updateConnectionHeader();
    }
  } catch {
    showToast('本地保存失败，请重试');
  }
}

function schedulePersistHeaders(delayMs = 260) {
  clearTimeout(saveDebounceTimer);
  saveDebounceTimer = setTimeout(() => { void persistHeadersNow(); }, delayMs);
}

function buildExportJson(scope = 'all', redact = true) {
  const activeProf = currentProfile();
  const list = scope === 'single' ? (activeProf ? [activeProf] : []) : (headerStore.profiles || []);
  return {
    schema: 'aap.header-profiles',
    version: 1,
    activeProfile: scope === 'single' ? (list[0]?.name ?? null) : (activeProf?.name ?? null),
    profiles: list.map(prof => ({
      name: prof.name,
      headers: (prof.headers || [])
        .filter(h => String(h.name || '').trim())
        .map(h => {
          const lower = String(h.name).trim().toLowerCase();
          const isSens = SENSITIVE_HEADER_RE.test(lower);
          return {
            name: String(h.name).trim(),
            value: redact && isSens && h.value ? '<REDACTED>' : String(h.value ?? '').trim(),
            enabled: h.enabled !== false,
          };
        }),
    })),
  };
}

function parseImportJson(text) {
  const raw = JSON.parse(text);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('JSON 根节点必须是对象');
  }
  const incoming = [];
  let activeName = null;
  const pushProfile = (name, rawHeaders) => {
    const cleanName = String(name || '').trim().slice(0, 120);
    if (!cleanName) return;
    let items = [];
    if (Array.isArray(rawHeaders)) {
      items = rawHeaders;
    } else if (rawHeaders && typeof rawHeaders === 'object') {
      items = Object.entries(rawHeaders).map(([k, v]) => ({ name: k, value: String(v ?? ''), enabled: true }));
    }
    const headers = [];
    for (const h of items) {
      if (!h || typeof h !== 'object') continue;
      const hName = String(h.name || '').trim();
      const hValue = String(h.value ?? '').trim();
      const chk = validateHeaderName(hName);
      if (chk.level === 'empty' || chk.level === 'err' || !HEADER_VALUE_RE.test(hValue)) continue;
      headers.push({ id: makeId('hdr'), name: hName, value: hValue, enabled: h.enabled !== false });
    }
    incoming.push({ id: makeId('prof'), name: cleanName, headers });
  };

  if (Array.isArray(raw.profiles)) {
    if (typeof raw.activeProfile === 'string' && raw.activeProfile.trim()) activeName = raw.activeProfile.trim();
    for (const p of raw.profiles) {
      if (p && typeof p === 'object') pushProfile(p.name, p.headers);
    }
  } else if (typeof raw.name === 'string' && (Array.isArray(raw.headers) || (raw.headers && typeof raw.headers === 'object'))) {
    activeName = raw.name.trim();
    pushProfile(raw.name, raw.headers);
  } else {
    const dict = raw.lanePresets && typeof raw.lanePresets === 'object' ? raw.lanePresets : raw;
    for (const [k, v] of Object.entries(dict)) {
      if (v && typeof v === 'object' && v.headers) pushProfile(k, v.headers);
    }
  }
  if (!incoming.length) throw new Error('未找到有效的 Header Profile 配置');
  return { profiles: incoming, activeName };
}

function parseCurlHeaders(text) {
  const normalized = String(text || '')
    .replace(/\\\r?\n/g, ' ')
    .replace(/\^\r?\n/g, ' ')
    .replace(/\^"/g, '"');
  const map = new Map();
  const re = /(?:^|[\s;|&])(?:-H|--header)(?:=|\s+)(?:\$'((?:\\.|[^'\\])*)'|'([^']*)'|"((?:\\.|[^"\\])*)"|([^\s'"]+))/g;
  let m;
  while ((m = re.exec(normalized)) !== null) {
    let raw = '';
    if (m[1] !== undefined) raw = m[1].replace(/\\(['"\\nrt])/g, (_, c) => (c === 'n' ? '\n' : c === 'r' ? '\r' : c === 't' ? '\t' : c));
    else if (m[2] !== undefined) raw = m[2];
    else if (m[3] !== undefined) raw = m[3].replace(/\\(["\\$`])/g, '$1');
    else if (m[4] !== undefined) raw = m[4];
    const colon = raw.indexOf(':');
    if (colon <= 0) continue;
    const name = raw.slice(0, colon).trim();
    const value = raw.slice(colon + 1).trim();
    const chk = validateHeaderName(name);
    if (chk.level === 'empty' || !HEADER_VALUE_RE.test(value)) continue;
    const forbidden = chk.level === 'err';
    const isNoise = forbidden || CURL_NOISE_RE.test(chk.lower);
    map.set(chk.lower, {
      name,
      lower: chk.lower,
      value,
      forbidden,
      isNoise,
      checked: !forbidden && !isNoise,
    });
  }
  return [...map.values()];
}

function uniqueProfileName(base) {
  const existing = new Set((headerStore.profiles || []).map(p => p.name.toLowerCase()));
  if (!existing.has(base.toLowerCase())) return base;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base}-${i}`;
    if (!existing.has(candidate.toLowerCase())) return candidate;
  }
  return `${base}-${Date.now().toString(36).slice(-4)}`;
}

function candidateLabel(item) {
  const display = item.displayName || item.profile || item.name;
  return display === item.name ? display : `${display}（${item.name}）`;
}

function updateConnectionHeader() {
  const overview = Array.isArray(pairState?.overview) ? pairState.overview : [];
  const current = overview.find(item => item.current);
  if (pairState?.canUnpair && current) {
    currentProvider = current.name;
    connDot.className = 'dot online';
    connText.textContent = `已连接 · ${current.displayName || current.name}`;
    syncNote.textContent = `当前 Chrome Profile（${current.name}）独立落盘于 stagehand-native-${current.name}.headers.json。`;
  } else if (pairState?.canApprove || pairState?.canApproveCurrent) {
    connDot.className = 'dot offline';
    connText.textContent = '未配对 · 点击前往授权（手动注头可用）';
    syncNote.textContent = '未配对时 Header 规则暂存于本浏览器 Profile 本地，配对后自动同步给 MCP。';
  } else {
    connDot.className = 'dot offline';
    connText.textContent = pairState?.message ? '本机未连接 · 本地离线模式' : '正在连接本机 AAP…';
  }
}

function renderTabs() {
  closeProfileDropdown();
  for (const btn of document.querySelectorAll('.tab-btn')) {
    const isAct = btn.dataset.tab === activeTab;
    btn.classList.toggle('active', isAct);
    btn.setAttribute('aria-selected', isAct ? 'true' : 'false');
  }
  $('tab-headers').classList.toggle('hidden', activeTab !== 'headers');
  $('tab-pair').classList.toggle('hidden', activeTab !== 'pair');
}

function closeProfileDropdown({ restoreFocus = false } = {}) {
  if (!dropdownOpen) return;
  dropdownOpen = false;
  dropdownQuery = '';
  dropdownHighlightIdx = -1;
  if (profileSearchInput) profileSearchInput.value = '';
  profileDropdown?.classList.remove('open');
  profileMenu?.classList.add('hidden');
  profileTrigger?.setAttribute('aria-expanded', 'false');
  if (restoreFocus) profileTrigger?.focus();
}

function selectProfileId(nextId) {
  closeProfileDropdown();
  closeRename();
  const normalized = nextId || null;
  if ((headerStore.activeProfileId || null) === normalized) return;
  headerStore.activeProfileId = normalized;
  renderHeadersView();
  void persistHeadersNow();
  const p = currentProfile();
  showToast(p ? `已激活「${p.name}」` : '已切换到空配置（不影响 MCP）');
}

function renderProfileDropdownMenu() {
  if (!profileMenuList) return;
  const p = currentProfile();
  const allProfiles = headerStore.profiles || [];
  const showSearch = allProfiles.length >= 6;
  profileSearchWrap?.classList.toggle('hidden', !showSearch);

  const q = dropdownQuery.trim().toLowerCase();
  const filtered = q
    ? allProfiles.filter(item => String(item.name || '').toLowerCase().includes(q))
    : allProfiles;

  profileMenuList.innerHTML = '';
  const items = [];

  if (!q || '空配置'.includes(q) || 'empty'.includes(q)) {
    items.push({ kind: 'empty', id: '' });
  }
  if (items.length > 0 && filtered.length > 0) {
    items.push({ kind: 'divider' });
  }
  for (const prof of filtered) {
    items.push({ kind: 'profile', id: prof.id, prof });
  }

  const selectable = items.filter(x => x.kind !== 'divider');
  if (selectable.length === 0) {
    const emptyNote = document.createElement('div');
    emptyNote.className = 'dd-empty-note';
    emptyNote.textContent = '没有匹配的 Header Profile';
    profileMenuList.appendChild(emptyNote);
    return;
  }

  let optIndex = 0;
  for (const entry of items) {
    if (entry.kind === 'divider') {
      const div = document.createElement('div');
      div.className = 'dd-divider';
      profileMenuList.appendChild(div);
      continue;
    }
    const thisIdx = optIndex++;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'dd-option';
    btn.setAttribute('role', 'option');
    btn.dataset.optIndex = String(thisIdx);

    const isSelected = entry.kind === 'empty' ? !p : p?.id === entry.id;
    btn.setAttribute('aria-selected', isSelected ? 'true' : 'false');
    if (isSelected) btn.classList.add('selected');
    if (thisIdx === dropdownHighlightIdx) btn.classList.add('highlighted');

    const dot = document.createElement('span');
    dot.className = 'dd-dot';
    const main = document.createElement('div');
    main.className = 'dd-option-main';
    const title = document.createElement('span');
    title.className = 'dd-option-title';
    const right = document.createElement('div');
    right.className = 'dd-option-right';

    if (entry.kind === 'empty') {
      dot.classList.add('empty');
      title.textContent = '空配置';
      const sub = document.createElement('span');
      sub.className = 'dd-option-sub';
      sub.textContent = '不注入手动 Header（不影响 MCP）';
      main.append(title, sub);
    } else {
      const prof = entry.prof;
      const total = (prof.headers || []).length;
      const onCount = (prof.headers || []).filter(h => h.enabled !== false && String(h.name || '').trim()).length;
      if (isSelected) {
        dot.classList.add(headerStore.masterEnabled === false ? 'paused' : (onCount > 0 ? 'on' : 'idle'));
      } else {
        dot.classList.add(onCount > 0 ? 'idle' : 'empty');
      }
      title.textContent = prof.name;
      title.title = prof.name;
      main.append(title);

      const pill = document.createElement('span');
      pill.className = 'dd-count-pill';
      if (isSelected && headerStore.masterEnabled === false) pill.classList.add('paused');
      else if (isSelected && onCount > 0) pill.classList.add('on');
      pill.textContent = `${onCount}/${total}`;
      right.append(pill);
    }

    const chk = document.createElement('span');
    chk.className = 'dd-check';
    if (isSelected) {
      chk.innerHTML = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" aria-hidden="true"><path d="M3.5 8.2L6.6 11.3L12.7 4.8" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    }
    right.append(chk);

    btn.append(dot, main, right);
    btn.addEventListener('mouseenter', () => {
      dropdownHighlightIdx = thisIdx;
      for (const el of profileMenuList.querySelectorAll('.dd-option')) {
        el.classList.toggle('highlighted', Number(el.dataset.optIndex) === thisIdx);
      }
    });
    btn.addEventListener('click', e => {
      e.stopPropagation();
      selectProfileId(entry.id || null);
    });
    profileMenuList.appendChild(btn);
  }
}

function openProfileDropdown() {
  if (dropdownOpen) return;
  dropdownOpen = true;
  dropdownQuery = '';
  const all = headerStore.profiles || [];
  const p = currentProfile();
  dropdownHighlightIdx = p ? (all.findIndex(item => item.id === p.id) + 1) : 0;
  profileDropdown?.classList.add('open');
  profileMenu?.classList.remove('hidden');
  profileTrigger?.setAttribute('aria-expanded', 'true');
  renderProfileDropdownMenu();
  if (all.length >= 6 && profileSearchInput) {
    profileSearchInput.value = '';
    profileSearchInput.focus();
  }
}

function renderHeadersView() {
  const p = currentProfile();
  const effective = getEffectiveManualHeaders();

  masterToggle.checked = headerStore.masterEnabled !== false;
  masterLabel.textContent = masterToggle.checked ? '注入开启' : '已暂停';
  masterLabel.classList.toggle('on', masterToggle.checked);
  tabActiveCount.textContent = String(effective.length);

  if (p) {
    const total = (p.headers || []).length;
    const onCount = (p.headers || []).filter(h => h.enabled !== false && String(h.name || '').trim()).length;
    profileTriggerDot.className = 'dd-dot ' + (headerStore.masterEnabled === false ? 'paused' : (onCount > 0 ? 'on' : 'idle'));
    profileTriggerLabel.textContent = p.name;
    profileTriggerLabel.title = p.name;
    profileTriggerLabel.classList.remove('is-empty');
    profileTriggerMeta.textContent = `${onCount}/${total}`;
    profileTriggerMeta.className = 'dd-count-pill'
      + (headerStore.masterEnabled === false ? ' paused' : (onCount > 0 ? ' on' : ''));
  } else {
    profileTriggerDot.className = 'dd-dot empty';
    profileTriggerLabel.textContent = '空配置（不注入手动 Header）';
    profileTriggerLabel.title = '空配置（不注入手动 Header）';
    profileTriggerLabel.classList.add('is-empty');
    profileTriggerMeta.className = 'dd-count-pill hidden';
  }
  if (dropdownOpen) renderProfileDropdownMenu();

  $('btn-dup-profile').disabled = !p;
  $('btn-del-profile').disabled = !p;

  emptyCard.classList.toggle('hidden', Boolean(p));
  profileMetaBar.classList.toggle('hidden', !p);
  headersList.classList.toggle('hidden', !p);
  addHeaderBtn.classList.toggle('hidden', !p);

  if (p) {
    const enabledCount = (p.headers || []).filter(h => h.enabled !== false && String(h.name || '').trim()).length;
    const isInjecting = headerStore.masterEnabled !== false && enabledCount > 0;
    if (profileMetaDot) profileMetaDot.className = 'dot' + (isInjecting ? ' online' : '');
    profileMetaText.textContent = !headerStore.masterEnabled
      ? '总开关已暂停（切换或配置已保留）'
      : `当前已激活 · ${enabledCount}/${(p.headers || []).length} 条生效`;

    headersList.innerHTML = '';
    (p.headers || []).forEach((h, idx) => {
      const chk = validateHeaderName(h.name);
      const row = document.createElement('div');
      row.className = 'header-row'
        + (h.enabled === false || !headerStore.masterEnabled ? ' disabled' : '')
        + (chk.level === 'err' ? ' invalid' : chk.level === 'warn' ? ' sensitive' : '');

      const sw = document.createElement('label');
      sw.className = 'switch sm';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = h.enabled !== false;
      cb.addEventListener('change', () => {
        h.enabled = cb.checked;
        renderHeadersView();
        void persistHeadersNow();
      });
      const sl = document.createElement('span');
      sl.className = 'slider';
      sw.append(cb, sl);

      const kIn = document.createElement('input');
      kIn.className = 'h-input';
      kIn.placeholder = 'Header 名称';
      kIn.maxLength = 128;
      kIn.value = h.name || '';
      kIn.addEventListener('input', () => {
        h.name = kIn.value;
        schedulePersistHeaders();
      });
      kIn.addEventListener('blur', () => {
        renderHeadersView();
        void persistHeadersNow();
      });

      const vIn = document.createElement('input');
      vIn.className = 'h-input';
      vIn.placeholder = 'Header 值';
      vIn.maxLength = 1024;
      vIn.value = h.value || '';
      vIn.addEventListener('input', () => {
        h.value = vIn.value;
        schedulePersistHeaders();
      });
      vIn.addEventListener('blur', () => {
        void persistHeadersNow();
      });

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'del-btn';
      del.textContent = '✕';
      del.title = '删除该条 Header';
      del.addEventListener('click', () => {
        p.headers.splice(idx, 1);
        renderHeadersView();
        void persistHeadersNow();
      });

      row.append(sw, kIn, vIn, del);
      if (chk.level === 'err' || chk.level === 'warn') {
        const hint = document.createElement('div');
        hint.className = `row-hint ${chk.level}`;
        hint.textContent = chk.text;
        row.appendChild(hint);
      }
      headersList.appendChild(row);
    });
  }
}

function renderMcpActiveStrip() {
  if (!Array.isArray(activeMcpTasks) || activeMcpTasks.length === 0) {
    mcpStrip.classList.add('hidden');
    return;
  }
  mcpStrip.classList.remove('hidden');
  mcpStripTitle.textContent = `⚡ MCP 运行中（${activeMcpTasks.length} 个任务）`;
  mcpTasksBox.innerHTML = '';
  for (const task of activeMcpTasks.slice(0, 3)) {
    const card = document.createElement('div');
    card.className = 'mcp-task-card';
    const info = document.createElement('div');
    info.className = 'mcp-task-info';
    const title = document.createElement('div');
    title.className = 'mcp-task-title';
    title.textContent = task.lanePreset
      ? `MCP 任务 · lanePreset="${task.lanePreset}"`
      : task.headers?.length
        ? 'MCP 任务 · 临时 laneHeaders'
        : 'MCP 任务 · 无额外 Header';
    const kv = document.createElement('div');
    kv.className = 'mcp-task-kv';
    kv.textContent = task.headers?.length
      ? task.headers.map(h => `${h.name}: ${h.value}`).join(' · ')
      : '干净请求（不受上方手动配置影响）';
    info.append(title, kv);
    card.appendChild(info);

    if (task.headers?.length && !task.lanePreset) {
      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'chip-btn';
      saveBtn.style.flexShrink = '0';
      saveBtn.textContent = '存为 Profile';
      saveBtn.addEventListener('click', () => {
        const name = uniqueProfileName(`mcp-${task.taskId || 'lane'}`);
        const prof = {
          id: makeId('prof'),
          name,
          headers: task.headers
            .filter(h => h.value !== '<REDACTED>')
            .map(h => ({ id: makeId('hdr'), name: h.name, value: h.value, enabled: true })),
        };
        headerStore.profiles.push(prof);
        headerStore.activeProfileId = prof.id;
        renderHeadersView();
        void persistHeadersNow();
        showToast(`已存为 Profile「${name}」`);
      });
      card.appendChild(saveBtn);
    }
    mcpTasksBox.appendChild(card);
  }
}

function renderCandidates(candidates) {
  const list = Array.isArray(candidates) ? candidates : [];
  if (list.length <= 1) {
    providerSelect.classList.add('hidden');
    providerSelect.innerHTML = '';
    if (list.length === 1) {
      const opt = document.createElement('option');
      opt.value = list[0].name;
      opt.textContent = candidateLabel(list[0]);
      providerSelect.appendChild(opt);
    }
    return;
  }
  const previous = providerSelect.value;
  providerSelect.innerHTML = '';
  for (const item of list) {
    const opt = document.createElement('option');
    opt.value = item.name;
    opt.textContent = candidateLabel(item);
    providerSelect.appendChild(opt);
  }
  if (list.some(item => item.name === previous)) providerSelect.value = previous;
  providerSelect.classList.remove('hidden');
}

function renderOverview(overview, discoveredProfiles) {
  const list = Array.isArray(overview) ? overview : [];
  const discovered = Array.isArray(discoveredProfiles) ? discoveredProfiles : [];
  overviewList.innerHTML = '';
  if (list.length === 0 && discovered.length === 0) {
    overviewBox.classList.add('hidden');
    return;
  }
  for (const item of list) {
    const li = document.createElement('li');
    li.className = 'pair-item';
    const name = document.createElement('span');
    name.textContent = candidateLabel(item);
    const right = document.createElement('span');
    right.className = 'pair-right';
    const tag = document.createElement('span');
    tag.className = 'tag-pill' + (item.current ? ' current' : item.paired ? ' paired' : '');
    tag.textContent = item.current ? '当前窗口已配对' : item.paired ? '已配对' : '未配对';
    right.appendChild(tag);
    if (!item.current && !item.instanceBound) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chip-btn';
      btn.textContent = item.paired ? '强制切换' : '配对到此';
      btn.addEventListener('click', () => void sendPairAction('switch', item.name));
      right.appendChild(btn);
    }
    li.append(name, right);
    overviewList.appendChild(li);
  }
  for (const { profileDirectoryName, displayName, pairingSupported } of discovered) {
    const li = document.createElement('li');
    li.className = 'pair-item';
    const name = document.createElement('span');
    name.textContent = candidateLabel({ name: profileDirectoryName, displayName });
    const tag = document.createElement('span');
    tag.className = 'tag-pill';
    tag.textContent = pairingSupported === false ? '仅发现' : '等待扩展连接';
    li.append(name, tag);
    overviewList.appendChild(li);
  }
  overviewBox.classList.remove('hidden');
}

function setPairBusy(busy) {
  allowCurrentBtn.disabled = busy;
  allowBtn.disabled = busy;
  unpairBtn.disabled = busy;
  providerSelect.disabled = busy;
  for (const btn of overviewList.querySelectorAll('button')) btn.disabled = busy;
}

async function sendPairAction(type, explicitProvider) {
  setPairBusy(true);
  try {
    const selected = explicitProvider || providerSelect.value || undefined;
    const state = await chrome.runtime.sendMessage({
      type,
      ...((type === 'approve' || type === 'switch') && selected ? { provider: selected } : {}),
    });
    if (!state) throw new Error('无法读取配对状态');
    pairState = state;
    statusEl.textContent = state.message;
    renderCandidates(state.canApprove ? state.candidates : []);
    renderOverview(state.overview, state.discoveredProfiles);
    allowCurrentBtn.classList.toggle('hidden', !state.canApproveCurrent);
    allowCurrentNote.classList.toggle('hidden', !state.canApproveCurrent);
    allowBtn.classList.toggle('hidden', !state.canApprove);
    allowBtn.classList.toggle('primary', !state.canApproveCurrent);
    unpairBtn.classList.toggle('hidden', !state.canUnpair);
    updateConnectionHeader();
    if (type === 'approve' || type === 'switch' || type === 'unpair' || (type === 'approve_current' && state.canUnpair)) {
      await loadHeadersState();
    }
  } catch {
    pairState = { message: '本机 AAP 连接不可用。' };
    statusEl.textContent = '本机 AAP 连接不可用。';
    providerSelect.classList.add('hidden');
    allowCurrentBtn.classList.add('hidden');
    allowCurrentNote.classList.add('hidden');
    allowBtn.classList.add('hidden');
    unpairBtn.classList.add('hidden');
    updateConnectionHeader();
  } finally {
    setPairBusy(false);
  }
}

function renderResidualStrip() {
  if (!residualStrip || !residualText) return;
  const count = Number(managedTabsStatus?.residualTabCount) || 0;
  const protectedCount = Number(managedTabsStatus?.protectedTabCount) || 0;
  if (count <= 0) {
    residualStrip.classList.add('hidden');
    return;
  }
  residualText.textContent = protectedCount > 0
    ? `检测到 ${count} 个闲置 AAP 标签（${protectedCount} 个 5 分钟保护中）`
    : `检测到 ${count} 个闲置 AAP 标签`;
  residualStrip.classList.remove('hidden');
}

async function loadManagedTabsStatus() {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'tabs_status' });
    if (res?.ok && res.status) {
      managedTabsStatus = res.status;
      renderResidualStrip();
    }
  } catch {}
}

async function cleanupIdleAapTabs() {
  if (!cleanupTabsBtn) return;
  cleanupTabsBtn.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage({ type: 'cleanup_idle_tabs' });
    if (res?.ok) {
      if (res.status) managedTabsStatus = res.status;
      renderResidualStrip();
      const closed = Number(res.closedCount) || 0;
      const detached = Number(res.detachedCount) || 0;
      showToast(closed > 0
        ? `已清理 ${closed} 个闲置 AAP 标签`
        : detached > 0
          ? `已释放 ${detached} 个残留调试连接`
          : '当前无残留 AAP 标签');
    }
  } catch {
    showToast('清理失败，请重试');
  } finally {
    cleanupTabsBtn.disabled = false;
  }
}

async function loadHeadersState() {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'headers_get' });
    if (res?.ok && res.store) {
      currentProvider = res.provider || currentProvider;
      headerStore = res.store;
      activeMcpTasks = Array.isArray(res.activeTasks) ? res.activeTasks : [];
    }
  } catch {}
  renderHeadersView();
  renderMcpActiveStrip();
  updateConnectionHeader();
}

function closeRename() {
  $('rename-edit').classList.add('hidden');
  $('rename-view').classList.remove('hidden');
}

function createNewProfile() {
  const name = uniqueProfileName(`lane-${(headerStore.profiles || []).length + 1}`);
  const prof = {
    id: makeId('prof'),
    name,
    headers: [{ id: makeId('hdr'), name: 'x-lane', value: '', enabled: true }],
  };
  headerStore.profiles.push(prof);
  headerStore.activeProfileId = prof.id;
  renderHeadersView();
  void persistHeadersNow();
  showToast(`已新建 Profile「${name}」`);
}

function refreshExportJson() {
  const scope = document.querySelector('input[name="exp-scope"]:checked')?.value || 'all';
  const redact = $('exp-redact').checked;
  $('json-export-text').value = JSON.stringify(buildExportJson(scope, redact), null, 2);
}

function openJsonModal(mode = 'export') {
  $('modal-json').classList.remove('hidden');
  for (const btn of document.querySelectorAll('[data-json-mode]')) {
    btn.classList.toggle('active', btn.dataset.jsonMode === mode);
  }
  $('json-export-pane').classList.toggle('hidden', mode !== 'export');
  $('json-import-pane').classList.toggle('hidden', mode !== 'import');
  if (mode === 'export') refreshExportJson();
  else {
    $('json-import-feedback').className = 'sub-note';
    $('json-import-feedback').textContent = '支持单套/整组 JSON 及 local.json lanePresets 兼容格式。';
  }
}

function renderCurlPreview() {
  parsedCurlEntries = parseCurlHeaders($('curl-input').value);
  const box = $('curl-preview-list');
  box.innerHTML = '';
  if (!parsedCurlEntries.length) {
    const empty = document.createElement('div');
    empty.className = 'sub-note';
    empty.textContent = '粘贴包含 -H / --header 的 cURL 命令后将在此预览。';
    box.appendChild(empty);
    return;
  }
  for (const item of parsedCurlEntries) {
    const lbl = document.createElement('label');
    lbl.className = 'curl-item';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = item.checked;
    cb.disabled = item.forbidden;
    cb.addEventListener('change', () => { item.checked = cb.checked; });
    const txt = document.createElement('span');
    txt.className = 'curl-item-text';
    txt.textContent = `${item.name}: ${item.value}`;
    lbl.append(cb, txt);
    if (item.forbidden) {
      const tag = document.createElement('span');
      tag.className = 'curl-forbidden';
      tag.textContent = '禁止';
      lbl.appendChild(tag);
    } else if (item.isNoise) {
      const tag = document.createElement('span');
      tag.className = 'curl-noise';
      tag.textContent = '浏览器托管';
      lbl.appendChild(tag);
    }
    box.appendChild(lbl);
  }
}

function applyCurlImport(asNew) {
  const selected = parsedCurlEntries.filter(e => e.checked && !e.forbidden);
  if (!selected.length) {
    showToast('请至少勾选 1 条有效 Header');
    return;
  }
  let target = asNew ? null : currentProfile();
  if (!target) {
    target = {
      id: makeId('prof'),
      name: uniqueProfileName('curl-import'),
      headers: [],
    };
    headerStore.profiles.push(target);
    headerStore.activeProfileId = target.id;
  }
  for (const item of selected) {
    const exist = target.headers.find(h => String(h.name || '').trim().toLowerCase() === item.lower);
    if (exist) {
      exist.value = item.value;
      exist.enabled = true;
    } else {
      target.headers.push({ id: makeId('hdr'), name: item.name, value: item.value, enabled: true });
    }
  }
  $('modal-curl').classList.add('hidden');
  renderHeadersView();
  void persistHeadersNow();
  showToast(`已导入 ${selected.length} 条 Header 到「${target.name}」`);
}

// 事件绑定
for (const btn of document.querySelectorAll('.tab-btn')) {
  btn.addEventListener('click', () => {
    activeTab = btn.dataset.tab;
    renderTabs();
  });
}
$('conn-jump').addEventListener('click', () => {
  activeTab = 'pair';
  renderTabs();
});

masterToggle.addEventListener('change', () => {
  headerStore.masterEnabled = masterToggle.checked;
  renderHeadersView();
  void persistHeadersNow();
});

profileTrigger.addEventListener('click', e => {
  e.stopPropagation();
  if (dropdownOpen) closeProfileDropdown();
  else openProfileDropdown();
});

profileTrigger.addEventListener('keydown', e => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
    if (!dropdownOpen) {
      e.preventDefault();
      openProfileDropdown();
    }
  }
});

profileSearchInput?.addEventListener('input', () => {
  dropdownQuery = profileSearchInput.value;
  dropdownHighlightIdx = 0;
  renderProfileDropdownMenu();
});

document.addEventListener('click', e => {
  if (dropdownOpen && !profileDropdown?.contains(e.target)) {
    closeProfileDropdown();
  }
});

document.addEventListener('keydown', e => {
  if (!dropdownOpen) return;
  const opts = [...(profileMenuList?.querySelectorAll('.dd-option') || [])];
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    closeProfileDropdown({ restoreFocus: true });
    return;
  }
  if (e.key === 'ArrowDown' && opts.length > 0) {
    e.preventDefault();
    dropdownHighlightIdx = (dropdownHighlightIdx + 1) % opts.length;
    opts.forEach((el, i) => el.classList.toggle('highlighted', i === dropdownHighlightIdx));
    opts[dropdownHighlightIdx]?.scrollIntoView({ block: 'nearest' });
    return;
  }
  if (e.key === 'ArrowUp' && opts.length > 0) {
    e.preventDefault();
    dropdownHighlightIdx = dropdownHighlightIdx <= 0 ? opts.length - 1 : dropdownHighlightIdx - 1;
    opts.forEach((el, i) => el.classList.toggle('highlighted', i === dropdownHighlightIdx));
    opts[dropdownHighlightIdx]?.scrollIntoView({ block: 'nearest' });
    return;
  }
  if (e.key === 'Enter' && opts.length > 0 && dropdownHighlightIdx >= 0 && opts[dropdownHighlightIdx]) {
    e.preventDefault();
    opts[dropdownHighlightIdx].click();
  }
});

$('btn-new-profile').addEventListener('click', createNewProfile);
$('btn-empty-new').addEventListener('click', createNewProfile);

$('btn-dup-profile').addEventListener('click', () => {
  const p = currentProfile();
  if (!p) return;
  const count = (p.headers || []).length;
  $('dup-desc').textContent = `将复制「${p.name}」（共 ${count} 条 Header），请填写复制后的 Profile 名称：`;
  const input = $('dup-name-input');
  input.value = uniqueProfileName(`${p.name}-copy`);
  $('dup-feedback').classList.add('hidden');
  $('dup-feedback').textContent = '';
  $('modal-dup').classList.remove('hidden');
  input.focus();
  input.select();
});

$('btn-confirm-dup').addEventListener('click', () => {
  const p = currentProfile();
  if (!p) {
    $('modal-dup').classList.add('hidden');
    return;
  }
  const targetName = $('dup-name-input').value.trim();
  const fb = $('dup-feedback');
  if (!targetName) {
    fb.textContent = 'Profile 名称不能为空';
    fb.classList.remove('hidden');
    $('dup-name-input').focus();
    return;
  }
  const dup = headerStore.profiles.some(item => item.name.toLowerCase() === targetName.toLowerCase());
  if (dup) {
    fb.textContent = `Profile「${targetName}」已存在，请换一个名称`;
    fb.classList.remove('hidden');
    $('dup-name-input').focus();
    return;
  }
  const copy = {
    id: makeId('prof'),
    name: targetName,
    headers: (p.headers || []).map(h => ({ ...h, id: makeId('hdr') })),
  };
  headerStore.profiles.push(copy);
  headerStore.activeProfileId = copy.id;
  $('modal-dup').classList.add('hidden');
  renderHeadersView();
  void persistHeadersNow();
  showToast(`已复制为「${copy.name}」`);
});

$('dup-name-input').addEventListener('keydown', e => {
  if (e.key === 'Enter') $('btn-confirm-dup').click();
  if (e.key === 'Escape') $('modal-dup').classList.add('hidden');
});
$('dup-name-input').addEventListener('input', () => {
  $('dup-feedback').classList.add('hidden');
});

$('btn-del-profile').addEventListener('click', () => {
  const p = currentProfile();
  if (!p) return;
  const idx = headerStore.profiles.findIndex(item => item.id === p.id);
  const prev = idx > 0 ? headerStore.profiles[idx - 1] : null;
  const count = (p.headers || []).length;
  const fallbackText = prev ? `上一个 Profile「${prev.name}」` : '「空配置」';
  $('del-desc').textContent = `确定要删除 Profile「${p.name}」（含 ${count} 条 Header）吗？删除后将自动切回${fallbackText}，此操作不可撤销。`;
  $('modal-del').classList.remove('hidden');
});

$('btn-confirm-del').addEventListener('click', () => {
  const p = currentProfile();
  $('modal-del').classList.add('hidden');
  if (!p) return;
  const idx = headerStore.profiles.findIndex(item => item.id === p.id);
  headerStore.profiles = headerStore.profiles.filter(item => item.id !== p.id);
  const nextProf = idx > 0 ? (headerStore.profiles[idx - 1] ?? null) : null;
  headerStore.activeProfileId = nextProf ? nextProf.id : null;
  closeRename();
  renderHeadersView();
  void persistHeadersNow();
  showToast(nextProf ? `已删除「${p.name}」，已切回「${nextProf.name}」` : `已删除「${p.name}」，已切回空配置`);
});

$('btn-rename-profile').addEventListener('click', () => {
  const p = currentProfile();
  if (!p) return;
  $('rename-input').value = p.name;
  $('rename-view').classList.add('hidden');
  $('rename-edit').classList.remove('hidden');
  $('rename-input').focus();
  $('rename-input').select();
});
$('btn-rename-cancel').addEventListener('click', closeRename);
$('btn-rename-save').addEventListener('click', () => {
  const p = currentProfile();
  const next = $('rename-input').value.trim();
  if (!p || !next) return;
  const dup = headerStore.profiles.some(item => item.id !== p.id && item.name.toLowerCase() === next.toLowerCase());
  if (dup) {
    showToast(`Profile「${next}」已存在`);
    return;
  }
  p.name = next;
  closeRename();
  renderHeadersView();
  void persistHeadersNow();
  showToast(`已重命名为「${next}」`);
});
$('rename-input').addEventListener('keydown', e => {
  if (e.key === 'Enter') $('btn-rename-save').click();
  if (e.key === 'Escape') closeRename();
});

addHeaderBtn.addEventListener('click', () => {
  const p = currentProfile();
  if (!p) return;
  p.headers.push({ id: makeId('hdr'), name: '', value: '', enabled: true });
  renderHeadersView();
  const inputs = headersList.querySelectorAll('.header-row:last-child .h-input');
  if (inputs[0]) inputs[0].focus();
});

$('btn-json-io').addEventListener('click', () => openJsonModal('export'));
$('btn-empty-json').addEventListener('click', () => openJsonModal('import'));
for (const btn of document.querySelectorAll('[data-json-mode]')) {
  btn.addEventListener('click', () => openJsonModal(btn.dataset.jsonMode));
}
for (const r of document.querySelectorAll('input[name="exp-scope"]')) {
  r.addEventListener('change', refreshExportJson);
}
$('exp-redact').addEventListener('change', refreshExportJson);

$('btn-copy-json').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('json-export-text').value);
    showToast('已复制 JSON 配置');
  } catch {
    showToast('复制失败');
  }
});

$('btn-download-json').addEventListener('click', () => {
  const content = $('json-export-text').value;
  const scope = document.querySelector('input[name="exp-scope"]:checked')?.value || 'all';
  const profSlug = scope === 'single' && currentProfile() ? currentProfile().name.replace(/[^A-Za-z0-9_-]+/g, '-') : (currentProvider || 'aap');
  const blob = new Blob([content + '\n'], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${profSlug}-headers.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast(`已下载 ${a.download}`);
});

$('json-file-input').addEventListener('change', e => {
  const file = e.target.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    $('json-import-text').value = String(reader.result || '');
    $('json-import-feedback').className = 'sub-note';
    $('json-import-feedback').textContent = `已读取 ${file.name}，点击「确认导入」生效。`;
  };
  reader.readAsText(file);
  e.target.value = '';
});

$('btn-apply-json').addEventListener('click', () => {
  try {
    const parsed = parseImportJson($('json-import-text').value);
    const strategy = document.querySelector('input[name="imp-strategy"]:checked')?.value || 'merge';
    if (strategy === 'replace') {
      headerStore.profiles = parsed.profiles;
      const matched = parsed.activeName
        ? headerStore.profiles.find(p => p.name.toLowerCase() === parsed.activeName.toLowerCase())
        : null;
      headerStore.activeProfileId = matched ? matched.id : null;
    } else {
      for (const item of parsed.profiles) {
        const idx = headerStore.profiles.findIndex(p => p.name.toLowerCase() === item.name.toLowerCase());
        if (idx >= 0) headerStore.profiles[idx] = { ...item, id: headerStore.profiles[idx].id };
        else headerStore.profiles.push(item);
      }
      if (!headerStore.activeProfileId && parsed.activeName) {
        const matched = headerStore.profiles.find(p => p.name.toLowerCase() === parsed.activeName.toLowerCase());
        if (matched) headerStore.activeProfileId = matched.id;
      }
    }
    $('modal-json').classList.add('hidden');
    renderHeadersView();
    void persistHeadersNow();
    showToast(`已导入 ${parsed.profiles.length} 套 Profile（${strategy === 'replace' ? '覆盖' : '合并'}）`);
  } catch (err) {
    $('json-import-feedback').className = 'feedback-err';
    $('json-import-feedback').textContent = `导入失败：${err.message || err}`;
  }
});

$('btn-import-curl').addEventListener('click', () => {
  $('modal-curl').classList.remove('hidden');
  renderCurlPreview();
  $('curl-input').focus();
});
$('curl-input').addEventListener('input', renderCurlPreview);
$('btn-curl-to-current').addEventListener('click', () => applyCurlImport(false));
$('btn-curl-to-new').addEventListener('click', () => applyCurlImport(true));

for (const btn of document.querySelectorAll('[data-close]')) {
  btn.addEventListener('click', () => $(btn.dataset.close).classList.add('hidden'));
}
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  for (const id of ['modal-dup', 'modal-del', 'modal-json', 'modal-curl']) {
    const el = $(id);
    if (el && !el.classList.contains('hidden')) el.classList.add('hidden');
  }
});

allowCurrentBtn.addEventListener('click', () => void sendPairAction('approve_current'));
allowBtn.addEventListener('click', () => void sendPairAction('approve'));
unpairBtn.addEventListener('click', () => void sendPairAction('unpair'));
cleanupTabsBtn?.addEventListener('click', () => void cleanupIdleAapTabs());

// 监听 worker.js 推送的实时同步消息（MCP 修改或任务启停）
if (chrome.runtime?.onMessage?.addListener) {
  chrome.runtime.onMessage.addListener(msg => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'headers_state_push' && msg.store) {
      if (msg.provider !== undefined) currentProvider = msg.provider;
      headerStore = msg.store;
      if (Array.isArray(msg.activeTasks)) activeMcpTasks = msg.activeTasks;
      renderHeadersView();
      renderMcpActiveStrip();
      updateConnectionHeader();
    } else if (msg.type === 'mcp_active_push') {
      activeMcpTasks = Array.isArray(msg.activeTasks) ? msg.activeTasks : [];
      renderMcpActiveStrip();
    } else if (msg.type === 'tabs_status_push' && msg.status) {
      managedTabsStatus = msg.status;
      renderResidualStrip();
    }
  });
}

renderTabs();
void Promise.all([
  sendPairAction('status').then(() => {
    if (pairState?.canApproveCurrent && activeTab !== 'pair') {
      activeTab = 'pair';
      renderTabs();
    }
  }),
  loadHeadersState(),
  loadManagedTabsStatus(),
]);
