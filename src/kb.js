// Organizational knowledge base + lightweight retrieval (BM25-style) with Hinglish/Tanglish synonym expansion.
// Swap for Vertex AI Search / RAG Engine in production; the tool contract stays the same.
import fs from 'fs';
import path from 'path';

const KB_DIR = path.resolve('kb');

const SYNONYMS = {
  wapas: 'return', vapas: 'return', lautana: 'return', return: 'return', exchange: 'exchange', badalna: 'exchange', maathanum: 'exchange',
  paisa: 'refund', paise: 'refund', refund: 'refund', kaasu: 'refund', panam: 'refund',
  kab: 'delivery', delivery: 'delivery', aayega: 'delivery', varum: 'delivery', pahunchega: 'delivery', late: 'delay', der: 'delay', delay: 'delay',
  toota: 'damaged', tuta: 'damaged', kharab: 'defective', damage: 'damaged', damaged: 'damaged', broken: 'damaged', udanchu: 'damaged',
  cod: 'cod', cash: 'cod', nakad: 'cod', warranty: 'warranty', guarantee: 'warranty', cancel: 'cancel', radd: 'cancel',
  galat: 'wrong', wrong: 'wrong', thappu: 'wrong', size: 'size', fit: 'size',
};

const tokenize = (t) => t.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w.length > 1)
  .flatMap((w) => (SYNONYMS[w] && SYNONYMS[w] !== w ? [w, SYNONYMS[w]] : [w]));

let chunks = [];
let df = new Map();

export function loadKb() {
  chunks = [];
  for (const file of fs.readdirSync(KB_DIR).filter((f) => f.endsWith('.md'))) {
    const text = fs.readFileSync(path.join(KB_DIR, file), 'utf8');
    const title = (text.match(/^#\s+(.+)$/m) || [, file])[1];
    for (const section of text.split(/\n(?=##\s)/)) {
      const heading = (section.match(/^##\s+(.+)$/m) || [, title])[1];
      const body = section.replace(/^#.*$/gm, '').trim();
      if (body) chunks.push({ id: `${file}#${heading}`, source: file, title: `${title} > ${heading}`, text: body, tokens: tokenize(`${heading} ${body}`) });
    }
  }
  df = new Map();
  for (const c of chunks) for (const t of new Set(c.tokens)) df.set(t, (df.get(t) || 0) + 1);
  return chunks.length;
}

export function kbText() {
  if (!chunks.length) loadKb();
  return chunks.map((c) => `## ${c.title}\n${c.text}`).join('\n\n');
}

export function searchKb(query, k = 3) {
  if (!chunks.length) loadKb();
  const q = tokenize(query);
  const N = chunks.length;
  const avg = chunks.reduce((s, c) => s + c.tokens.length, 0) / N;
  const scored = chunks.map((c) => {
    let score = 0;
    for (const t of q) {
      const tf = c.tokens.filter((x) => x === t).length;
      if (!tf) continue;
      const idf = Math.log(1 + (N - (df.get(t) || 0) + 0.5) / ((df.get(t) || 0) + 0.5));
      score += idf * ((tf * 2.2) / (tf + 1.2 * (0.25 + 0.75 * (c.tokens.length / avg))));
    }
    return { ...c, score };
  });
  return scored.filter((c) => c.score > 0).sort((a, b) => b.score - a.score).slice(0, k)
    .map(({ id, title, text, score }) => ({ id, title, text, score: +score.toFixed(2) }));
}
