const status = document.querySelector('#status');
const providerSelect = document.querySelector('#provider');
const allow = document.querySelector('#allow');
function renderCandidates(candidates) {
  const list = Array.isArray(candidates) ? candidates : [];
  if (list.length <= 1) {
    providerSelect.hidden = true;
    providerSelect.innerHTML = '';
    if (list.length === 1) {
      const opt = document.createElement('option');
      opt.value = list[0].name;
      opt.textContent = `${list[0].name} (${list[0].profile})`;
      providerSelect.appendChild(opt);
    }
    return;
  }
  const previous = providerSelect.value;
  providerSelect.innerHTML = '';
  for (const item of list) {
    const opt = document.createElement('option');
    opt.value = item.name;
    opt.textContent = `${item.name} (${item.profile})`;
    providerSelect.appendChild(opt);
  }
  if (list.some(item => item.name === previous)) providerSelect.value = previous;
  providerSelect.hidden = false;
}
async function refresh(approve = false) {
  allow.disabled = true;
  providerSelect.disabled = true;
  try {
    const selected = providerSelect.value || undefined;
    const state = await chrome.runtime.sendMessage({
      type: approve ? 'approve' : 'status',
      ...(approve && selected ? { provider: selected } : {}),
    });
    if (!state) throw new Error('无法读取配对状态');
    status.textContent = state.message;
    renderCandidates(state.canApprove ? state.candidates : []);
    allow.hidden = !state.canApprove;
  } catch {
    status.textContent = '本机 AAP 连接不可用。';
    providerSelect.hidden = true;
    allow.hidden = true;
  } finally {
    allow.disabled = false;
    providerSelect.disabled = false;
  }
}
allow.addEventListener('click', () => void refresh(true));
void refresh();
