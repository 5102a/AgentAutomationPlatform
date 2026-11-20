const phases = document.querySelector('#phases');
const feedback = document.querySelector('#feedback');
let previous = '';
const labels = {queued:'已排队', dispatching:'派单中', running:'执行中', evaluating:'评测中', review:'待确认', approved:'已晋级', rejected:'已退回', blocked:'已暂停'};
function field(container, tag, value) {
  const el = document.createElement(tag);
  el.textContent = value;
  container.append(el);
  return el;
}
async function refresh() {
  try {
    const response = await fetch('/api/v1/rsi', {cache:'no-store'});
    if (!response.ok) throw new Error('无法读取阶段记录');
    const rows = await response.json();
    const next = JSON.stringify(rows);
    if (next === previous) return;
    previous = next;
    phases.replaceChildren();
    if (!rows.length) field(phases,'p','等待真实 Trace。');
    for (const row of rows) {
      const card = field(phases,'section','');
      field(card,'h2',row.stage + ' · ' + labels[row.state]);
      field(card,'p','Trace ' + row.trace.taskId + ' · 游标 ' + row.trace.cursor);
      if (row.thread_id) field(card,'p','T3 Code ' + row.thread_id);
      if (row.evidence?.reason) field(card,'p',row.evidence.reason);
      if (row.candidate_sha) {
        field(card,'p','候选 ' + row.candidate_sha);
        field(card,'pre',JSON.stringify(row.evidence.checks,null,2));
        field(field(card,'details',''),'summary','查看候选差异').parentElement.append(field(document.createElement('div'),'pre',row.evidence.diff));
      }
      if (row.state !== 'review') continue;
      for (const [decision,label] of [['approve','确认晋级'],['reject','退回候选']]) {
        const button = field(card,'button',label);
        button.onclick = async () => {
          if (!window.confirm(label + ' ' + row.candidate_sha.slice(0,12) + '？')) return;
          const response = await fetch('/api/v1/rsi/' + row.stage + '/decision', {
            method:'POST', headers:{'Content-Type':'application/json'},
            body: JSON.stringify({candidate:row.candidate_sha,decision}),
          }).catch(() => null);
          feedback.textContent = response?.ok ? '决定已记录。' : '决定未记录，请刷新后重试。';
          await refresh();
        };
      }
    }
  } catch (error) {
    feedback.textContent = error.message;
  }
}
refresh();
setInterval(refresh,3000);
