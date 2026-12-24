import { HEADER_VALUE_RE, SENSITIVE_HEADER_RE, formatHeaderExport, isMaskedHeader, parseHeaderInput, shouldActivateNewProfile, validateHeaderName } from './header-io.mjs';
import { createIconElement } from './icons.mjs';

// Chrome 按内容决定工具栏弹窗尺寸，初始视口不足以推导面板的宽高。
if (chrome.extension?.getViews({ type: 'popup' }).includes(window)) {
  document.documentElement.classList.add('is-popup');
}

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
const mcpStripTitleText = $('mcp-strip-title-text');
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
let pendingImport = null;
let importSaving = false;
let saveDebounceTimer = null;
let toastTimer = null;
let dropdownOpen = false;
let dropdownQuery = '';
let dropdownHighlightIdx = -1;
let lastModalTrigger = null;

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

function sanitizeStoreForSave(store) {
  return {
    schema: 'aap.header-profiles',
    version: 1,
    provider: currentProvider || store.provider || '',
    masterEnabled: store.masterEnabled !== false,
    activeProfileId: store.activeProfileId || null,
    profiles: (store.profiles || []).map(p => ({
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

async function persistHeadersNow(store = headerStore) {
  clearTimeout(saveDebounceTimer);
  const payload = sanitizeStoreForSave(store);
  try {
    const res = await chrome.runtime.sendMessage({ type: 'headers_save', store: payload });
    if (res?.ok) {
      if (res.provider) currentProvider = res.provider;
      if (Array.isArray(res.activeTasks)) activeMcpTasks = res.activeTasks;
      updateConnectionHeader();
      if (res.rulesApplied === false) showToast('已保存配置，浏览器注入规则更新失败');
      else if (res.syncError) showToast('已保存到浏览器，MCP 同步失败');
      return res;
    }
  } catch {
    // The worker can disconnect during an extension reload.
  }
  showToast('本地保存失败，请重试');
  return false;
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

function uniqueProfileName(base) {
  const existing = new Set((headerStore.profiles || []).map(p => p.name.toLowerCase()));
  let candidate = base.slice(0, 120);
  for (let i = 2; existing.has(candidate.toLowerCase()); i++) {
    const suffix = '-' + i;
    candidate = base.slice(0, 120 - suffix.length) + suffix;
  }
  return candidate;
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
    btn.setAttribute('tabindex', isAct ? '0' : '-1');
  }
  $('tab-headers').classList.toggle('hidden', activeTab !== 'headers');
  $('tab-pair').classList.toggle('hidden', activeTab !== 'pair');
}

function syncDropdownActiveDescendant() {
  const opts = [...(profileMenuList?.querySelectorAll('.dd-option') || [])];
  const activeOpt = dropdownOpen && dropdownHighlightIdx >= 0 ? opts[dropdownHighlightIdx] : null;
  if (activeOpt?.id) {
    profileTrigger?.setAttribute('aria-activedescendant', activeOpt.id);
    profileSearchInput?.setAttribute('aria-activedescendant', activeOpt.id);
  } else {
    profileTrigger?.removeAttribute('aria-activedescendant');
    profileSearchInput?.removeAttribute('aria-activedescendant');
  }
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
  syncDropdownActiveDescendant();
  if (restoreFocus) profileTrigger?.focus();
}

function selectProfileId(nextId) {
  closeProfileDropdown({ restoreFocus: true });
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
    emptyNote.setAttribute('role', 'presentation');
    emptyNote.textContent = '没有匹配的 Header Profile';
    profileMenuList.appendChild(emptyNote);
    syncDropdownActiveDescendant();
    return;
  }

  let optIndex = 0;
  for (const entry of items) {
    if (entry.kind === 'divider') {
      const div = document.createElement('div');
      div.className = 'dd-divider';
      div.setAttribute('role', 'presentation');
      profileMenuList.appendChild(div);
      continue;
    }
    const thisIdx = optIndex++;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = `profile-opt-${thisIdx}`;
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
      chk.appendChild(createIconElement('check', 'sm'));
    }
    right.append(chk);

    btn.append(dot, main, right);
    btn.addEventListener('mouseenter', () => {
      dropdownHighlightIdx = thisIdx;
      for (const el of profileMenuList.querySelectorAll('.dd-option')) {
        el.classList.toggle('highlighted', Number(el.dataset.optIndex) === thisIdx);
      }
      syncDropdownActiveDescendant();
    });
    btn.addEventListener('click', e => {
      e.stopPropagation();
      selectProfileId(entry.id || null);
    });
    profileMenuList.appendChild(btn);
  }
  syncDropdownActiveDescendant();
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
      cb.setAttribute('aria-label', `启用或停用第 ${idx + 1} 条 Header`);
      cb.addEventListener('change', () => {
        h.enabled = cb.checked;
        renderHeadersView();
        void persistHeadersNow();
      });
      const sl = document.createElement('span');
      sl.className = 'slider';
      sl.setAttribute('aria-hidden', 'true');
      sw.append(cb, sl);

      const kIn = document.createElement('input');
      kIn.className = 'h-input';
      kIn.placeholder = 'Header 名称';
      kIn.setAttribute('aria-label', `第 ${idx + 1} 条 Header 名称`);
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
      vIn.setAttribute('aria-label', `第 ${idx + 1} 条 Header 值`);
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
      del.title = '删除该条 Header';
      del.setAttribute('aria-label', `删除第 ${idx + 1} 条 Header`);
      del.appendChild(createIconElement('x', 'sm'));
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
  if (mcpStripTitleText) mcpStripTitleText.textContent = `MCP 运行中（${activeMcpTasks.length} 个任务）`;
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
      saveBtn.className = 'chip-btn mcp-save-btn';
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

function closeRename({ restoreFocus = false } = {}) {
  const wasOpen = !$('rename-edit').classList.contains('hidden');
  $('rename-edit').classList.add('hidden');
  $('rename-view').classList.remove('hidden');
  if (restoreFocus && wasOpen) $('btn-rename-profile')?.focus();
}

function createNewProfile() {
  const name = uniqueProfileName(`lane-${(headerStore.profiles || []).length + 1}`);
  const prof = {
    id: makeId('prof'),
    name,
    headers: [{ id: makeId('hdr'), name: 'x-tt-env', value: '', enabled: true }],
  };
  headerStore.profiles.push(prof);
  headerStore.activeProfileId = prof.id;
  renderHeadersView();
  void persistHeadersNow();
  showToast(`已新建 Profile「${name}」`);
}

const formatNames = { kv: 'K-V', curl: 'cURL', json: 'JSON' };
let exportFormat = 'kv';

function exportScope() {
  return exportFormat === 'json' && document.querySelector('[name="exp-scope"][value="all"]').checked ? 'all' : 'single';
}

function refreshExport() {
  for (const btn of document.querySelectorAll('[data-format]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.format === exportFormat));
  }
  const json = exportFormat === 'json';
  $('export-scope').classList.toggle('hidden', !json);
  const scope = exportScope();
  const data = buildExportJson(scope, $('exp-redact').checked);
  let text = '';
  let note = scope === 'all' ? '全部 ' + data.profiles.length + ' 个 Profile' : '当前 Profile · ' + (currentProfile()?.name || '空配置');
  if (!data.profiles.length) {
    note = headerStore.profiles.length ? '未选择 Profile，可选择 JSON 导出全部配置。' : '尚无可导出的配置。';
  } else {
    try {
      text = formatHeaderExport(data, exportFormat);
      note += json ? ' · 保留名称和各项开关' : text ? ' · 仅包含已启用的请求头' : ' · 没有已启用的请求头';
    } catch (error) {
      note = error.message;
    }
  }
  $('export-note').textContent = note;
  $('export-text').value = text;
  $('btn-copy').disabled = $('btn-download').disabled = !text;
  $('btn-download').textContent = '下载 ' + (json ? '.json' : '.txt');
}

function switchIOMode(mode) {
  for (const btn of document.querySelectorAll('[data-io-mode]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.ioMode === mode));
  }
  $('export-pane').classList.toggle('hidden', mode !== 'export');
  $('import-pane').classList.toggle('hidden', mode !== 'import');
  if (mode === 'export') refreshExport();
  else $('import-text').focus();
}

function openIO() {
  lastModalTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  $('modal-io').classList.remove('hidden');
  $('exp-redact').checked = true;
  exportFormat = 'kv';
  document.querySelector('[name="exp-scope"][value="single"]').disabled = !currentProfile();
  document.querySelector('[name="exp-scope"][value="' + (currentProfile() ? 'single' : 'all') + '"]').checked = true;
  $('import-text').value = '';
  renderImport();
  switchIOMode('import');
}

function renderImport() {
  const text = $('import-text').value.trim();
  const box = $('import-preview');
  const feedback = $('import-feedback');
  pendingImport = null;
  box.replaceChildren();
  box.classList.add('hidden');
  $('import-strategy').classList.add('hidden');
  $('import-warning').classList.add('hidden');
  document.querySelector('[name="imp-strategy"][value="merge"]').checked = true;
  $('btn-append').classList.toggle('hidden', !currentProfile());
  $('btn-import').textContent = '导入为新 Profile';
  $('btn-import').disabled = $('btn-append').disabled = true;
  feedback.className = 'sub-note';
  if (!text) {
    feedback.textContent = '也可选择文本或 JSON 文件，导入前可预览。';
    return;
  }
  try {
    pendingImport = parseHeaderInput(text);
  } catch (error) {
    feedback.className = 'feedback-err';
    feedback.textContent = error.message;
    return;
  }
  const { profiles, headers, format } = pendingImport;
  const grouped = profiles && (profiles.length > 1 || !profiles[0].headers.length);
  pendingImport.grouped = grouped;
  const items = grouped ? profiles : headers || profiles[0].headers;
  const allHeaders = grouped ? profiles.flatMap(p => p.headers) : items;
  if (allHeaders.some(h => SENSITIVE_HEADER_RE.test(h.name) && !isMaskedHeader(h))) {
    $('import-warning').classList.remove('hidden');
  }
  const total = allHeaders.length;
  const source = grouped ? items.length + ' 个 Profile' : profiles?.[0].name;
  const label = [formatNames[format], source, total + ' 条请求头'].filter(Boolean).join(' · ');
  const updateCount = () => {
    const count = items.filter(item => item.checked).length;
    feedback.textContent = label + ' · 已选 ' + count + (grouped ? ' 个 Profile' : ' 条');
    $('btn-import').disabled = $('btn-append').disabled = importSaving || !count;
  };
  if (grouped) {
    $('import-strategy').classList.remove('hidden');
    $('btn-append').classList.add('hidden');
    $('btn-import').textContent = '确认导入';
  }
  box.classList.remove('hidden');
  for (const item of items) {
    const lbl = document.createElement('label');
    lbl.className = 'curl-item';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    const masked = isMaskedHeader(item);
    cb.disabled = Boolean(item.forbidden || masked);
    cb.checked = item.checked = !cb.disabled && !item.isNoise;
    cb.addEventListener('change', () => { item.checked = cb.checked; updateCount(); });
    const txt = document.createElement('span');
    txt.className = 'curl-item-text';
    const value = SENSITIVE_HEADER_RE.test(item.name) ? '••••••' : item.value;
    txt.textContent = grouped ? item.name + ' · ' + item.headers.length + ' 条' : item.name + ': ' + value;
    lbl.append(cb, txt);
    if (masked || item.forbidden || item.isNoise || item.enabled === false) {
      const tag = document.createElement('span');
      tag.className = item.forbidden ? 'curl-forbidden' : 'curl-noise';
      tag.textContent = masked ? '跳过脱敏值' : item.forbidden ? '禁止' : item.isNoise ? '浏览器托管' : '已停用';
      lbl.appendChild(tag);
    }
    box.appendChild(lbl);
  }
  updateCount();
}

function closeModal(id) {
  $(id).classList.add('hidden');
  if (id === 'modal-io') {
    pendingImport = null;
    $('import-text').value = $('export-text').value = '';
    $('import-preview').replaceChildren();
  }
  const restore = lastModalTrigger;
  lastModalTrigger = null;
  if (restore && restore.isConnected) restore.focus();
}

async function applyImport(append) {
  if (!pendingImport || importSaving) return;
  const draft = pendingImport;
  const { profiles, headers, activeProfile, grouped } = draft;
  const next = structuredClone(headerStore);
  const makeHeader = h => ({ id: makeId('hdr'), name: h.name, value: h.value, enabled: h.enabled !== false });
  let count;
  if (grouped) {
    const replace = document.querySelector('[name="imp-strategy"][value="replace"]').checked;
    const selected = profiles.filter(p => p.checked);
    if (!selected.length) return;
    if (replace) {
      next.profiles = [];
      next.activeProfileId = null;
    }
    count = selected.length;
    for (const item of selected) {
      const existing = next.profiles.find(p => p.name.toLowerCase() === item.name.toLowerCase());
      const profile = existing || { id: makeId('prof'), name: item.name };
      const previous = headerStore.profiles.find(p => p.name.toLowerCase() === item.name.toLowerCase());
      profile.headers = item.headers.flatMap(h => {
        if (!isMaskedHeader(h)) return makeHeader(h);
        return previous?.headers.find(old => old.name.trim().toLowerCase() === h.lower) ?? [];
      });
      if (!existing) next.profiles.push(profile);
      if (replace && activeProfile?.toLowerCase() === item.name.toLowerCase()) next.activeProfileId = profile.id;
    }
  } else {
    const selected = (headers || profiles[0].headers).filter(h => h.checked && !h.forbidden);
    if (!selected.length) return;
    count = selected.length;
    let target = append && next.profiles.find(p => p.id === next.activeProfileId);
    if (!target) {
      target = { id: makeId('prof'), name: uniqueProfileName(profiles?.[0].name || 'headers-import'), headers: [] };
      next.profiles.push(target);
      if (shouldActivateNewProfile(pendingImport, selected)) next.activeProfileId = target.id;
    }
    for (const item of selected) {
      const existing = target.headers.find(h => h.name.trim().toLowerCase() === item.lower);
      if (existing) Object.assign(existing, { value: item.value, enabled: item.enabled });
      else target.headers.push(makeHeader(item));
    }
    if (target.headers.length > 64) return showToast('每个 Profile 最多支持 64 条请求头');
  }
  if (next.profiles.length > 64) return showToast('最多支持 64 个 Profile');
  importSaving = true;
  $('btn-import').disabled = $('btn-append').disabled = true;
  const result = await persistHeadersNow(next);
  importSaving = false;
  if (pendingImport === draft) {
    if (result) closeModal('modal-io');
    else $('btn-import').disabled = $('btn-append').disabled = false;
  } else if (pendingImport) {
    const items = pendingImport.grouped ? pendingImport.profiles : pendingImport.headers || pendingImport.profiles[0].headers;
    $('btn-import').disabled = $('btn-append').disabled = !items.some(item => item.checked);
  }
  if (!result) return;
  headerStore = result.store ?? next;
  renderHeadersView();
  if (result.rulesApplied !== false && !result.syncError) showToast('已导入 ' + count + (grouped ? ' 个 Profile' : ' 条请求头'));
}

// 事件绑定
const tabButtons = [...document.querySelectorAll('.tab-btn')];
for (const [idx, btn] of tabButtons.entries()) {
  btn.addEventListener('click', () => {
    activeTab = btn.dataset.tab;
    renderTabs();
  });
  btn.addEventListener('keydown', e => {
    let nextIdx = -1;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabButtons.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabButtons.length) % tabButtons.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = tabButtons.length - 1;
    else return;
    e.preventDefault();
    const nextBtn = tabButtons[nextIdx];
    activeTab = nextBtn.dataset.tab;
    renderTabs();
    nextBtn.focus();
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
    syncDropdownActiveDescendant();
    return;
  }
  if (e.key === 'ArrowUp' && opts.length > 0) {
    e.preventDefault();
    dropdownHighlightIdx = dropdownHighlightIdx <= 0 ? opts.length - 1 : dropdownHighlightIdx - 1;
    opts.forEach((el, i) => el.classList.toggle('highlighted', i === dropdownHighlightIdx));
    opts[dropdownHighlightIdx]?.scrollIntoView({ block: 'nearest' });
    syncDropdownActiveDescendant();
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
  lastModalTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  $('modal-dup').classList.remove('hidden');
  input.focus();
  input.select();
});

$('btn-confirm-dup').addEventListener('click', () => {
  const p = currentProfile();
  if (!p) {
    closeModal('modal-dup');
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
  closeModal('modal-dup');
  renderHeadersView();
  void persistHeadersNow();
  showToast(`已复制为「${copy.name}」`);
});

$('dup-name-input').addEventListener('keydown', e => {
  if (e.key === 'Enter') $('btn-confirm-dup').click();
  if (e.key === 'Escape') {
    e.stopPropagation();
    closeModal('modal-dup');
  }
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
  lastModalTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  $('modal-del').classList.remove('hidden');
  document.querySelector('#modal-del [data-close="modal-del"]')?.focus();
});

$('btn-confirm-del').addEventListener('click', () => {
  const p = currentProfile();
  closeModal('modal-del');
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
$('btn-rename-cancel').addEventListener('click', () => closeRename({ restoreFocus: true }));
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
  closeRename({ restoreFocus: true });
  renderHeadersView();
  void persistHeadersNow();
  showToast(`已重命名为「${next}」`);
});
$('rename-input').addEventListener('keydown', e => {
  if (e.key === 'Enter') $('btn-rename-save').click();
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    closeRename({ restoreFocus: true });
  }
});

addHeaderBtn.addEventListener('click', () => {
  const p = currentProfile();
  if (!p) return;
  p.headers.push({ id: makeId('hdr'), name: '', value: '', enabled: true });
  renderHeadersView();
  const inputs = headersList.querySelectorAll('.header-row:last-child .h-input');
  if (inputs[0]) inputs[0].focus();
});

$('btn-header-io').addEventListener('click', openIO);
$('btn-empty-import').addEventListener('click', openIO);
for (const btn of document.querySelectorAll('[data-io-mode]')) {
  btn.addEventListener('click', () => switchIOMode(btn.dataset.ioMode));
}
for (const btn of document.querySelectorAll('[data-format]')) {
  btn.addEventListener('click', () => {
    exportFormat = btn.dataset.format;
    refreshExport();
  });
}
$('export-pane').addEventListener('change', refreshExport);
$('btn-copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('export-text').value);
    showToast('已复制 ' + formatNames[exportFormat]);
  } catch {
    showToast('复制失败');
  }
});

$('btn-download').addEventListener('click', () => {
  const json = exportFormat === 'json';
  const name = exportScope() === 'single' ? currentProfile()?.name : currentProvider;
  const slug = (name || 'aap').replace(/[^A-Za-z0-9_-]+/g, '-');
  const blob = new Blob([$('export-text').value + '\n'], { type: (json ? 'application/json' : 'text/plain') + ';charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = slug + '-' + exportFormat + (json ? '.json' : '.txt');
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

$('btn-read-file').addEventListener('click', () => $('import-file').click());
$('import-file').addEventListener('change', async e => {
  const file = e.target.files?.[0];
  if (!file) return;
  e.target.value = '';
  try {
    const text = await file.text();
    $('import-text').value = text;
    renderImport();
  } catch {
    showToast('文件读取失败');
  }
});
$('import-text').addEventListener('input', renderImport);
$('btn-import').addEventListener('click', () => applyImport(false));
$('btn-append').addEventListener('click', () => applyImport(true));

const MODAL_IDS = ['modal-dup', 'modal-del', 'modal-io'];
const FOCUSABLE_SELECTOR = 'button:not(:disabled), [href], input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

function activeOpenModal() {
  for (const id of MODAL_IDS) {
    const el = $(id);
    if (el && !el.classList.contains('hidden')) return el;
  }
  return null;
}

function trapModalTab(e) {
  const modal = activeOpenModal();
  if (!modal) return;
  const focusables = [...modal.querySelectorAll(FOCUSABLE_SELECTOR)].filter(el => el.getClientRects().length > 0);
  if (focusables.length === 0) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (!modal.contains(document.activeElement)) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus();
    return;
  }
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
}

for (const btn of document.querySelectorAll('[data-close]')) {
  btn.addEventListener('click', () => closeModal(btn.dataset.close));
}
document.addEventListener('keydown', e => {
  if (e.key === 'Tab') {
    trapModalTab(e);
    return;
  }
  if (e.key !== 'Escape') return;
  const modal = activeOpenModal();
  if (modal) closeModal(modal.id);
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
