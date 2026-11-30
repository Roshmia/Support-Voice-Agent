const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
let ws;
const drafts = {};

function connect() {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/supervisor`);
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === 'state') render(m.state); };
  ws.onclose = () => setTimeout(connect, 1000);
}
const send = (o) => ws.readyState === 1 && ws.send(JSON.stringify(o));

function render(s) {
  // approvals
  $('approvals').innerHTML = s.approvals.length ? s.approvals.map((a) => `
    <div class="banner warn">
      <b>Refund ₹${a.amount}</b> on <b>${esc(a.order.id)}</b> (${esc(a.order.items.map((i) => i.name).join(', '))}, paid ₹${a.order.total} via ${esc(a.order.payment)})<br/>
      Reason: ${esc(a.reason)} · <span class="hint">${esc(a.why)}</span>
      <div class="row" style="margin-top:8px">
        <input type="text" id="note-${a.id}" placeholder="note to agent (optional)" style="flex:1"/>
        <button class="ok" data-ap="${a.id}" data-v="1">Approve</button>
        <button class="danger" data-ap="${a.id}" data-v="0">Reject</button>
      </div>
    </div>`).join('') : '<p class="hint">No pending approvals.</p>';

  // calls - keep typed drafts across re-render
  document.querySelectorAll('[data-draft]').forEach((el) => (drafts[el.dataset.draft] = el.value));
  $('calls').innerHTML = s.calls.length ? s.calls.map((c) => {
    const a = c.analysis;
    return `<div class="card" style="margin-bottom:10px">
      <div class="row"><b>${esc(c.id)}</b>
        <span class="pill ${c.mode === 'human' ? 'info' : 'live'}">${c.mode === 'human' ? 'human: Anjali' : 'AI handling'}</span>
        ${c.customer ? `<span class="pill">${esc(c.customer.name)} · ${esc(c.customer.city)}</span>` : ''}
        ${a ? `<span class="pill">${esc(a.language)}</span><span class="pill ${['angry', 'distressed'].includes(a.sentiment) ? 'bad' : a.sentiment === 'frustrated' ? 'warn' : ''}">${esc(a.sentiment)}</span>` : ''}
        <span class="hint">${Math.round((Date.now() - c.startedAt) / 1000)}s</span></div>
      ${c.handoff ? `<div class="banner bad" style="margin-top:8px">🧑‍💼 <b>Handoff requested</b>: ${esc(c.handoff.reason)}<br/><span class="hint">${esc(c.handoff.summary)}</span></div>` : ''}
      ${a?.agent_tip ? `<p class="hint">💡 ${esc(a.agent_tip)}</p>` : ''}
      <div class="scroll" style="max-height:200px;font-size:13px;margin:8px 0">${c.transcript.map((t) => `<div><span class="hint">${t.role}:</span> ${esc(t.text)}</div>`).join('')}</div>
      <div class="row">
        <input type="text" data-draft="${c.id}" placeholder="${c.mode === 'human' ? 'Reply as Anjali (spoken to customer)' : 'Whisper instruction to the AI'}" style="flex:1"/>
        <button class="ghost" data-act="${c.mode === 'human' ? 'human_say' : 'whisper'}" data-call="${c.id}">${c.mode === 'human' ? 'Say' : 'Whisper'}</button>
        ${c.mode === 'ai' ? `<button data-act="takeover" data-call="${c.id}">Take over</button>` : ''}
      </div></div>`;
  }).join('') : '<p class="hint">No active calls.</p>';
  document.querySelectorAll('[data-draft]').forEach((el) => (el.value = drafts[el.dataset.draft] || ''));

  // KPIs
  const m = s.metrics;
  const saving = m.aiCostPerCall != null && m.fcr != null ? (m.humanCostPerCall - (m.aiCostPerCall + (1 - m.fcr / 100) * m.humanCostPerCall)) : null;
  $('kpis').innerHTML = [
    ['Calls', m.calls], ['Avg latency', m.avgLatency ? `${m.avgLatency} ms` : '—'], ['p50 latency', m.p50Latency ? `${m.p50Latency} ms` : '—'],
    ['AI first-contact resolution', m.fcr != null ? `${m.fcr}%` : '—'], ['Backend actions', m.actions], ['Human handoffs', m.handoffs],
    ['AI cost / call', m.aiCostPerCall != null ? `₹${m.aiCostPerCall}` : '—'], ['Saving / call', saving != null ? `₹${saving.toFixed(1)}` : '—'],
  ].map(([l, v]) => `<div class="kpi"><div class="v">${v}</div><div class="l">${l}</div></div>`).join('');
  $('econ').textContent = `Saving = human cost/call (₹${m.humanCostPerCall}) − [AI cost/call + (1 − FCR) × human cost]. Assumptions are set in .env.`;

  // insights
  const bars = (title, obj) => {
    const e = Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, 6); const max = Math.max(1, ...e.map((x) => x[1]));
    return `<div style="margin-bottom:10px"><div class="hint">${title}</div>${e.length ? e.map(([k, v]) => `<div class="bar"><span style="width:150px">${esc(k)}</span><div class="track"><div class="fill" style="width:${(v / max) * 100}%"></div></div><span>${v}</span></div>`).join('') : '<span class="hint">—</span>'}</div>`;
  };
  const i = s.insights;
  $('insights').innerHTML = bars('Recurring themes', i.themes) + bars('Intents', i.intents) + bars('Languages', i.languages) + bars('Sentiment', i.sentiments);

  // ledger
  $('ledger').innerHTML = s.ledger.map((r) => `<tr><td>${new Date(r.at).toLocaleTimeString()}</td><td>${esc(r.action)}</td><td>${esc(r.ref)}</td><td>${esc(r.order)}</td><td>${esc(r.detail)}</td></tr>`).join('');
}

document.addEventListener('click', (e) => {
  const t = e.target;
  if (t.dataset.ap) send({ type: 'decide', id: t.dataset.ap, approve: t.dataset.v === '1', note: $(`note-${t.dataset.ap}`)?.value || '' });
  if (t.dataset.act) {
    const input = document.querySelector(`[data-draft="${t.dataset.call}"]`);
    if (t.dataset.act === 'takeover') send({ type: 'takeover', callId: t.dataset.call });
    else if (input.value.trim()) { send({ type: t.dataset.act, callId: t.dataset.call, text: input.value.trim() }); input.value = ''; drafts[t.dataset.call] = ''; }
  }
});
$('resetBtn').onclick = async () => {
  if (!confirm('Reset orders, actions, approvals, stats and insights to the starting demo data?')) return;
  const b = $('resetBtn'); b.disabled = true; b.textContent = 'Resetting…';
  try {
    const r = await fetch('/api/reset', { method: 'POST' });
    b.textContent = r.ok ? '✓ Demo data reset' : 'Reset failed';
  } catch { b.textContent = 'Reset failed'; }
  setTimeout(() => { b.textContent = 'Reset demo data'; b.disabled = false; }, 2000);
};
connect();
