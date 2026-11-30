// Off-the-voice-path analytics: per-turn intent/sentiment/language + aggregate themes (bonus extension).
// Runs asynchronously on a text model so it never adds latency to the voice conversation.
export const aggregate = { turns: 0, languages: {}, intents: {}, sentiments: {}, themes: {} };

const bump = (obj, k) => { if (k) obj[k] = (obj[k] || 0) + 1; };

// Live transcription of some models returns Indic speech in Latin letters. Rewrite pure-Indic lines into
// native script for display (off the voice path). Code-mixed lines (Hinglish/Tanglish/Manglish) stay as-is.
export async function toNativeScript(ai, text, langHint) {
  if (!text || !/[a-z]/i.test(text) || /[ऀ-෿]/.test(text)) return text;
  const prompt = `This is a speech transcript from an Indian customer-care call, possibly romanized:
"${text}"
${langHint ? `The conversation language is ${langHint}; romanized Indian words are most likely ${langHint}.` : ''}
Convert EVERY sentence, not just the first.
Rewrite every Indian-language word (Malayalam, Tamil, Hindi, Telugu, Kannada, Bengali, Marathi, Gujarati, Punjabi...) in that language's native script (e.g. Malayalam -> മലയാളം, Tamil -> தமிழ், Hindi -> देवनागरी). Romanized text with diacritics like ā, ḷ, ŭ, ṃ is Indian-language text too.
Keep English words (order, refund, delivery, sorry, OK...) and IDs like BB1042 in English letters, exactly where they are.
If the text is entirely English, return it unchanged.
Return JSON: {"text": string}`;
  for (const model of [...new Set([process.env.ANALYTICS_MODEL, 'gemini-3.5-flash-lite', 'gemini-flash-lite-latest'].filter(Boolean))]) {
    try {
      const res = await ai.models.generateContent({ model, contents: prompt, config: { responseMimeType: 'application/json' } });
      return JSON.parse(res.text).text || text;
    } catch (e) { console.warn(`[script] ${model} failed: ${e.message.slice(0, 100)}`); }
  }
  return text;
}

export async function analyzeTurn(ai, customerText, agentText) {
  if (!customerText || customerText.trim().length < 3) return null;
  const prompt = `Analyse this customer-care voice turn from India. Customer said: "${customerText}". Agent replied: "${agentText}".
Return JSON: {"language": one of ["Hindi","English","Hinglish","Tamil","Tanglish","Manglish","Telugu","Kannada","Malayalam","Bengali","Marathi","Gujarati","Other"],
"intent": short snake_case like order_status|return_request|refund|reschedule|complaint|warranty|safety|human_request|greeting|other,
"sentiment": one of ["positive","neutral","frustrated","angry","distressed"],
"sentiment_score": number -1..1, "entities": {"order_id": string|null, "phone": string|null, "product": string|null, "place": string|null},
"theme": a 2-5 word recurring-issue label in English, e.g. "late delivery tier-2", "damaged cooker on arrival",
"agent_tip": one short coaching tip for a human agent handling this, in English}`;
  // Fast, cheap models first; fall back if one is overloaded (503) or unavailable.
  const models = [...new Set([process.env.ANALYTICS_MODEL, 'gemini-3.5-flash-lite', 'gemini-flash-lite-latest', 'gemini-3.8-flash'].filter(Boolean))];
  for (const model of models) {
    try {
      const res = await ai.models.generateContent({ model, contents: prompt, config: { responseMimeType: 'application/json' } });
      const a = JSON.parse(res.text);
      aggregate.turns++;
      bump(aggregate.languages, a.language); bump(aggregate.intents, a.intent); bump(aggregate.sentiments, a.sentiment);
      if (a.intent !== 'greeting') bump(aggregate.themes, a.theme);
      return a;
    } catch (e) {
      console.warn(`[insights] ${model} failed: ${e.message.slice(0, 120)}`);
    }
  }
  return null;
}
