const status = document.querySelector('#status');
const allow = document.querySelector('#allow');
async function refresh(approve = false) {
  allow.disabled = true;
  try {
    const state = await chrome.runtime.sendMessage({ type: approve ? 'approve' : 'status' });
    if (!state) throw new Error('无法读取配对状态');
    status.textContent = state.message;
    allow.hidden = !state.canApprove;
  } catch {
    status.textContent = '本机 AAP 连接不可用。';
    allow.hidden = true;
  } finally {
    allow.disabled = false;
  }
}
allow.addEventListener('click', () => void refresh(true));
void refresh();
