# Saathi — a real-time vernacular voice agent for Bharat's e-commerce customers

**Built on the Gemini Live API (native audio, voice-to-voice).** Saathi answers customer calls for an Indian marketplace in Hinglish, Tanglish and other Indic languages. It looks up real orders, grounds policy answers in company knowledge, and **carries out backend actions** (returns, refunds, delivery rescheduling, tickets). A **human supervisor stays in control** of money and judgment calls.

---

## 1. Submission framing

| | |
|---|---|
| **Target user & setting** | Customers in Tier-2/3 towns (Indore, Madurai, Gorakhpur) phoning or using the app's voice button. They are often on a busy street, in a market or on a two-wheeler, and they code-switch mid-sentence. **Frontline supervisors** in the contact centre use the console to approve, whisper and take over calls. |
| **Operational friction** | (1) Language gap: English/Hindi IVRs fail Tamil, Bhojpuri and Hinglish speakers, so calls get repeated. (2) Wait times: "Where is my order", returns and refunds are about 60–70% of volume and are routine, yet they queue behind complex calls. (3) Cost per call: a human call costs ₹40–60 fully loaded. (4) Repeat contacts happen because the IVR can't *do* anything. |
| **Action execution path** | Speech → Gemini Live (native audio: understands code-switched speech and intent, handles barge-in) → function call → **server-side tool** → `search_knowledge` (policy RAG) and order/CRM lookup → action tool (`create_return_request`, `issue_refund`, `reschedule_delivery`, `raise_ticket`) → written to the ledger in `data/db.json` → result back to the model → spoken confirmation with a reference number. Refunds above ₹1,000 → **supervisor approval queue** → decision is injected into the live session → the agent tells the customer. |
| **Human oversight** | Hard-coded policy guardrails (not just prompts): refund limits, second refunds and safety cases always route to a human. The supervisor can **approve/reject**, **whisper** instructions to the AI mid-call, or **take over**. The AI hands the human a full summary so the customer never repeats themselves. |
| **Commercial viability** | See §4. Every call is metered on the supervisor console (latency, first-contact resolution, actions, AI cost/call, saving/call). |

## 2. Architecture

```
 Browser / app / telephony gateway                Node server (Cloud Run)                    Google Cloud
 ┌──────────────────────────┐  PCM16 16k  ┌──────────────────────────────┐  Live API  ┌───────────────────────┐
 │ mic → AudioWorklet       │────────────▶│ /ws/call  session proxy      │◀──────────▶│ Gemini native-audio   │
 │ (+ optional noise inject)│◀────────────│  · tool executor             │            │ Live model (Vertex)   │
 │ 24k playback, barge-in   │  PCM16 24k  │  · approval & handoff broker │            └───────────────────────┘
 │ latency meter            │  + events   │  · async insights ──────────────────────▶ gemini-2.5-flash (JSON)
 └──────────────────────────┘             │  · KB retrieval (kb/*.md)    │
 ┌──────────────────────────┐ /ws/super.  │  · mock OMS/CRM/ledger       │
 │ Supervisor console       │◀───────────▶│    data/db.json              │
 └──────────────────────────┘             └──────────────────────────────┘
```

* **Sub-second voice path.** Audio goes over a WebSocket straight into the Live API. Analytics (sentiment, intent, themes) runs **asynchronously** on a text model, so it never adds latency to the voice path.
* **Interruptions.** The Live API's server VAD sends `interrupted`. The client stops playback immediately and also does local barge-in detection for an instant cut.
* **Noise.** The browser applies noise suppression and echo cancellation. A *noise injector* mixes street, market or fan noise into the stream that is **sent to the model**, so judges can watch the agent hold up in noise live.
* **Grounding.** Every policy answer has to come from `search_knowledge`. The tool panel shows which policy section the answer came from.
* **Channel readiness.** The same `/ws/call` protocol (raw PCM16) can sit behind a telephony bridge (Exotel/Twilio media streams, 8k→16k resample) or a mobile app.

## 3. Live demo (Google Cloud Run, Mumbai)

* Customer: https://saathi-onqnwhcsbq-el.a.run.app
* Supervisor: https://saathi-onqnwhcsbq-el.a.run.app/supervisor.html

Redeploy with `.\deploy.ps1 -Project support-voice-agent`.

## 3b. Run it locally

```powershell
copy .env.example .env   # add GEMINI_API_KEY, or set the Vertex AI variables
npm install
npm test                 # offline test of KB + all backend actions (no key needed)
npm start
```
Open **http://localhost:8080** (customer) and **http://localhost:8080/supervisor.html** (supervisor) side by side. Use Chrome and **headphones**.

Deploy to Google Cloud: see the command at the top of the `Dockerfile` (Cloud Run with session affinity).

## 4. Unit economics (put your own numbers in `.env`)

| | Human-only | With Saathi |
|---|---|---|
| Cost per call | ₹45 (assumption: agent salary + overheads, ~4 min AHT) | AI ≈ ₹2/min × ~2.5 min ≈ ₹5, plus a share of escalations |
| Share resolved without a human | 0% | target 65–75% of routine intents |
| Blended cost / call (70% FCR) | ₹45 | ₹5 + 0.3 × ₹45 ≈ **₹18.5 (−59%)** |
| Languages covered 24×7 | 2–3 (staffing-bound) | every language the model supports, with no extra staffing |
| Wait time | minutes at peak | 0 (scales with concurrency) |

For 1M calls a month that is roughly **₹2.6 Cr/month** saved under these assumptions. Upside comes on top: fewer repeat contacts, COD-refusal recovery from rescheduling instead of RTO (₹80–150 per avoided return-to-origin), and insights. *These rates are placeholders. Check them against current Gemini Live pricing and your real costs before you submit.* The console computes them live from actual calls.

## 5. Three-minute demo script (covers every required element)

1. **Greeting + Hinglish + grounding + action.** "Hi, mera pressure cooker toota hua aaya hai, order BB1042." → the agent looks up the order, cites the damaged-item policy and offers a return. Say "haan, refund chahiye". It calls `create_return_request` (pickup booked, reference spoken), then `issue_refund` ₹1,899 → **pending supervisor**.
2. **Human oversight.** On the supervisor console, approve with the note "goodwill, Gold customer". The agent tells the customer right away, in Hinglish.
3. **Interruption.** While the agent explains the refund timeline, cut in: "Wait wait, UPI mein aayega na?" The agent stops (interruption counter goes up) and answers that question.
4. **Tanglish + noise.** Set noise to *Crowded market* at 60%. "Enga order BB2210 eppo varum? Naalaiku evening deliver pannunga." → `reschedule_delivery` with a confirmation.
5. **Safety handoff.** "Fan se current lag raha hai!" → safety instructions, a P1 ticket and `handoff_to_human`. The supervisor sees a red handoff banner with a summary, clicks **Take over** and replies as Anjali.
6. Show the **latency** panel (last/avg ms), the **ledger** of real writes, and **insights** (themes, language mix, sentiment).

Test data: phones `9876543210` (Priya, Indore), `9840012345` (Karthik, Madurai), `9123456780` (Ramesh, Gorakhpur); orders `BB1042`, `BB1077`, `BB2210`, `BB3301`. Reset with the button on the console.

## 6. Bonus: insights
Each customer turn is tagged with language, intent, sentiment, entities and a **recurring theme** (e.g. "damaged cooker on arrival"), plus a coaching tip for human agents. Aggregates feed product/logistics teams (which courier, which SKU, which town) and FAQ/content generation.

## 7. Files
`server.js` (Live session proxy, tool loop, approvals, takeover, metrics) · `src/tools.js` (function declarations + executors) · `src/kb.js` + `kb/*.md` (knowledge) · `src/db.js` (mock OMS/ledger) · `src/insights.js` · `src/prompt.js` · `public/` (call UI, supervisor console).

## 8. Production roadmap
Vertex AI Search for the KB · Exotel/Twilio SIP bridge · Firestore for the ledger · PII redaction in transcripts · per-tenant policy configs · A/B voice personas · DPDP-compliant consent prompt at call start.
