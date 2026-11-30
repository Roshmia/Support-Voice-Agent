// Saathi - real-time vernacular voice agent on Gemini Live API.
// Browser <-WS (PCM16 audio + JSON events)-> this server <-Live API-> Gemini native-audio model.
// The API key never reaches the browser; tools execute server-side against the mock backend.
import 'dotenv/config';
import express from 'express';
import http from 'http';
import { WebSocketServer } from 'ws';
import { GoogleGenAI, Modality } from '@google/genai';
import { toolDeclarations, runTool } from './src/tools.js';
import { systemPrompt } from './src/prompt.js';
import { analyzeTurn, aggregate, toNativeScript } from './src/insights.js';
import { db, load, reset, save, ledger, newId } from './src/db.js';
import { loadKb, searchKb } from './src/kb.js';

const PORT = Number(process.env.PORT || 8080);
const LIVE_MODEL = process.env.LIVE_MODEL || 'gemini-3.1-flash-live-preview';
const useVertex = process.env.GOOGLE_GENAI_USE_VERTEXAI === 'true';
const ai = useVertex
  ? new GoogleGenAI({ vertexai: true, project: process.env.GOOGLE_CLOUD_PROJECT, location: process.env.GOOGLE_CLOUD_LOCATION || 'us-central1' })
  : new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

load();
console.log(`[kb] ${loadKb()} knowledge chunks indexed`);

const app = express();
app.use(express.json());
app.use(express.static('public'));
app.get('/api/state', (_req, res) => res.json(snapshot()));
app.post('/api/reset', (_req, res) => {
  reset();
  approvals.clear();
  Object.assign(metrics, { calls: calls.size, resolvedByAi: 0, handoffs: 0, actions: 0, latencies: [], minutes: 0 });
  for (const k of Object.keys(aggregate)) aggregate[k] = k === 'turns' ? 0 : {};
  for (const c of calls.values()) { c.transcript = []; c.analysis = []; c.handoff = null; }
  broadcastSup();
  res.json({ ok: true });
});
app.get('/healthz', (_req, res) => res.send('ok'));

const server = http.createServer(app);
const callWss = new WebSocketServer({ noServer: true });
const supWss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, sock, head) => {
  const { pathname } = new URL(req.url, 'http://x');
  const target = pathname === '/ws/call' ? callWss : pathname === '/ws/supervisor' ? supWss : null;
  if (!target) return sock.destroy();
  target.handleUpgrade(req, sock, head, (ws) => target.emit('connection', ws, req));
});

/** @type {Map<string, any>} */
const calls = new Map();
const approvals = new Map(); // id -> approval
const supervisors = new Set();

const metrics = { calls: 0, resolvedByAi: 0, handoffs: 0, actions: 0, latencies: [], minutes: 0 };

function snapshot() {
  const d = db();
  const lat = metrics.latencies;
  const avgLatency = lat.length ? Math.round(lat.reduce((a, b) => a + b, 0) / lat.length) : null;
  const p50 = lat.length ? [...lat].sort((a, b) => a - b)[Math.floor(lat.length / 2)] : null;
  const aiCost = Number(process.env.AI_COST_PER_MIN_INR || 2);
  const humanCost = Number(process.env.HUMAN_COST_PER_CALL_INR || 45);
  const finished = metrics.resolvedByAi + metrics.handoffs;
  return {
    calls: [...calls.values()].map((c) => ({ id: c.id, startedAt: c.startedAt, mode: c.mode, customer: c.ctx.customer || null, transcript: c.transcript.slice(-40), analysis: c.analysis.slice(-1)[0] || null, handoff: c.handoff || null })),
    approvals: [...approvals.values()].filter((a) => a.status === 'pending'),
    ledger: d.ledger.slice(0, 30),
    insights: aggregate,
    metrics: {
      ...metrics, latencies: undefined, avgLatency, p50Latency: p50, samples: lat.length,
      fcr: finished ? Math.round((metrics.resolvedByAi / finished) * 100) : null,
      aiCostPerCall: metrics.calls ? +((metrics.minutes * aiCost) / metrics.calls).toFixed(2) : null,
      humanCostPerCall: humanCost,
    },
  };
}
let supTimer;
function broadcastSup() {
  clearTimeout(supTimer);
  supTimer = setTimeout(() => {
    const msg = JSON.stringify({ type: 'state', state: snapshot() });
    for (const s of supervisors) if (s.readyState === 1) s.send(msg);
  }, 80);
}

// ---------------------------------------------------------------- supervisor console
supWss.on('connection', (ws) => {
  supervisors.add(ws);
  ws.send(JSON.stringify({ type: 'state', state: snapshot() }));
  ws.on('close', () => supervisors.delete(ws));
  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.type === 'decide') decideApproval(m.id, m.approve, m.note);
    if (m.type === 'whisper') {
      const c = calls.get(m.callId);
      if (c) { c.sendText(`[SUPERVISOR] ${m.text}`); c.push('supervisor', `(whisper) ${m.text}`); }
    }
    if (m.type === 'takeover') takeover(m.callId);
    if (m.type === 'human_say') {
      const c = calls.get(m.callId);
      if (c && c.mode === 'human') { c.push('human', m.text); c.emit({ type: 'human_say', text: m.text }); }
    }
  });
});

function decideApproval(id, approve, note = '') {
  const a = approvals.get(id);
  if (!a || a.status !== 'pending') return;
  a.status = approve ? 'approved' : 'rejected';
  const r = db().refunds.find((x) => x.id === a.refundId);
  if (r) { r.status = approve ? 'processed' : 'rejected'; r.approved_by = approve ? 'supervisor' : undefined; save(); }
  ledger({ action: approve ? 'REFUND_APPROVED' : 'REFUND_REJECTED', ref: a.refundId, order: a.order.id, detail: `Rs ${a.amount} by supervisor${note ? ` - ${note}` : ''}`, callId: a.callId });
  const c = calls.get(a.callId);
  if (c) {
    c.emit({ type: 'approval_result', id, approve, note });
    c.sendText(`[SUPERVISOR] Refund ${a.refundId} of Rs ${a.amount} on order ${a.order.id} is ${approve ? 'APPROVED and processed, credited in 3-5 working days (instant if wallet)' : 'NOT approved'}${note ? `. Note: ${note}` : ''}. Tell the customer now.`);
  }
  broadcastSup();
}

function takeover(callId) {
  const c = calls.get(callId);
  if (!c || c.mode === 'human') return;
  c.sendText('[SUPERVISOR] A human agent named Anjali is taking over this call now. Say ONE short sentence in the customer\'s language telling them Anjali is joining, then stay silent.');
  setTimeout(() => { c.mode = 'human'; c.emit({ type: 'mode', mode: 'human', agent: 'Anjali' }); broadcastSup(); }, 4000);
}

// ---------------------------------------------------------------- customer call
callWss.on('connection', async (ws) => {
  const id = newId('CALL');
  const call = {
    id, ws, startedAt: Date.now(), mode: 'ai', transcript: [], analysis: [], session: null,
    userBuf: '', agentBuf: '', actionDone: false, handoff: null,
    ctx: { callId: id, customer: null },
    emit: (o) => ws.readyState === 1 && ws.send(JSON.stringify(o)),
    push: (role, text) => { call.transcript.push({ role, text, at: Date.now() }); broadcastSup(); },
    sendText: (text) => call.session?.sendClientContent({ turns: [{ role: 'user', parts: [{ text }] }], turnComplete: true }),
  };
  call.ctx.requestApproval = (a) => {
    const ap = { id: newId('AP'), callId: id, status: 'pending', createdAt: Date.now(), ...a };
    approvals.set(ap.id, ap);
    call.emit({ type: 'approval_pending', approval: ap });
    broadcastSup();
  };
  call.ctx.requestHandoff = (h) => {
    call.handoff = { ...h, at: Date.now() };
    call.emit({ type: 'handoff', handoff: call.handoff });
    broadcastSup();
  };
  calls.set(id, call);
  metrics.calls++;
  call.emit({ type: 'status', status: 'connecting', callId: id, model: LIVE_MODEL });

  const finishTurn = () => {
    const u = call.userBuf.trim(); const a = call.agentBuf.trim();
    if (u) {
      call.push('customer', u);
      // Show grounding in the UI off the voice path (policies are already in the model's context).
      const hits = searchKb(u, 2).filter((h) => h.score >= 2.5);
      if (hits.length) call.emit({ type: 'tool', name: 'search_knowledge', args: { query: u.slice(0, 60) }, result: { results: hits }, ms: 0 });
    }
    if (a) call.push('agent', a);
    call.userBuf = ''; call.agentBuf = '';
    const turn = (call.turnNo = (call.turnNo || 0) + 1);
    call.emit({ type: 'turn_complete', turn });
    // Display native script (e.g. Malayalam) when the live transcript came back romanized.
    for (const [role, text] of [['customer', u], ['agent', a]]) {
      if (!text) continue;
      const lang = { Manglish: 'Malayalam', Tanglish: 'Tamil', Hinglish: 'Hindi' }[call.analysis.at(-1)?.language] || call.analysis.at(-1)?.language;
      toNativeScript(ai, text.replace(/ …\[interrupted\]$/, ''), lang && lang !== 'English' && lang !== 'Other' ? lang : undefined).then((fixed) => {
        if (!fixed || fixed === text) return;
        call.emit({ type: 'script', turn, role, text: fixed });
        const entry = [...call.transcript].reverse().find((t) => t.role === role && t.text === text);
        if (entry) { entry.text = fixed; broadcastSup(); }
      });
    }
    if (u) analyzeTurn(ai, u, a).then((res) => { if (res) { call.analysis.push(res); call.emit({ type: 'analysis', analysis: res }); broadcastSup(); } });
  };

  try {
    call.session = await ai.live.connect({
      model: LIVE_MODEL,
      config: {
        responseModalities: [Modality.AUDIO],
        systemInstruction: systemPrompt(new Date().toDateString()),
        tools: [{ functionDeclarations: toolDeclarations }],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: process.env.VOICE_NAME || 'Kore' } } },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        contextWindowCompression: { slidingWindow: {} },
        // Latency tuning: decide end-of-turn fast, and don't let background noise count as speech.
        realtimeInputConfig: { automaticActivityDetection: { startOfSpeechSensitivity: 'START_SENSITIVITY_LOW', endOfSpeechSensitivity: 'END_SENSITIVITY_HIGH', silenceDurationMs: 300, prefixPaddingMs: 100 } },
      },
      callbacks: {
        onopen: () => call.emit({ type: 'status', status: 'live' }),
        onerror: (e) => { console.error('[live] error', e?.message || e); call.emit({ type: 'error', message: e?.message || 'Live API error' }); },
        onclose: (e) => { call.emit({ type: 'status', status: 'closed', reason: e?.reason }); },
        onmessage: async (m) => {
          const sc = m.serverContent;
          if (sc) {
            if (sc.interrupted) { call.emit({ type: 'interrupted' }); if (call.agentBuf) { call.agentBuf += ' â€¦[interrupted]'; } }
            if (sc.inputTranscription?.text) { call.userBuf += sc.inputTranscription.text; call.emit({ type: 'transcript', role: 'customer', text: call.userBuf }); }
            if (sc.outputTranscription?.text) { call.agentBuf += sc.outputTranscription.text; call.emit({ type: 'transcript', role: 'agent', text: call.agentBuf }); }
            for (const p of sc.modelTurn?.parts || []) {
              if (p.inlineData?.data && call.mode === 'ai' && ws.readyState === 1) ws.send(Buffer.from(p.inlineData.data, 'base64'));
            }
            if (sc.turnComplete || sc.interrupted) finishTurn();
          }
          if (m.toolCall?.functionCalls?.length) {
            const responses = [];
            for (const fc of m.toolCall.functionCalls) {
              const t0 = performance.now();
              let result;
              try { result = await runTool(fc.name, fc.args, call.ctx); } catch (e) { result = { ok: false, error: e.message }; }
              const ms = Math.round(performance.now() - t0);
              if (fc.name !== 'search_knowledge' && fc.name !== 'lookup_customer' && fc.name !== 'get_order_status' && result?.ok) { call.actionDone = true; metrics.actions++; }
              call.emit({ type: 'tool', name: fc.name, args: fc.args, result, ms });
              call.push('tool', `${fc.name}(${JSON.stringify(fc.args)}) â†’ ${JSON.stringify(result).slice(0, 300)}`);
              responses.push({ id: fc.id, name: fc.name, response: { output: result } });
            }
            call.session.sendToolResponse({ functionResponses: responses });
          }
          if (m.goAway) call.emit({ type: 'status', status: 'goaway' });
        },
      },
    });
    call.sendText('[Call connected. Greet the customer now.]');
  } catch (e) {
    console.error('[live] connect failed', e);
    call.emit({ type: 'error', message: `Could not connect to Gemini Live: ${e.message}` });
    ws.close();
    return;
  }

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      if (call.mode === 'ai') call.session.sendRealtimeInput({ audio: { data: Buffer.from(data).toString('base64'), mimeType: 'audio/pcm;rate=16000' } });
      return;
    }
    let m; try { m = JSON.parse(data); } catch { return; }
    if (m.type === 'text' && m.text) call.sendText(m.text);
    if (m.type === 'latency' && m.ms > 0 && m.ms < 10000) { metrics.latencies.push(m.ms); broadcastSup(); }
  });

  ws.on('close', () => {
    try { call.session?.close(); } catch {}
    metrics.minutes += (Date.now() - call.startedAt) / 60000;
    if (call.handoff || call.mode === 'human') metrics.handoffs++; else if (call.actionDone) metrics.resolvedByAi++;
    calls.delete(id);
    broadcastSup();
  });
});

server.listen(PORT, () => {
  console.log(`Saathi running:  customer  http://localhost:${PORT}/`);
  console.log(`                 supervisor http://localhost:${PORT}/supervisor.html`);
  console.log(`Model: ${LIVE_MODEL} via ${useVertex ? 'Vertex AI' : 'Gemini API'}`);
  if (!useVertex && !process.env.GEMINI_API_KEY) console.warn('!! GEMINI_API_KEY not set - copy .env.example to .env');
});
