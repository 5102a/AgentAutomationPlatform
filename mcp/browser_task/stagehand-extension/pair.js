const status = document.querySelector('#status');
const extVersion = document.querySelector('#ext-version');
const providerSelect = document.querySelector('#provider');
const allow = document.querySelector('#allow');
const unpair = document.querySelector('#unpair');
const overviewBox = document.querySelector('#overview-box');
const overviewList = document.querySelector('#overview');

const manifestVersion = chrome.runtime?.getManifest?.()?.version;
if (extVersion && manifestVersion) {
  extVersion.textContent = `v${manifestVersion}`;
  extVersion.title = `AAP Stagehand Runtime v${manifestVersion}`;
}

function candidateLabel(item) {
  const display = item.displayName || item.profile || item.name;
  return display === item.name ? display : `${display}（${item.name}）`;
}
function renderCandidates(candidates) {
  const list = Array.isArray(candidates) ? candidates : [];
  if (list.length <= 1) {
    providerSelect.hidden = true;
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
  providerSelect.hidden = false;
}
function renderOverview(overview) {
  const list = Array.isArray(overview) ? overview : [];
  overviewList.innerHTML = '';
  if (list.length === 0) {
    overviewBox.hidden = true;
    return;
  }
  for (const item of list) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = candidateLabel(item);
    const right = document.createElement('span');
    right.className = 'row-right';
    const tag = document.createElement('span');
    tag.className = 'tag' + (item.current ? ' current' : item.paired ? ' paired' : '');
    tag.textContent = item.current ? '当前窗口已配对' : item.paired ? '已配对' : '未配对';
    right.appendChild(tag);
    if (!item.current) {
      const btn = document.createElement('button');
      btn.className = 'mini';
      btn.textContent = item.paired ? '强制切换' : '配对到此';
      btn.addEventListener('click', () => void sendAction('switch', item.name));
      right.appendChild(btn);
    }
    li.append(name, right);
    overviewList.appendChild(li);
  }
  overviewBox.hidden = false;
}
function setBusy(busy) {
  allow.disabled = busy;
  unpair.disabled = busy;
  providerSelect.disabled = busy;
  for (const btn of overviewList.querySelectorAll('button')) btn.disabled = busy;
}
async function sendAction(type, explicitProvider) {
  setBusy(true);
  try {
    const selected = explicitProvider || providerSelect.value || undefined;
    const state = await chrome.runtime.sendMessage({
      type,
      ...((type === 'approve' || type === 'switch') && selected ? { provider: selected } : {}),
    });
    if (!state) throw new Error('无法读取配对状态');
    status.textContent = state.message;
    renderCandidates(state.canApprove ? state.candidates : []);
    renderOverview(state.overview);
    allow.hidden = !state.canApprove;
    unpair.hidden = !state.canUnpair;
  } catch {
    status.textContent = '本机 AAP 连接不可用。';
    providerSelect.hidden = true;
    allow.hidden = true;
    unpair.hidden = true;
  } finally {
    setBusy(false);
  }
}
allow.addEventListener('click', () => void sendAction('approve'));
unpair.addEventListener('click', () => void sendAction('unpair'));
void sendAction('status');
