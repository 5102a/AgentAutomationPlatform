const status = document.querySelector('#status');
const providerSelect = document.querySelector('#provider');
const allow = document.querySelector('#allow');
const unpair = document.querySelector('#unpair');
const overviewBox = document.querySelector('#overview-box');
const overviewList = document.querySelector('#overview');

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
    const tag = document.createElement('span');
    tag.className = 'tag' + (item.current ? ' current' : item.paired ? ' paired' : '');
    tag.textContent = item.current ? '当前窗口已配对' : item.paired ? '已配对' : '未配对';
    li.append(name, tag);
    overviewList.appendChild(li);
  }
  overviewBox.hidden = false;
}
async function sendAction(type) {
  allow.disabled = true;
  unpair.disabled = true;
  providerSelect.disabled = true;
  try {
    const selected = providerSelect.value || undefined;
    const state = await chrome.runtime.sendMessage({
      type,
      ...(type === 'approve' && selected ? { provider: selected } : {}),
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
    allow.disabled = false;
    unpair.disabled = false;
    providerSelect.disabled = false;
  }
}
allow.addEventListener('click', () => void sendAction('approve'));
unpair.addEventListener('click', () => void sendAction('unpair'));
void sendAction('status');
