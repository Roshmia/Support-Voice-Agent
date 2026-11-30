// Customer call client: mic -> 16 kHz PCM16 -> server; server 24 kHz PCM16 -> speaker. Handles barge-in + latency.
const $ = (id) => document.getElementById(id);
let ws, micCtx, outCtx, stream, node, nextPlay = 0, sources = [];
let pending = new Float32Array(0);
let speaking = false, lastVoice = 0, userStoppedAt = 0, awaitingFirstAudio = false;
const lats = []; let interrupts = 0;
let live = { customer: null, agent: null };
const turnEls = {};

const VAD_THRESH = 0.02, HANG_MS = 350, CHUNK = 1600; // 100 ms @ 16 kHz

function setStatus(t, cls = '') { const s = $('status'); s.textContent = t; s.className = `pill ${cls}`; }
function addMsg(role, text, who) {
  const d = document.createElement('div'); d.className = `msg ${role}`;
  d.innerHTML = `<span class="who">${who || role}</span><span class="t"></span>`;
  d.querySelector('.t').textContent = text;
  $('transcript').appendChild(d); $('transcript').scrollTop = 1e9; return d;
}
function liveMsg(role, text) {
  if (!live[role]) live[role] = addMsg(role, text, role === 'agent' ? 'Saathi (AI)' : 'Customer');
  else live[role].querySelector('.t').textContent = text;
  $('transcript').scrollTop = 1e9;
}
function banner(html, cls = 'warn') { const b = document.createElement('div'); b.className = `banner ${cls}`; b.innerHTML = html; $('banners').prepend(b); return b; }

// ----- synthetic background noise mixed into the outgoing audio (to demo acoustic robustness)
let brown = 0, horn = 0, babble = 0;
function noiseSample(type) {
  const w = Math.random() * 2 - 1;
  if (type === 'white') return w * 0.5;
  brown = (brown + 0.02 * w) / 1.02;
  if (type === 'street') { if (Math.random() < 0.00005) horn = 8000; const h = horn-- > 0 ? Math.sin(horn * 0.09) * 0.5 : 0; return brown * 3.5 + h; }
  babble += 0.001; return brown * 2 + Math.sin(babble * 37) * Math.sin(babble * 3.1) * 0.25 * w;
}

async function start() {
  $('callBtn').disabled = true; setStatus('connecting…', 'warn');
  $('transcript').innerHTML = ''; $('banners').innerHTML = ''; $('tools').innerHTML = '';
  stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  micCtx = new AudioContext({ sampleRate: 16000 });
  outCtx = new AudioContext({ sampleRate: 24000 });
  await micCtx.audioWorklet.addModule('pcm-worklet.js');
  const src = micCtx.createMediaStreamSource(stream);
  node = new AudioWorkletNode(micCtx, 'pcm-capture');
  src.connect(node);
  node.port.onmessage = (e) => onMic(e.data);

  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/call`);
  ws.binaryType = 'arraybuffer';
  ws.onmessage = (e) => (typeof e.data === 'string' ? onEvent(JSON.parse(e.data)) : playPcm(e.data));
  ws.onclose = () => stop(true);
  $('endBtn').disabled = false;
}

function onMic(f32) {
  // VAD on the clean signal (for latency measurement + UI), before noise injection
  let sum = 0; for (const s of f32) sum += s * s;
  const rms = Math.sqrt(sum / f32.length);
  $('mic').style.width = `${Math.min(100, rms * 400)}%`;
  const now = performance.now();
  if (rms > VAD_THRESH) {
    if (!speaking) { speaking = true; $('speaking').textContent = '🎙 you are speaking'; if (sources.length) bargeIn(); }
    lastVoice = now;
  } else if (speaking && now - lastVoice > HANG_MS) {
    speaking = false; userStoppedAt = lastVoice; awaitingFirstAudio = true; $('speaking').textContent = '…';
  }
  const lvl = $('noise').value / 100, type = $('noiseType').value;
  const mixed = new Float32Array(f32.length);
  for (let i = 0; i < f32.length; i++) mixed[i] = f32[i] + (lvl ? noiseSample(type) * lvl * 0.35 : 0);
  const merged = new Float32Array(pending.length + mixed.length); merged.set(pending); merged.set(mixed, pending.length); pending = merged;
  while (pending.length >= CHUNK && ws?.readyState === 1) {
    const c = pending.subarray(0, CHUNK); pending = pending.slice(CHUNK);
    const i16 = new Int16Array(CHUNK);
    for (let i = 0; i < CHUNK; i++) i16[i] = Math.max(-1, Math.min(1, c[i])) * 0x7fff;
    ws.send(i16.buffer);
  }
}

function playPcm(buf) {
  if (awaitingFirstAudio && userStoppedAt) {
    const ms = Math.round(performance.now() - userStoppedAt); awaitingFirstAudio = false;
    if (ms < 10000) { lats.push(ms); $('latLast').textContent = ms; $('latAvg').textContent = Math.round(lats.reduce((a, b) => a + b, 0) / lats.length); ws.send(JSON.stringify({ type: 'latency', ms })); }
  }
  const i16 = new Int16Array(buf); const f = new Float32Array(i16.length);
  for (let i = 0; i < i16.length; i++) f[i] = i16[i] / 0x8000;
  const b = outCtx.createBuffer(1, f.length, 24000); b.copyToChannel(f, 0);
  const s = outCtx.createBufferSource(); s.buffer = b; s.connect(outCtx.destination);
  nextPlay = Math.max(nextPlay, outCtx.currentTime + 0.02); s.start(nextPlay); nextPlay += b.duration;
  sources.push(s); s.onended = () => { sources = sources.filter((x) => x !== s); };
}
function bargeIn() { for (const s of sources) { try { s.stop(); } catch {} } sources = []; nextPlay = 0; }

function onEvent(m) {
  switch (m.type) {
    case 'status':
      if (m.status === 'live') setStatus(`● live · ${m.model || ''}`, 'live');
      else if (m.status === 'connecting') setStatus(`connecting · ${m.model}`, 'warn');
      else if (m.status === 'closed') setStatus('call ended');
      break;
    case 'error': banner(`⚠ ${m.message}`, 'bad'); setStatus('error', 'bad'); break;
    case 'transcript': liveMsg(m.role, m.text); break;
    case 'turn_complete': turnEls[m.turn] = live; live = { customer: null, agent: null }; break;
    case 'script': {
      const el = turnEls[m.turn]?.[m.role];
      if (el) el.querySelector('.t').textContent = m.text + (el.querySelector('.t').textContent.endsWith('✋') ? ' …✋' : '');
      break;
    }
    case 'interrupted':
      bargeIn(); interrupts++; $('interrupts').textContent = `interruptions: ${interrupts}`;
      if (live.agent) live.agent.querySelector('.t').textContent += ' …✋';
      live.agent = null; break;
    case 'tool': renderTool(m); break;
    case 'analysis': renderAnalysis(m.analysis); break;
    case 'approval_pending':
      m.approval._el = banner(`⏳ <b>Supervisor approval requested</b>: refund ₹${m.approval.amount} on ${m.approval.order.id} (${m.approval.why}). The AI keeps the customer engaged while a human decides.`);
      window._ap = m.approval; break;
    case 'approval_result':
      banner(m.approve ? `✅ Supervisor <b>approved</b> the refund${m.note ? ` — ${m.note}` : ''}` : `❌ Supervisor <b>rejected</b> the refund${m.note ? ` — ${m.note}` : ''}`, m.approve ? 'ok' : 'bad'); break;
    case 'handoff': banner(`🧑‍💼 <b>Handing off to a human</b>: ${m.handoff.reason}. Full summary shared — customer won't repeat themselves.`); break;
    case 'mode':
      if (m.mode === 'human') { banner(`🧑‍💼 ${m.agent} (human agent) has joined. AI is now muted.`, 'ok'); setStatus(`human: ${m.agent}`, 'info'); bargeIn(); }
      break;
    case 'human_say': {
      addMsg('human', m.text, 'Anjali (human)');
      const u = new SpeechSynthesisUtterance(m.text); u.lang = 'hi-IN'; speechSynthesis.speak(u); break;
    }
  }
}

const ACTIONS = new Set(['create_return_request', 'issue_refund', 'reschedule_delivery', 'raise_ticket', 'handoff_to_human']);
function renderTool(m) {
  $('tools').querySelector(':scope > p.hint')?.remove();
  const d = document.createElement('div');
  const pendingAp = m.result?.status === 'pending_supervisor_approval';
  d.className = `tool ${pendingAp ? 'pending' : ACTIONS.has(m.name) ? 'action' : ''}`;
  let body;
  if (m.name === 'search_knowledge') body = `📚 grounded on: ${(m.result.results || []).map((r) => r.title).join(' | ') || 'no match'}`;
  else body = `→ ${JSON.stringify(m.result)}`;
  d.innerHTML = `<b>${ACTIONS.has(m.name) ? '⚡ ACTION' : '🔎'} ${m.name}</b> <span class="hint">${m.ms} ms</span>\n${JSON.stringify(m.args)}\n`;
  d.appendChild(document.createTextNode(body));
  $('tools').prepend(d);
}
function renderAnalysis(a) {
  const sentCls = { positive: 'live', neutral: '', frustrated: 'warn', angry: 'bad', distressed: 'bad' }[a.sentiment] || '';
  const ent = Object.entries(a.entities || {}).filter(([, v]) => v).map(([k, v]) => `<span class="pill">${k}: ${v}</span>`).join('');
  $('understanding').innerHTML = `<span class="pill info">🗣 ${a.language}</span><span class="pill">🎯 ${a.intent}</span><span class="pill ${sentCls}">❤ ${a.sentiment} (${a.sentiment_score})</span>${ent}<span class="pill">🏷 ${a.theme}</span>`;
  $('tip').textContent = a.agent_tip ? `Coaching: ${a.agent_tip}` : '';
}

function stop(remote) {
  try { node?.disconnect(); stream?.getTracks().forEach((t) => t.stop()); micCtx?.close(); } catch {}
  if (!remote) ws?.close();
  bargeIn(); $('callBtn').disabled = false; $('endBtn').disabled = true; $('mic').style.width = '0';
  if (!remote) setStatus('call ended');
}

$('callBtn').onclick = () => start().catch((e) => { banner(`⚠ ${e.message}`, 'bad'); $('callBtn').disabled = false; setStatus('error', 'bad'); });
$('endBtn').onclick = () => stop(false);
$('noise').oninput = () => ($('noiseVal').textContent = `${$('noise').value}%`);
$('textForm').onsubmit = (e) => { e.preventDefault(); const t = $('textIn').value.trim(); if (t && ws?.readyState === 1) { ws.send(JSON.stringify({ type: 'text', text: t })); addMsg('customer', t, 'Customer (typed)'); $('textIn').value = ''; } };
