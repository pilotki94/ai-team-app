// AI팀: Claude, Gemini, ChatGPT를 한 화면에서 부르는 앱.
// 서버 없이 이 기기에서 각 AI 회사로 바로 요청을 보낸다. 키는 이 기기에만 저장된다.
import Anthropic from './vendor/anthropic.mjs';

const $ = id => document.getElementById(id);
const AI = {
  claude: { name: 'Claude', color: 'var(--claude)' },
  gemini: { name: 'Gemini', color: 'var(--gemini)' },
  gpt: { name: 'ChatGPT', color: 'var(--gpt)' },
  image: { name: 'ChatGPT 그림', color: 'var(--img)' },
  team: { name: 'AI팀', color: 'var(--accent)' },
  talk: { name: 'Claude', color: 'var(--claude)' },
};
const MODES = [
  ['talk', '대화'], ['claude', 'Claude 혼자'], ['team', '팀으로 나눠서'], ['gemini', 'Gemini'], ['gpt', 'ChatGPT'], ['image', '그림'],
];
const SMALL_CLAUDE = 'claude-haiku-5-5'; // 프로젝트 고르기·노트 정리 같은 작은 일
const DEFAULTS = { mClaude: 'claude-opus-5-5', mGemini: 'gemini-3.8-flash', mGpt: 'gpt-6-luna', mImg: 'gpt-image-2.6-flare', wClaude: false, autoSend: false, aiMic: true, vocab: '' };
// 받아쓰기가 잘 알아듣도록 주는 기본 용어 (설정에서 더 넣을 수 있다)
const BASE_VOCAB = 'FCOM, QRH, FCTM, MEL, Non-normal, Fuel pump, Main fuel pump, Electric fuel pump, Boost pump, Crossfeed, APU, Bleed, Pack, Hydraulic, Engine fire, Checklist, Captain, First Officer, B737, B777, A320, A330, 퓨얼 펌프, 크로스피드, 체크리스트, 비정상 절차, 자산관리, 매매 프로그램, Claude, Gemini, ChatGPT';

// ---------- 저장 ----------
const LS = 'aiteam.settings';
let S = { ...DEFAULTS };
try { Object.assign(S, JSON.parse(localStorage.getItem(LS) || '{}')); } catch {}
const saveSettings = () => { try { localStorage.setItem(LS, JSON.stringify(S)); } catch {} };

const idb = (() => {
  let p;
  const open = () => p ??= new Promise((ok, no) => {
    const r = indexedDB.open('aiteam', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
  });
  const tx = async (mode, fn) => { const db = await open(); return new Promise((ok, no) => { const t = db.transaction('kv', mode); const q = fn(t.objectStore('kv')); t.oncomplete = () => ok(q?.result); t.onerror = () => no(t.error); }); };
  return { get: k => tx('readonly', s => s.get(k)), set: (k, v) => tx('readwrite', s => s.put(v, k)), del: k => tx('readwrite', s => s.delete(k)) };
})();

let D = { chats: [], projects: [], cur: null, mode: 'talk' };
let saveT;
const persist = () => { clearTimeout(saveT); saveT = setTimeout(() => idb.set('data', D).catch(() => {}), 300); };
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
const curChat = () => D.chats.find(c => c.id === D.cur);
const projOf = c => D.projects.find(p => p.id === c?.projectId);

// ---------- 첨부 자료 ----------
// 자료(PDF·그림·글 파일)는 이 기기의 저장소에 두고, 보낼 때마다 AI에게 함께 보낸다.
// 대화가 프로젝트에 속하면 프로젝트에도 붙어서, 그 프로젝트의 다른 대화에서도 쓰인다.
const MAX_TOTAL = 150 * 1024 * 1024; // 이 기기에 둘 수 있는 자료의 합
const MAX_SEND = 24 * 1024 * 1024;  // 한 번에 AI에게 보낼 수 있는 크기 (AI 회사 요청 한도 안쪽)
// 큰 PDF(FCOM 전체 같은 것)는 통째로 보내지 않는다. 쪽마다 글자를 뽑아 두었다가,
// 질문과 관련된 쪽만 골라 작은 PDF로 만들어 보낸다 (그림·도표도 그대로 들어간다).
const BIG_PDF_BYTES = 15 * 1024 * 1024, BIG_PDF_PAGES = 80, SEND_PAGES = 30;
let pdfjs, pdflib;
const loadPdfjs = async () => { if (!pdfjs) { pdfjs = await import('./vendor/pdf.min.mjs'); pdfjs.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdf.worker.min.mjs', location.href).href; } return pdfjs; };
const loadPdflib = async () => pdflib ??= await import('./vendor/pdf-lib.esm.min.js');
async function indexPdf(buf, name) {
  const lib = await loadPdfjs();
  const doc = await lib.getDocument({ data: buf.slice(0) }).promise;
  const pages = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const tc = await (await doc.getPage(i)).getTextContent();
    pages.push(tc.items.map(t => t.str).join(' ').replace(/\s+/g, ' ').trim());
    if (i % 20 === 0 || i === doc.numPages) tell(`"${name}" 읽는 중… ${i}/${doc.numPages}쪽`);
  }
  await (doc.destroy?.() ?? doc.loadingTask?.destroy?.());
  return pages;
}
// 질문과 관련된 쪽 고르기: 찾을 말(영어 매뉴얼 용어 포함)을 정하고, 드문 말일수록 점수를 높게 준다.
async function searchTerms(q) {
  const base = q.toLowerCase().match(/[a-z0-9][a-z0-9\-\/]{1,}|[가-힣]{2,}/g) || [];
  if (!S.kClaude) return base;
  try {
    const r = await callClaude({ model: SMALL_CLAUDE, effort: 'low', schema: { type: 'object', additionalProperties: false, required: ['terms'], properties: { terms: { type: 'array', items: { type: 'string' } } } },
      messages: [{ role: 'user', content: `아래 질문의 답이 들어 있을 매뉴얼(영어로 된 항공기 FCOM·QRH일 수 있음) 쪽을 글자 검색으로 찾으려고 해. 검색어 8~20개를 줘: 매뉴얼에 실제로 쓰일 영어 용어와 약어(예: FUEL PUMP, LOW PRESSURE, CROSSFEED), 그리고 한국어 핵심어. 너무 흔한 말(the, system, 사용)은 빼.\n\n질문: 「${q.slice(0, 1500)}」` }] });
    return [...new Set([...r.terms.map(t => t.toLowerCase().trim()).filter(Boolean), ...base])];
  } catch { return base; }
}
function pickPages(pages, terms, max = SEND_PAGES) {
  const low = pages.map(p => p.toLowerCase()), N = pages.length;
  const score = new Array(N).fill(0);
  for (const t of terms) {
    const hits = low.map(p => { let n = 0, i = 0; while ((i = p.indexOf(t, i)) !== -1 && n < 8) { n++; i += t.length; } return n; });
    const df = hits.filter(Boolean).length; if (!df || df > N * 0.6) continue;
    const w = Math.log(N / df) + 1 + (t.includes(' ') ? 1 : 0);
    hits.forEach((n, i) => { if (n) score[i] += Math.min(n, 5) * w; });
  }
  const top = score.map((v, i) => [v, i]).filter(x => x[0] > 0).sort((a, b) => b[0] - a[0]);
  const set = new Set();
  for (const [, i] of top.slice(0, Math.ceil(max * 0.7))) set.add(i);
  for (const [, i] of top.slice(0, 8)) if (set.size < max && i + 1 < N) set.add(i + 1); // 절차는 다음 쪽으로 이어지는 일이 많다
  for (const [, i] of top) { if (set.size >= max) break; set.add(i); }
  return [...set].sort((a, b) => a - b);
}
const ranges = idx => { const out = []; for (const i of idx) { const p = i + 1, l = out.at(-1); if (l && l[1] === p - 1) l[1] = p; else out.push([p, p]); } return out.map(([a, b]) => a === b ? `${a}` : `${a}-${b}`).join(', '); };
async function slicePdf(blob, idx) {
  const { PDFDocument } = await loadPdflib();
  const src = await PDFDocument.load(await blob.arrayBuffer(), { ignoreEncryption: true });
  const out = await PDFDocument.create();
  (await out.copyPages(src, idx)).forEach(p => out.addPage(p));
  return out.saveAsBase64();
}
const mb = n => (n / 1048576).toFixed(1) + 'MB';
const kindOf = f => f.type === 'application/pdf' || /\.pdf$/i.test(f.name) ? 'pdf' : /^image\/(png|jpeg|webp|gif)$/.test(f.type) ? 'image' : 'text';
const b64 = f => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1]); r.onerror = () => no(r.error); r.readAsDataURL(f); });
let pending = []; // 입력창 위에 붙였지만 아직 보내지 않은 자료
const byId = a => [...new Map(a.map(f => [f.id, f])).values()];
const filesFor = chat => byId([...(projOf(chat)?.files || []), ...(chat?.files || [])]);
const sizeOf = a => a.reduce((n, f) => n + f.size, 0);
const tell = t => { $('hint').textContent = t; };
async function addFiles(list) {
  for (const f of list) {
    const used = sizeOf(filesFor(curChat())) + sizeOf(pending);
    if (used + f.size > MAX_TOTAL) { tell(`"${f.name}"(${mb(f.size)})은 너무 커요. 자료는 합쳐서 150MB까지예요.`); continue; }
    const kind = kindOf(f);
    try {
      const id = uid();
      if (kind === 'pdf') {
        tell(`"${f.name}" 읽는 중…`);
        const buf = await f.arrayBuffer();
        const pages = await indexPdf(buf, f.name);
        if (f.size > BIG_PDF_BYTES || pages.length > BIG_PDF_PAGES) {
          await idb.set('file:' + id, new Blob([buf], { type: 'application/pdf' }));
          await idb.set('idx:' + id, pages);
          const blank = pages.filter(p => p.length < 20).length > pages.length * 0.5;
          pending.push({ id, name: f.name, kind, mime: 'application/pdf', size: f.size, big: true, pages: pages.length });
          tell(blank ? `"${f.name}"은 글자가 거의 없는 스캔본이라 관련 쪽 찾기가 잘 안 될 수 있어요.` : `"${f.name}" ${pages.length}쪽 준비 끝. 질문할 때마다 관련 쪽만 골라 보내요.`);
          continue;
        }
        if (f.size > MAX_SEND - sizeOf([...filesFor(curChat()), ...pending].filter(x => !x.big))) { tell('작은 자료들은 합쳐서 24MB까지예요.'); continue; }
        await idb.set('file:' + id, await b64(f));
      } else await idb.set('file:' + id, kind === 'text' ? await f.text() : await b64(f));
      pending.push({ id, name: f.name, kind, mime: kind === 'pdf' ? 'application/pdf' : kind === 'image' ? f.type : 'text/plain', size: f.size });
      tell(`"${f.name}" 붙였어요.`);
    } catch (e) { tell(`"${f.name}"을 읽지 못했어요. (${String(e.message || e).slice(0, 60)})`); }
  }
  renderFiles(); grow();
}
async function removeFile(id) {
  pending = pending.filter(f => f.id !== id);
  const chat = curChat(), p = projOf(chat);
  if (chat?.files) chat.files = chat.files.filter(f => f.id !== id);
  if (p?.files) p.files = p.files.filter(f => f.id !== id);
  idb.del('file:' + id).catch(() => {}); idb.del('idx:' + id).catch(() => {});
  renderFiles(); persist();
}
async function loadFiles(metas, question = '') {
  const out = [];
  const bigs = metas.filter(m => m.big);
  const terms = bigs.length ? await searchTerms(question) : [];
  for (const m of metas) {
    const data = await idb.get('file:' + m.id).catch(() => null); if (!data) continue;
    if (!m.big) { out.push({ ...m, data }); continue; }
    const pages = await idb.get('idx:' + m.id).catch(() => null) || [];
    let idx = pickPages(pages, terms, Math.max(8, Math.floor(SEND_PAGES / bigs.length)));
    if (!idx.length) idx = [...Array(Math.min(10, pages.length)).keys()]; // 못 찾으면 앞쪽(목차)을 보낸다
    let b = await slicePdf(data, idx);
    while (b.length * 0.75 > MAX_SEND / bigs.length && idx.length > 4) { idx = idx.slice(0, Math.floor(idx.length * 0.7)); b = await slicePdf(data, idx); }
    out.push({ ...m, data: b, used: ranges(idx), note: `"${m.name}"(전체 ${m.pages}쪽)에서 질문과 관련된 쪽만 골라 보냈어. 보낸 순서대로 원본 쪽 번호는 ${idx.map(i => i + 1).join(', ')}이야. 쪽 번호를 밝힐 때는 원본 쪽 번호로 말해. 필요한 내용이 안 보이면 다른 쪽에 있을 수 있다고 알려 줘.` });
  }
  return out;
}
const usedNote = files => files.filter(f => f.used).map(f => `📚 ${f.name}: 원본 ${f.used}쪽을 보냈어요`).join('\n');
// 첫 질문에 자료를 붙인다. 회사마다 붙이는 모양이 다르다.
function withFiles(who, messages, files) {
  if (!files?.length || !messages.length) return messages;
  let [first, ...rest] = messages;
  const notes = files.filter(f => f.note).map(f => '[자료 안내] ' + f.note).join('\n');
  if (notes) first = { ...first, content: notes + '\n\n' + first.content };
  let parts;
  if (who === 'claude') {
    parts = files.map(f => f.kind === 'pdf' ? { type: 'document', title: f.name, source: { type: 'base64', media_type: 'application/pdf', data: f.data } }
      : f.kind === 'image' ? { type: 'image', source: { type: 'base64', media_type: f.mime, data: f.data } }
      : { type: 'document', title: f.name, source: { type: 'text', media_type: 'text/plain', data: f.data } });
    parts.at(-1).cache_control = { type: 'ephemeral' }; // 같은 자료를 다시 보낼 때 값이 싸진다
    parts.push({ type: 'text', text: first.content });
  } else if (who === 'gemini') {
    parts = files.map(f => f.kind === 'text' ? { text: `[자료: ${f.name}]\n${f.data}` } : { inline_data: { mime_type: f.mime, data: f.data } });
    parts.push({ text: first.content });
  } else {
    parts = files.map(f => f.kind === 'pdf' ? { type: 'input_file', filename: f.name, file_data: 'data:application/pdf;base64,' + f.data }
      : f.kind === 'image' ? { type: 'input_image', image_url: `data:${f.mime};base64,${f.data}` }
      : { type: 'input_text', text: `[자료: ${f.name}]\n${f.data}` });
    parts.push({ type: 'input_text', text: first.content });
  }
  return [{ role: 'user', content: parts }, ...rest];
}

// ---------- AI 호출 ----------
let claudeClient, claudeKey;
const claude = () => {
  if (!S.kClaude) throw new Error('설정에서 Claude API 키를 넣어 주세요.');
  if (claudeKey !== S.kClaude) { claudeClient = new Anthropic({ apiKey: S.kClaude, dangerouslyAllowBrowser: true }); claudeKey = S.kClaude; }
  return claudeClient;
};

async function callClaude({ system, messages, search = false, schema = null, effort = 'medium', model = S.mClaude, files, signal }) {
  const c = claude();
  const isSmall = model === SMALL_CLAUDE;
  const params = {
    model, max_tokens: schema ? 4000 : 16000, system, messages: withFiles('claude', messages, files),
    output_config: { effort, ...(schema ? { format: { type: 'json_schema', schema } } : {}) },
    ...(search && !schema ? { tools: [{ type: 'web_search_20260318', name: 'web_search', max_uses: 5 }] } : {}),
    // 안전 장치가 거절하면 서버가 다른 모델로 다시 시도한다 (Haiku에는 없음).
    ...(isSmall ? {} : { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }),
  };
  let res, sources = [];
  for (let i = 0; i < 4; i++) {
    res = await c.beta.messages.create(params, { signal });
    for (const b of res.content) {
      if (b.type === 'web_search_tool_result' && Array.isArray(b.content)) for (const r of b.content) if (r.url) sources.push({ url: r.url, title: r.title || r.url });
    }
    if (res.stop_reason !== 'pause_turn') break;
    params.messages = [...params.messages, { role: 'assistant', content: res.content }];
  }
  if (res.stop_reason === 'refusal') throw new Error('Claude가 이 요청에는 답하지 않았어요.');
  const text = res.content.filter(b => b.type === 'text').map(b => b.text).join('');
  if (schema) return JSON.parse(text);
  return { text, sources: dedupe(sources) };
}

async function callGemini({ system, messages, search = true, files, signal }) {
  if (!S.kGemini) throw new Error('설정에서 Gemini API 키를 넣어 주세요.');
  const body = {
    contents: withFiles('gemini', messages, files).map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: Array.isArray(m.content) ? m.content : [{ text: m.content }] })),
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    ...(search ? { tools: [{ google_search: {} }] } : {}),
  };
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(S.mGemini)}:generateContent`, {
    method: 'POST', signal, headers: { 'Content-Type': 'application/json', 'x-goog-api-key': S.kGemini }, body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  // 무료 키는 구글 검색 사용량이 먼저 바닥날 수 있어서, 검색 없이 한 번 더 시도한다.
  if (r.status === 429 && search) return callGemini({ system, messages, search: false, files, signal });
  if (!r.ok) throw new Error('Gemini 오류: ' + (j.error?.message || r.status));
  const cand = j.candidates?.[0];
  const text = (cand?.content?.parts || []).map(p => p.text || '').join('');
  const sources = (cand?.groundingMetadata?.groundingChunks || []).map(g => g.web).filter(Boolean).map(w => ({ url: w.uri, title: w.title || w.uri }));
  if (!text) throw new Error('Gemini가 빈 답을 보냈어요.');
  return { text, sources: dedupe(sources) };
}

async function openai(path, body, signal) {
  if (!S.kGpt) throw new Error('설정에서 OpenAI API 키를 넣어 주세요.');
  const r = await fetch('https://api.openai.com/v1/' + path, {
    method: body ? 'POST' : 'GET', signal, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + S.kGpt }, body: body && JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('ChatGPT 오류: ' + (j.error?.message || r.status));
  return j;
}
async function callGpt({ system, messages, files, signal }) {
  const j = await openai('responses', { model: S.mGpt, instructions: system, input: withFiles('gpt', messages, files).map(m => ({ role: m.role, content: m.content })) }, signal);
  const text = j.output_text || (j.output || []).flatMap(o => o.content || []).filter(c => c.type === 'output_text').map(c => c.text).join('');
  return { text, sources: [] };
}
async function genImage(prompt, signal) {
  let j;
  try { j = await openai('images/generations', { model: S.mImg, prompt, size: '1024x1024' }, signal); }
  catch (e) {
    // 그림 모델 이름이 바뀌었으면, 쓸 수 있는 그림 모델을 찾아 한 번 더 시도한다.
    if (!/model|not found|does not exist|invalid/i.test(e.message)) throw e;
    const ids = ((await openai('models', null, signal)).data || []).sort((a, b) => b.created - a.created).map(m => m.id).filter(i => /^(gpt|chatgpt)-image/.test(i));
    const pick = ids.find(i => /flare/.test(i)) || ids.find(i => !/mini/.test(i)) || ids[0];
    if (!pick || pick === S.mImg) throw e;
    S.mImg = pick; saveSettings();
    j = await openai('images/generations', { model: S.mImg, prompt, size: '1024x1024' }, signal);
  }
  const d = j.data?.[0];
  if (d?.b64_json) return 'data:image/png;base64,' + d.b64_json;
  if (d?.url) return d.url;
  throw new Error('그림을 받지 못했어요.');
}
// 자주 나는 오류를 쉬운 말로 바꾼다.
function friendly(msg) {
  const m = String(msg || '');
  if (/Gemini/.test(m) && /quota|RESOURCE_EXHAUSTED|429/i.test(m)) return 'Gemini 무료 사용량을 다 썼어요. 잠시 뒤(보통 1분~하루) 다시 되거나, 설정에서 더 가벼운 Gemini 모델(flash-lite)을 고르면 돼요.';
  if (/ChatGPT/.test(m) && /credits|quota|billing|insufficient/i.test(m)) return 'ChatGPT API 크레딧이 없어요. platform.openai.com의 Billing에서 결제 수단을 등록하고 크레딧을 충전해야 해요. (ChatGPT Plus 구독과는 별개예요.)';
  if (/credit balance|billing/i.test(m)) return 'Claude API 크레딧이 부족해요. platform.claude.com의 Billing에서 충전해 주세요.';
  if (/401|invalid.*key|API key not valid|authentication/i.test(m)) return '키가 올바르지 않아요. 설정에서 키를 다시 확인해 주세요. (' + m.slice(0, 80) + ')';
  if (/pages|too long|too large|exceed.*(token|context)|413|payload/i.test(m)) return '자료가 너무 길거나 커요. 필요한 챕터만 잘라서 다시 붙여 주세요. (' + m.slice(0, 80) + ')';
  if (/verif/i.test(m) && /ChatGPT/.test(m)) return 'OpenAI에서 조직 인증(Organization Verification)을 해야 그림 모델을 쓸 수 있어요. platform.openai.com의 Settings > Organization에서 할 수 있어요.';
  if (/model.*(not found|does not exist)|not_found/i.test(m)) return '모델 이름이 맞지 않아요. 설정에서 \'연결 시험 + 모델 불러오기\'를 눌러 주세요.';
  return m;
}
const dedupe = a => [...new Map(a.filter(s => /^https:\/\//.test(s.url)).map(s => [s.url, s])).values()].slice(0, 8);

// ---------- 역할 안내 ----------
const today = () => new Date().toLocaleDateString('ko-KR', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });
const baseSystem = (who, proj, files) => [
  `너는 Ki의 개인 앱 'AI팀'에서 일하는 ${who}야. 오늘은 ${today()}.`,
  '항상 한국어로, 쉽고 친절하게 답해. 결론부터 말하고, 코드가 필요하면 완성된 코드를 코드 블록으로 줘.',
  '이 앱에는 파일을 저장하거나 PC를 조작하는 기능이 없어. 코드는 Ki가 복사해서 쓸 수 있게 써 줘.',
  '매매·자산 프로그램이라면 실제 주문이 나가는 코드는 모의투자로 먼저 시험하라고 알려 줘.',
  '그림으로 보여 주면 이해가 쉬운 설명(장치의 작동 원리, 계통도, 흐름)에는 단순한 그림을 ```svg 코드 블록으로 넣어 줘. viewBox를 쓰고, 글자는 한국어, 색은 3~4가지만, 선과 상자 위주로 단순하게.',
  '내용이 여러 갈래면(예: 작동 원리 / 매뉴얼 설명 / 비정상 상황 대처) 각 갈래를 <details><summary>제목</summary> ... </details> 로 접어 두어 Ki가 골라서 펼쳐 보게 해. <summary> 줄 다음과 </details> 앞에는 빈 줄을 넣어.',
  '항공기 계통이나 절차를 설명할 때는 일반적인 지식이라는 점을 밝히고, 실제 운항에는 회사의 최신 FCOM·QRH를 따르라고 짧게 덧붙여. 절차 이름과 순서를 지어내지 마.',
  files?.length ? `\nKi가 자료를 첨부했어: ${files.map(f => '"' + f.name + '"').join(', ')}. 답은 이 자료를 가장 먼저 근거로 삼고, 근거가 된 곳을 (자료 이름, 쪽 번호 또는 절 제목)처럼 밝혀. 자료에 없는 내용을 덧붙일 때는 "자료에 없음 · 일반 지식"이라고 구분해. 자료와 일반 지식이 다르면 자료를 따르고 차이를 알려 줘. 자료에서 찾지 못했으면 지어내지 말고 못 찾았다고 말해.` : '',
  proj ? `\n지금 진행 중인 프로젝트: "${proj.name}"\n프로젝트 노트(지금까지의 결정과 진행 상황):\n${proj.notes || '(아직 없음)'}` : '',
].join('\n');

// 대화 모드: 사람과 이야기하듯 짧게 주고받는다. 큰 일이면 팀으로 나눌지 먼저 묻는다.
const TALK_RULE = '\n지금은 대화 모드야. Ki와 말로 주고받는 중이니 친구처럼 자연스럽게, 보통 2~5문장으로 짧게 답하고 필요하면 되물어. 답은 소리로도 읽히니 표나 긴 목록은 피해. 그림이나 접는 섹션이 꼭 필요한 설명이면 넣어도 돼(읽을 때는 건너뛰어).\n' +
  'Ki의 요청이 여러 단계 조사·비교·긴 코딩·문서 작성처럼 큰 일이면, 답 끝에 "이건 팀으로 나눠서 해 볼까요?"라고 묻고 맨 마지막 줄에 [[TEAM]] 이라고만 써. 작은 일이면 [[TEAM]]을 쓰지 마.';
const YES = /^(응|어|네|예|그래|좋아|오케이|ok|okay|해\s*줘|해\s*봐|그렇게|진행|부탁|팀으로)/i;
const GO = /^(진행|시작|그대로|좋아\s*진행|실행|오케이\s*진행)/i;
const history = (chat, n = 20) => chat.msgs.slice(-n).filter(m => m.text).map(m => ({ role: m.role === 'user' ? 'user' : 'assistant', content: m.role === 'user' ? m.text : (m.ai && m.ai !== 'claude' ? `[${AI[m.ai]?.name}] ` : '') + m.text }));
// 대화는 user로 시작하고 user/assistant가 번갈아야 한다.
const tidy = msgs => { const out = []; for (const m of msgs) { if (!out.length && m.role !== 'user') continue; if (out.at(-1)?.role === m.role) out.at(-1).content += '\n\n' + m.content; else out.push({ ...m }); } return out; };

// ---------- 프로젝트 고르기 ----------
const PROJECT_WORDS = /프로젝트|이어서|하던|진행|계속|그거|저번|만들자|시작하자/;
async function routeProject(chat, text) {
  if (!S.kClaude) return;
  const first = chat.msgs.filter(m => m.role === 'user').length <= 1;
  if (!first && !PROJECT_WORDS.test(text)) return;
  const list = D.projects.map(p => `- id=${p.id} 이름="${p.name}" 노트 요약: ${(p.notes || '').slice(0, 200)}`).join('\n') || '(없음)';
  const schema = { type: 'object', additionalProperties: false, required: ['action', 'projectId', 'newName'], properties: {
    action: { type: 'string', enum: ['keep', 'switch', 'new', 'none'] }, projectId: { type: 'string' }, newName: { type: 'string' } } };
  try {
    const r = await callClaude({ model: SMALL_CLAUDE, effort: 'low', schema, messages: [{ role: 'user', content:
      `Ki의 프로젝트 목록:\n${list}\n\n지금 대화의 프로젝트 id: ${chat.projectId || '(없음)'}\n\nKi의 새 메시지: """${text}"""\n\n` +
      '이 메시지가 목록의 프로젝트를 이어서 하려는 것이면 action=switch와 그 projectId. 지금 프로젝트를 그대로 이어가면 keep. ' +
      '새로 무언가를 만들거나 시작하자는 큰 작업이면 action=new와 짧은 한국어 이름 newName. 단순 질문·잡담이면 none. 해당 없는 칸은 빈 문자열.' }] });
    if (r.action === 'switch' && D.projects.some(p => p.id === r.projectId)) chat.projectId = r.projectId;
    else if (r.action === 'new' && r.newName) { const p = { id: uid(), name: r.newName.slice(0, 40), notes: '', updated: Date.now() }; D.projects.unshift(p); chat.projectId = p.id; }
  } catch { /* 고르기에 실패해도 대화는 계속한다 */ }
}
async function updateNotes(chat) {
  const p = projOf(chat); if (!p || !S.kClaude) return;
  const recent = chat.msgs.slice(-4).map(m => `${m.role === 'user' ? 'Ki' : AI[m.ai]?.name || 'AI'}: ${(m.text || '').slice(0, 3000)}`).join('\n\n');
  try {
    const r = await callClaude({ model: SMALL_CLAUDE, effort: 'low', messages: [{ role: 'user', content:
      `프로젝트 "${p.name}"의 노트를 최신으로 고쳐 써 줘. 목표, 정한 것, 만든 것, 다음 할 일을 짧은 항목으로, 1200자 이내 한국어. 노트만 출력해.\n\n기존 노트:\n${p.notes || '(없음)'}\n\n최근 대화:\n${recent}` }] });
    if (r.text) { p.notes = r.text.slice(0, 2000); p.updated = Date.now(); persist(); renderHeader(); }
  } catch {}
}

// ---------- 보내기 ----------
let busy = null;
// 진행 상황 표시: 지금 하는 일, 몇 단계 중 몇 번째인지, 걸린 시간
function prog(ai, text, step, total) {
  ai.status = text; ai.t0 ??= Date.now();
  if (step) { ai.step = step; ai.total = total; } else { delete ai.step; delete ai.total; }
  render();
}
const done = ai => { delete ai.status; delete ai.step; delete ai.total; delete ai.t0; };
const pagesNote = files => files.filter(f => f.used).map(f => `${f.name} ${f.used}쪽`).join(', ');
async function send(text) {
  text = text.trim(); if (!text || busy) return;
  let chat = curChat();
  if (!chat) { chat = { id: uid(), title: text.slice(0, 30), msgs: [], projectId: null, updated: Date.now() }; D.chats.unshift(chat); D.cur = chat.id; }
  const um = { role: 'user', text };
  if (pending.length) { chat.files = byId([...(chat.files || []), ...pending]); um.files = pending.map(f => f.name); pending = []; renderFiles(); }
  chat.msgs.push(um);
  chat.updated = Date.now();
  const mode = D.mode;
  const ai = { role: 'ai', ai: mode === 'team' ? 'team' : mode, text: '', status: '요청을 받았어요…', t0: Date.now() };
  chat.msgs.push(ai);
  render(); persist();
  const ctl = new AbortController(); busy = ctl; setBusy(true);
  try {
    prog(ai, '어느 프로젝트 이야기인지 확인하는 중…');
    await routeProject(chat, text);
    const proj = projOf(chat);
    if (proj && chat.files?.length) { proj.files = byId([...(proj.files || []), ...chat.files]); renderFiles(); }
    if (filesFor(chat).length) prog(ai, `첨부 자료 ${filesFor(chat).length}개에서 관련 쪽을 찾는 중…`);
    const files = await loadFiles(filesFor(chat), chat.msgs.filter(m => m.role === 'user').slice(-2).map(m => m.text).join('\n'));
    ai.used = usedNote(files);
    const WHO = { talk: 'Claude', claude: 'Claude', gemini: 'Gemini', gpt: 'ChatGPT', team: '팀장 Claude' }[mode];
    if (mode !== 'image') prog(ai, files.length ? `${WHO}가 자료(${pagesNote(files) || files.map(f => f.name).join(', ')})를 읽고 답을 쓰는 중…` : `${WHO}가 답을 쓰는 중…`);
    const msgs = tidy(history(chat));
    if (mode === 'talk') {
      const prev = chat.msgs.slice(0, -2).reverse().find(m => m.role === 'ai');
      const prevIdx = chat.msgs.lastIndexOf(prev);
      // 말로 "진행" 하면 화면의 팀 계획을 실행한다.
      if (prev?.draft && GO.test(text)) { chat.msgs.pop(); busy = null; setBusy(false); render(); await runPlan(prevIdx); return; }
      // 팀으로 나누자는 제안에 "응/그래" 하면 계획표를 만든다.
      if (prev?.offer && YES.test(text)) {
        ai.ai = 'team';
        await planTeam(ai, proj, tidy([...msgs.slice(0, -1), { role: 'user', content: prev.offer }]), files, ctl.signal);
        delete prev.offer; done(ai);
        ai.say = '팀 계획을 화면에 올렸어요. 고칠 게 없으면 진행이라고 말하거나 진행 버튼을 눌러 주세요.';
        talkSpeak(ai.say);
        return;
      }
      const r = await callClaude({ system: baseSystem('Claude', proj, files) + TALK_RULE, messages: msgs, search: S.wClaude, files, effort: 'low', signal: ctl.signal });
      Object.assign(ai, r);
      if (/\[\[TEAM\]\]/.test(ai.text)) { ai.text = ai.text.replace(/\s*\[\[TEAM\]\]\s*/g, '').trim(); ai.offer = text; }
      done(ai);
      talkSpeak(ai.text);
      updateNotes(chat);
      return;
    }
    if (mode === 'claude') Object.assign(ai, await callClaude({ system: baseSystem('Claude', proj, files), messages: msgs, search: S.wClaude, files, signal: ctl.signal }));
    else if (mode === 'gemini') Object.assign(ai, await callGemini({ system: baseSystem('Gemini, 조사 담당', proj, files), messages: msgs, files, signal: ctl.signal }));
    else if (mode === 'gpt') Object.assign(ai, await callGpt({ system: baseSystem('ChatGPT, 검토와 아이디어 담당', proj, files), messages: msgs, files, signal: ctl.signal }));
    else if (mode === 'image') { prog(ai, 'ChatGPT가 그림을 그리는 중… (보통 20초~1분)'); ai.img = await genImage(text, ctl.signal); ai.text = '그림을 그렸어요.'; }
    else { await planTeam(ai, proj, msgs, files, ctl.signal); done(ai); return; }
    done(ai);
    if (S.speak) speak(ai.text);
    updateNotes(chat);
  } catch (e) {
    done(ai);
    ai.error = e.name === 'AbortError' ? '멈췄어요.' : friendly(e.message || String(e));
  } finally {
    busy = null; setBusy(false); chat.updated = Date.now(); render(); persist();
  }
}

async function planTeam(ai, proj, msgs, files, signal) {
  prog(ai, '팀장 Claude가 일을 나누는 중…');
  const have = { claude: !!S.kClaude, gemini: !!S.kGemini, gpt: !!S.kGpt, image: !!S.kGpt };
  const schema = { type: 'object', additionalProperties: false, required: ['steps'], properties: { steps: { type: 'array', items: {
    type: 'object', additionalProperties: false, required: ['ai', 'task'], properties: { ai: { type: 'string', enum: ['gemini', 'gpt', 'image', 'claude'] }, task: { type: 'string' } } } } } };
  const plan = await callClaude({ effort: 'low', schema, signal, system: baseSystem('팀장 Claude', proj), messages: tidy([...msgs.slice(0, -1), { role: 'user', content:
    `Ki의 요청: """${msgs.at(-1).content}"""\n\n이 일을 팀원에게 나눠 줘. 팀원: gemini(구글 검색 기반 조사·비교·최신 정보), gpt(두 번째 의견·검토·문구 아이디어), image(그림 생성, task에 영어 그림 설명), claude(기획·코딩·글쓰기·정리).\n` +
    `지금 쓸 수 있는 팀원: ${Object.keys(have).filter(k => have[k]).join(', ')}. 쓸 수 없는 팀원은 넣지 마.\n` +
    (files.length ? `첨부 자료가 있어 (${files.map(f => f.name).join(', ')}). 모든 팀원이 이 자료를 함께 받아. 자료를 근거로 본 작업을 하는 단계는 한 팀원(claude 권장)이 맡고, 그다음 다른 팀원 하나(gpt 또는 gemini)는 그 결과가 자료와 맞는지 검토만 하게 해: 자료에 없는 말, 틀린 쪽 번호, 빠진 절차·주의사항 찾기. 웹 조사는 꼭 필요할 때만.\n` : '') +
    '1~5단계, 순서대로 실행돼. 앞 단계 결과는 뒤 단계에 전달돼. 마지막 정리는 따로 하니 넣지 않아도 돼. task는 그 팀원에게 보낼 구체적인 지시로 써.' }]) });
  // 바로 실행하지 않고, Ki가 확인하고 고친 뒤 '진행'을 눌러야 시작한다.
  ai.plan = plan.steps.map(s => ({ ...s, state: 'wait' }));
  ai.draft = true;
}

// 계획표의 '진행'을 눌렀을 때: 그 앞까지의 대화로 팀을 돌린다.
async function runPlan(mi) {
  const chat = curChat(), ai = chat?.msgs[mi];
  if (!ai?.draft || busy) return;
  ai.plan = ai.plan.filter(s => s.task.trim());
  if (!ai.plan.length) { ai.error = '할 일이 없어요. 단계를 추가해 주세요.'; render(); return; }
  delete ai.draft; delete ai.error; ai.t0 = Date.now();
  const ctl = new AbortController(); busy = ctl; setBusy(true);
  try {
    if (filesFor(chat).length) prog(ai, '첨부 자료에서 관련 쪽을 찾는 중…', 0, ai.plan.length + 1);
    const files = await loadFiles(filesFor(chat), chat.msgs.slice(0, mi).filter(m => m.role === 'user').slice(-2).map(m => m.text).join('\n'));
    ai.used = usedNote(files);
    await runTeam(ai, projOf(chat), tidy(history({ msgs: chat.msgs.slice(0, mi) })), files, ctl.signal);
    done(ai);
    if (D.mode === 'talk') talkSpeak(ai.text); else if (S.speak) speak(ai.text);
    updateNotes(chat);
  } catch (e) {
    done(ai);
    ai.error = e.name === 'AbortError' ? '멈췄어요.' : friendly(e.message || String(e));
  } finally {
    busy = null; setBusy(false); chat.updated = Date.now(); render(); persist();
  }
}

async function runTeam(ai, proj, msgs, files, signal) {
  ai.parts = [];
  render();
  let ctx = '';
  const total = ai.plan.length + 1;
  for (const [k, st] of ai.plan.entries()) {
    st.state = 'run';
    prog(ai, `${AI[st.ai].name}가 일하는 중: ${st.task.slice(0, 60)}${st.task.length > 60 ? '…' : ''}`, k + 1, total);
    try {
      const sys = baseSystem(`${AI[st.ai].name} (AI팀 팀원)`, proj, files);
      const m = [{ role: 'user', content: `Ki의 원래 요청: """${msgs.at(-1).content}"""\n${ctx ? '\n앞 팀원들의 결과:\n' + ctx + '\n' : ''}\n네가 할 일: ${st.task}` }];
      let out;
      if (st.ai === 'gemini') out = await callGemini({ system: sys, messages: m, files, signal });
      else if (st.ai === 'gpt') out = await callGpt({ system: sys, messages: m, files, signal });
      else if (st.ai === 'image') out = { text: st.task, img: await genImage(st.task, signal) };
      else out = await callClaude({ system: sys, messages: m, files, signal });
      ai.parts.push({ ai: st.ai, task: st.task, ...out });
      ctx += `\n[${AI[st.ai].name}] ${st.ai === 'image' ? '(그림을 만들었음: ' + st.task + ')' : out.text.slice(0, 6000)}\n`;
      st.state = 'done';
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      const why = friendly(e.message);
      // 조사·검토 팀원이 실패하면 Claude가 대신 맡는다 (그림은 대신할 수 없음).
      if (st.ai !== 'image' && st.ai !== 'claude' && S.kClaude) try {
        prog(ai, `${AI[st.ai].name}가 안 돼서 Claude가 대신하는 중…`, k + 1, total);
        const out = await callClaude({ system: baseSystem(`Claude (${AI[st.ai].name} 대신)`, proj, files), search: st.ai === 'gemini' && !files.length, files, signal, messages: [{ role: 'user', content:
          `Ki의 원래 요청: """${msgs.at(-1).content}"""\n${ctx ? '\n앞 팀원들의 결과:\n' + ctx + '\n' : ''}\n네가 할 일: ${st.task}` }] });
        ai.parts.push({ ai: 'claude', task: st.task, note: `${AI[st.ai].name} 실패로 Claude가 대신했어요: ${why}`, ...out });
        ctx += `\n[Claude, ${AI[st.ai].name} 대신] ${out.text.slice(0, 6000)}\n`;
        st.state = 'done'; st.sub = true; render(); continue;
      } catch (e2) { if (e2.name === 'AbortError') throw e2; }
      st.state = 'fail'; ai.parts.push({ ai: st.ai, task: st.task, text: '', error: why });
      ctx += `\n[${AI[st.ai].name}] 실패: ${why}\n`;
    }
    render();
  }
  prog(ai, '팀장 Claude가 결과를 모아 최종 답을 쓰는 중…', total, total);
  const fin = await callClaude({ signal, files, system: baseSystem('팀장 Claude', proj, files), messages: tidy([...msgs.slice(0, -1), { role: 'user', content:
    `Ki의 요청: """${msgs.at(-1).content}"""\n\n팀원들의 결과:\n${ctx}\n\n이걸 바탕으로 Ki에게 줄 최종 답을 써 줘. 누가 무엇을 했는지는 한 줄로만 밝히고, 결과 위주로. 실패한 팀원이 있으면 짧게 알려 줘.` }]) });
  ai.text = fin.text;
  ai.sources = dedupe(ai.parts.flatMap(p => p.sources || []));
}

// ---------- 화면 ----------
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const md = s => window.marked && window.DOMPurify ? DOMPurify.sanitize(marked.parse(s || ''), { FORBID_TAGS: ['style', 'form', 'input', 'button'], FORBID_ATTR: ['style'] }) : `<p>${esc(s).replace(/\n/g, '<br>')}</p>`;
const who = k => `<div class="who"><span class="dot" style="background:${AI[k]?.color}"></span>${esc(AI[k]?.name || k)}</div>`;
const srcs = a => a?.length ? `<div class="src">출처: ${a.map((s, i) => `<a href="${esc(s.url)}" target="_blank" rel="noopener">${i + 1}. ${esc(s.title)}</a>`).join(' · ')}</div>` : '';
const img = u => u ? `<p><img src="${esc(u)}" alt="만든 그림"></p>` : '';
const ICON = { wait: '○', run: '●', done: '✓', fail: '✕' };

function render() {
  const chat = curChat(), el = $('chat');
  renderHeader(); renderFiles();
  if (!chat || !chat.msgs.length) {
    el.innerHTML = `<div class="hello"><img src="icons/icon-192.png" alt=""><h2>무엇을 함께 만들어 볼까요?</h2><p>아래에서 누구에게 맡길지 고르고, 말하거나 써 주세요.</p>
      <div class="ideas">${['나를 위한 운동 프로그램 만들자', '자산관리 프로그램 이어서 하자', '요즘 인기 있는 가계부 앱 기능 조사해 줘'].map(t => `<button data-idea="${esc(t)}">${esc(t)}</button>`).join('')}</div></div>`;
    return;
  }
  el.innerHTML = chat.msgs.map((m, i) => m.role === 'user' ? `<div class="msg user">${m.files?.length ? `<div class="fl">${m.files.map(n => `<span class="fchip sm">📎 ${esc(n)}</span>`).join('')}</div>` : ''}<div class="bub">${esc(m.text)}</div></div>` : `
    <div class="msg ai">${who(m.ai)}
      ${m.plan && m.draft ? `<div class="plan"><h3>팀장이 나눈 일 · 확인하고 고친 뒤 '진행'을 눌러 주세요</h3>${m.plan.map((s, j) => `<div class="estep">
          <select data-mi="${i}" data-si="${j}" data-f="ai" aria-label="${j + 1}단계 담당">${['gemini', 'gpt', 'image', 'claude'].map(k => `<option value="${k}"${s.ai === k ? ' selected' : ''}>${esc(AI[k].name)}</option>`).join('')}</select>
          <textarea data-mi="${i}" data-si="${j}" data-f="task" rows="2" aria-label="${j + 1}단계 할 일">${esc(s.task)}</textarea>
          <button type="button" class="btn" data-del="${i}:${j}" aria-label="${j + 1}단계 빼기">빼기</button></div>`).join('')}
        <div class="row"><button type="button" class="btn" data-add="${i}">+ 단계 추가</button><button type="button" class="btn pri" data-go="${i}">진행</button></div></div>` : ''}
      ${m.plan && !m.draft ? `<div class="plan"><h3>팀장이 나눈 일</h3>${m.plan.map(s => `<div class="step ${s.state}"><span class="st">${ICON[s.state]}</span><span><b>${esc(AI[s.ai]?.name)}</b>${s.sub ? ' <small>(Claude가 대신함)</small>' : ''} ${esc(s.task)}</span></div>`).join('')}</div>` : ''}
      ${(m.parts || []).map(p => `<details class="part"${p.error ? " open" : ""}><summary>${esc(AI[p.ai]?.name)}의 결과 보기${p.note ? ' (대신함)' : ''}</summary>${p.note ? `<p class="note">${esc(p.note)}</p>` : ''}${p.error ? `<p class="err">${esc(p.error)}</p>` : img(p.img) + md(p.ai === 'image' ? '' : p.text)}${srcs(p.sources)}</details>`).join('')}
      <div class="body">${img(m.img)}${m.text ? md(m.text) : ''}</div>
      ${m.used && !m.draft ? `<p class="note">${esc(m.used).replace(/\n/g, '<br>')}</p>` : ''}
      ${m.status ? `<div class="think" role="status"><div class="tl"><span class="spin" aria-hidden="true"></span><span>${m.step ? `<b>${m.step}/${m.total}단계</b> · ` : ''}${esc(m.status)}</span><small class="el" data-t0="${m.t0 || Date.now()}">${elapsed(m.t0)}</small></div>${m.step ? `<div class="bar"><i style="width:${Math.round((m.step - 0.5) / m.total * 100)}%"></i></div>` : ''}</div>` : ''}
      ${m.error ? `<p class="err">${esc(m.error)}</p>` : ''}
      ${srcs(m.sources)}
      ${m.offer && !m.status ? `<div class="row"><button type="button" class="btn pri" data-offer="${i}">팀으로 나눠서 하기</button></div>` : ''}
      ${!m.status && !m.draft ? `<div class="tools"><button data-copy="${i}">복사</button><button data-say="${i}">읽어 주기</button></div>` : ''}
    </div>`).join('');
  // ```svg 블록은 그림으로 보여 준다 (안전하게 걸러서).
  el.querySelectorAll('pre > code.language-svg').forEach(code => {
    const svg = DOMPurify.sanitize(code.textContent, { USE_PROFILES: { svg: true, svgFilters: true } });
    if (!/<svg/i.test(svg)) return;
    const fig = document.createElement('div'); fig.className = 'fig'; fig.innerHTML = svg;
    const d = document.createElement('details'); d.innerHTML = '<summary>그림 코드 보기</summary>';
    const pre = code.parentElement; pre.replaceWith(fig); d.append(pre); fig.after(d);
  });
  el.querySelectorAll('pre').forEach(pre => { const b = document.createElement('button'); b.className = 'copy'; b.type = 'button'; b.textContent = '복사'; b.onclick = () => copy(pre.innerText.replace(/복사$/, ''), b); pre.append(b); });
  const main = $('main'); main.scrollTop = main.scrollHeight;
}
function renderHeader() {
  const p = projOf(curChat());
  document.querySelector('header h1').innerHTML = `<img src="icons/icon-192.png" alt="">AI팀${p ? ` <small style="font-weight:500;color:var(--mute);font-size:14px">· ${esc(p.name)}</small>` : ''}`;
}
function renderFiles() {
  const on = filesFor(curChat());
  const chip = (f, label) => `<span class="fchip" title="${esc(f.name)} · ${mb(f.size)}${f.big ? ' · 관련 쪽만 골라 보냄' : ''}"><span>${label} ${esc(f.name)}${f.big ? ` <small>(${f.pages}쪽)</small>` : ''}</span><button type="button" data-rmfile="${f.id}" aria-label="${esc(f.name)} 빼기">✕</button></span>`;
  $('files').innerHTML = on.map(f => chip(f, '📚')).join('') + pending.map(f => chip(f, '📎')).join('');
}
function renderModes() {
  $('modes').innerHTML = MODES.map(([k, t]) => `<button type="button" data-mode="${k}" aria-pressed="${D.mode === k}"><span class="dot" style="background:${AI[k].color}"></span>${t}</button>`).join('');
  $('hint').textContent = { talk: '저와 이야기하듯 주고받아요. 마이크를 한 번 누르면 손 안 대고 계속 대화해요. 큰 일은 팀으로 나눌지 물어봐요.', claude: 'Claude가 혼자 처음부터 끝까지 해요.', team: '팀장 Claude가 Gemini, ChatGPT에게 잘하는 일을 나눠 맡겨요.', gemini: 'Gemini가 구글 검색으로 조사해서 답해요.', gpt: 'ChatGPT가 답해요.', image: 'ChatGPT가 그림을 그려요.' }[D.mode];
}
function renderHist() {
  const proj = D.projects.map(p => `<a href="#" data-proj="${p.id}"><span>📁 ${esc(p.name)}</span><small>${new Date(p.updated).toLocaleDateString('ko-KR')}</small></a>`).join('');
  const chats = D.chats.map(c => `<a href="#" data-chat="${c.id}" class="${c.id === D.cur ? 'cur' : ''}"><span>${esc(c.title)}${projOf(c) ? ` <small>· ${esc(projOf(c).name)}</small>` : ''}</span><small>${new Date(c.updated).toLocaleDateString('ko-KR')}</small></a>`).join('');
  $('histList').innerHTML = (proj ? `<h3 style="font-size:15px">프로젝트</h3>${proj}` : '') + `<h3 style="font-size:15px">대화</h3>${chats || '<p class="note">아직 대화가 없어요.</p>'}`;
}
function setBusy(b) {
  $('send').disabled = !b && !$('input').value.trim();
  $('send').setAttribute('aria-label', b ? '멈추기' : '보내기');
  $('send').innerHTML = b ? '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="7" y="7" width="10" height="10" rx="2"/></svg>' : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M12 19V5M5 12l7-7 7 7"/></svg>';
}
async function copy(t, b) { try { await navigator.clipboard.writeText(t); b.textContent = '복사됨'; setTimeout(() => b.textContent = '복사', 1500); } catch { b.textContent = '복사 안 됨'; } }

// 걸린 시간을 1초마다 고친다 (화면 전체를 다시 그리지 않음)
function elapsed(t0) { const s = Math.max(0, Math.floor((Date.now() - (t0 || Date.now())) / 1000)); return s < 60 ? `${s}초` : `${Math.floor(s / 60)}분 ${s % 60}초`; }
setInterval(() => document.querySelectorAll('.think .el').forEach(e => { e.textContent = elapsed(Number(e.dataset.t0)); }), 1000);

// ---------- 음성 ----------
const plain = s => (s || '').replace(/```[\s\S]*?```/g, ' 코드는 화면에서 확인해 주세요. ').replace(/[#*_`>|-]+/g, ' ').replace(/\[(.*?)\]\(.*?\)/g, '$1');
function speak(t) {
  return new Promise(done => {
    if (!('speechSynthesis' in window)) return done();
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(plain(t).slice(0, 4000)); u.lang = 'ko-KR';
    const v = speechSynthesis.getVoices().find(v => v.lang?.startsWith('ko')); if (v) u.voice = v;
    u.onend = u.onerror = () => done();
    speechSynthesis.speak(u);
  });
}
// 손 안 대고 대화: 마이크를 한 번 누르면 듣기 → 보내기 → 읽어 주기 → 다시 듣기가 이어진다. 다시 누르면 끝.
let talkOn = false;
function setTalk(on) {
  talkOn = on; $('mic').classList.toggle('talk', on);
  if (!on) { speechSynthesis?.cancel(); recA?.stop(); rec?.stop(); tell('대화를 멈췄어요. 마이크를 누르면 다시 시작해요.'); }
}
async function talkSpeak(t) {
  const plainT = String(t || '').replace(/<details>[\s\S]*?<\/details>/g, ' ').replace(/```[\s\S]*?```/g, ' ');
  await speak(plainT);
  if (talkOn && D.mode === 'talk' && !busy) listen(true);
}
function listen(auto) {
  if (S.aiMic && S.kGemini && window.MediaRecorder && navigator.mediaDevices?.getUserMedia) return toggleAiMic(auto);
  return toggleSrMic(auto);
}
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
let rec = null;
// AI 받아쓰기: 녹음한 소리를 Gemini가 받아쓴다 (항공 용어 힌트 포함). 다시 누르면 끝.
let recA = null;
const TRANSCRIBE = 'gemini-3.5-transcribe';
async function transcribe(blob) {
  const data = await b64(blob);
  const mime = (blob.type || 'audio/webm').split(';')[0];
  const words = [BASE_VOCAB, S.vocab].filter(Boolean).join(', ');
  const ask = model => fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': S.kGemini },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ inline_data: { mime_type: mime, data } },
      { text: `이 녹음을 한국어로 그대로 받아써 줘. 말한 사람은 항공기 조종사이고 영어 항공 용어를 섞어 말해. 다음 용어가 나오면 이 표기대로 써: ${words}. 받아쓴 문장만 출력하고 다른 말은 붙이지 마. 아무 말도 없으면 빈 줄만.` }] }] }) });
  let r = await ask(TRANSCRIBE);
  if (r.status === 404 || r.status === 400) r = await ask(encodeURIComponent(S.mGemini)); // 받아쓰기 모델을 못 쓰면 일반 모델로
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Gemini 오류: ' + (j.error?.message || r.status));
  return (j.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('').trim();
}
async function toggleAiMic(auto = false) {
  if (recA) { recA.stop(); return; }
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); }
  catch { tell('마이크 사용을 허용해 주세요.'); return; }
  const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'].find(t => MediaRecorder.isTypeSupported?.(t)) || '';
  const r = new MediaRecorder(stream, mime ? { mimeType: mime } : {}); const chunks = [];
  r.ondataavailable = e => e.data.size && chunks.push(e.data);
  const limit = setTimeout(() => r.state !== 'inactive' && r.stop(), 120000);
  // 말이 끝나고 잠시 조용하면 저절로 멈춘다 (대화 모드). 한동안 아무 말이 없으면 대화를 쉰다.
  let ac, vad, heard = false, quiet = 0, idle = 0;
  if (auto) try {
    ac = new AudioContext(); const an = ac.createAnalyser(); an.fftSize = 1024; ac.createMediaStreamSource(stream).connect(an);
    const buf = new Float32Array(an.fftSize);
    vad = setInterval(() => {
      an.getFloatTimeDomainData(buf); const rms = Math.sqrt(buf.reduce((a, v) => a + v * v, 0) / buf.length);
      if (rms > 0.02) { heard = true; quiet = 0; } else if (heard) quiet += 100; else idle += 100;
      if ((heard && quiet > 1400) || (!heard && idle > 10000)) r.state !== 'inactive' && r.stop();
    }, 100);
  } catch {}
  r.onstop = async () => {
    clearTimeout(limit); clearInterval(vad); ac?.close().catch(() => {}); stream.getTracks().forEach(t => t.stop()); recA = null;
    if (auto && !heard) { $('mic').classList.remove('on'); setTalk(false); return; }
    $('mic').classList.remove('on'); $('mic').classList.add('wait'); tell('받아쓰는 중…');
    try {
      const t = await transcribe(new Blob(chunks, { type: r.mimeType || mime || 'audio/webm' }));
      if (t) { const i = $('input'); i.value = (i.value ? i.value + ' ' : '') + t; grow(); }
      tell(t ? (auto ? '' : '받아쓰기 끝. 고칠 곳이 있으면 고친 뒤 보내세요.') : '말소리를 못 들었어요. 다시 눌러 말해 주세요.');
      if (t && (auto || S.autoSend)) submit();
      else if (auto && talkOn) listen(true);
    } catch (e) { tell('받아쓰기 실패: ' + friendly(e.message)); }
    finally { $('mic').classList.remove('wait'); }
  };
  recA = r; r.start(); $('mic').classList.add('on'); tell(auto ? '듣고 있어요… 말을 마치면 잠깐 기다리세요. 끝내려면 마이크를 누르세요.' : '듣는 중… 말을 마치면 마이크를 한 번 더 누르세요.');
}
function toggleMic() {
  if (D.mode === 'talk') { // 대화 모드: 켜고 끄기
    if (talkOn) return setTalk(false);
    setTalk(true); if (!busy) listen(true); return;
  }
  if (S.aiMic && S.kGemini && window.MediaRecorder && navigator.mediaDevices?.getUserMedia) return toggleAiMic();
  return toggleSrMic(false);
}
function toggleSrMic(auto) {
  if (!SR) { $('hint').textContent = '이 브라우저는 앱 안 음성 입력을 지원하지 않아요. 키보드의 마이크 버튼(Windows는 Windows 키 + H)을 써 주세요.'; return; }
  if (rec) { rec.stop(); return; }
  rec = new SR(); rec.lang = 'ko-KR'; rec.interimResults = true; rec.continuous = false;
  const base = $('input').value ? $('input').value + ' ' : '';
  rec.onresult = e => { $('input').value = base + [...e.results].map(r => r[0].transcript).join(''); grow(); };
  rec.onend = () => { $('mic').classList.remove('on'); rec = null; const has = $('input').value.trim(); if (has && (auto || S.autoSend)) submit(); else if (auto && !has) setTalk(false); };
  rec.onerror = e => { $('hint').textContent = e.error === 'not-allowed' ? '마이크 사용을 허용해 주세요.' : '음성 입력이 멈췄어요. 다시 눌러 주세요.'; };
  $('mic').classList.add('on'); rec.start(); if (auto) tell('듣고 있어요… 끝내려면 마이크를 누르세요.');
}

// ---------- 설정 ----------
const F = ['kClaude', 'mClaude', 'kGemini', 'mGemini', 'kGpt', 'mGpt', 'mImg'];
function openSet() { for (const f of F) $(f).value = S[f] || ''; $('wClaude').checked = !!S.wClaude; $('autoSend').checked = !!S.autoSend; $('aiMic').checked = S.aiMic !== false; $('vocab').value = S.vocab || ''; $('testOut').textContent = ''; $('set').showModal(); }
function readSet() { for (const f of F) S[f] = $(f).value.trim(); S.wClaude = $('wClaude').checked; S.autoSend = $('autoSend').checked; S.aiMic = $('aiMic').checked; S.vocab = $('vocab').value.trim(); saveSettings(); }
const fill = (id, arr) => { $(id).innerHTML = arr.map(v => `<option value="${esc(v)}">`).join(''); };
async function test() {
  readSet();
  const out = [];
  const line = t => { out.push(t); $('testOut').textContent = out.join('\n'); };
  line('확인하는 중…');
  out.length = 0;
  if (S.kClaude) try {
    const ids = []; for await (const m of claude().models.list()) ids.push(m.id);
    fill('lClaude', ids); if (!ids.includes(S.mClaude) && ids.length) S.mClaude = ids.find(i => i.includes('opus')) || ids[0];
    line(`✓ Claude 연결됨 (모델 ${ids.length}개)`);
  } catch (e) { line('✕ Claude: ' + e.message); } else line('– Claude 키 없음');
  if (S.kGemini) try {
    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', { headers: { 'x-goog-api-key': S.kGemini } });
    const j = await r.json(); if (!r.ok) throw new Error(j.error?.message || r.status);
    const ids = (j.models || []).filter(m => m.supportedGenerationMethods?.includes('generateContent')).map(m => m.name.replace('models/', ''));
    fill('lGemini', ids);
    if (!ids.includes(S.mGemini)) S.mGemini = ids.filter(i => /flash/.test(i) && !/lite|preview|exp|tts|image|audio|live/.test(i)).sort().at(-1) || ids[0] || S.mGemini;
    line(`✓ Gemini 연결됨 (모델 ${ids.length}개)`);
  } catch (e) { line('✕ Gemini: ' + e.message); } else line('– Gemini 키 없음');
  if (S.kGpt) try {
    const j = await openai('models');
    const all = (j.data || []).sort((a, b) => b.created - a.created).map(m => m.id);
    const txt = all.filter(i => /^gpt-/.test(i) && !/image|audio|realtime|transcribe|tts|search|instruct/.test(i));
    const im = all.filter(i => /^(gpt|chatgpt)-image/.test(i));
    fill('lGpt', txt); fill('lImg', im);
    if (!txt.includes(S.mGpt) && txt.length) S.mGpt = txt[0];
    if (!im.includes(S.mImg) && im.length) S.mImg = im.find(i => /flare/.test(i)) || im[0];
    line(`✓ ChatGPT 연결됨 (글 모델 ${txt.length}개, 그림 모델 ${im.length}개)`);
  } catch (e) { line('✕ ChatGPT: ' + e.message); } else line('– ChatGPT 키 없음');
  saveSettings(); for (const f of F) $(f).value = S[f] || '';
  line('모델 칸에서 다른 모델을 고를 수도 있어요.');
}

// ---------- 이벤트 ----------
const grow = () => { const t = $('input'); t.style.height = 'auto'; t.style.height = Math.min(t.scrollHeight, innerHeight * 0.4) + 'px'; $('send').disabled = !busy && !t.value.trim(); };
function submit() { if (busy) { busy.abort(); return; } const t = $('input').value; $('input').value = ''; grow(); send(t); }
{
  $('form').addEventListener('submit', e => { e.preventDefault(); submit(); });
  $('input').addEventListener('input', grow);
  $('input').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(pointer:fine)').matches) { e.preventDefault(); submit(); } });
  $('mic').addEventListener('click', toggleMic);
  $('attach').addEventListener('click', () => $('fileIn').click());
  $('fileIn').addEventListener('change', e => { addFiles([...e.target.files]); e.target.value = ''; });
  $('files').addEventListener('click', e => { const b = e.target.closest('[data-rmfile]'); if (b) removeFile(b.dataset.rmfile); });
  // PC에서는 파일을 화면에 끌어다 놓아도 붙는다.
  addEventListener('dragover', e => { if (e.dataTransfer?.types?.includes('Files')) e.preventDefault(); });
  addEventListener('drop', e => { if (e.dataTransfer?.files?.length) { e.preventDefault(); addFiles([...e.dataTransfer.files]); } });
  $('modes').addEventListener('click', e => { const b = e.target.closest('[data-mode]'); if (b) { if (talkOn && b.dataset.mode !== 'talk') setTalk(false); D.mode = b.dataset.mode; renderModes(); persist(); } });
  $('chat').addEventListener('click', e => {
    const id = e.target.closest('[data-idea]'); if (id) { $('input').value = id.dataset.idea; grow(); $('input').focus(); }
    const c = e.target.closest('[data-copy]'); if (c) copy(curChat().msgs[c.dataset.copy].text, c);
    const s = e.target.closest('[data-say]'); if (s) speak(curChat().msgs[s.dataset.say].text);
    const del = e.target.closest('[data-del]'); if (del) { const [a, b] = del.dataset.del.split(':').map(Number); curChat().msgs[a].plan.splice(b, 1); render(); persist(); }
    const add = e.target.closest('[data-add]'); if (add) { curChat().msgs[add.dataset.add].plan.push({ ai: 'claude', task: '', state: 'wait' }); render(); persist(); }
    const go = e.target.closest('[data-go]'); if (go) runPlan(Number(go.dataset.go));
    const of = e.target.closest('[data-offer]'); if (of && !busy) { const m = curChat().msgs[of.dataset.offer]; const req = m.offer; delete m.offer; const keep = D.mode; D.mode = 'team'; renderModes(); send(req).finally(() => { D.mode = keep; renderModes(); persist(); }); }
  });
  // 계획표를 고칠 때는 화면을 다시 그리지 않고 값만 저장한다 (입력 중 커서 유지).
  $('chat').addEventListener('input', e => { const t = e.target.closest('[data-f]'); if (!t) return; curChat().msgs[t.dataset.mi].plan[t.dataset.si][t.dataset.f] = t.value; persist(); });
  $('chat').addEventListener('change', e => { const t = e.target.closest('[data-f]'); if (!t) return; curChat().msgs[t.dataset.mi].plan[t.dataset.si][t.dataset.f] = t.value; persist(); });
  $('newBtn').addEventListener('click', () => { D.cur = null; render(); persist(); $('input').focus(); });
  $('speakBtn').addEventListener('click', () => { S.speak = !S.speak; saveSettings(); $('speakBtn').setAttribute('aria-pressed', S.speak); $('wave').setAttribute('opacity', S.speak ? 1 : .25); if (!S.speak) speechSynthesis?.cancel(); });
  $('histBtn').addEventListener('click', () => { renderHist(); $('hist').showModal(); });
  $('histClose').addEventListener('click', () => $('hist').close());
  $('histList').addEventListener('click', e => {
    const a = e.target.closest('a'); if (!a) return; e.preventDefault();
    if (a.dataset.chat) { D.cur = a.dataset.chat; }
    if (a.dataset.proj) { const c = D.chats.find(c => c.projectId === a.dataset.proj); if (c) D.cur = c.id; else { const n = { id: uid(), title: projOf({ projectId: a.dataset.proj }).name, msgs: [], projectId: a.dataset.proj, updated: Date.now() }; D.chats.unshift(n); D.cur = n.id; } }
    $('hist').close(); render(); persist();
  });
  $('setBtn').addEventListener('click', openSet);
  $('setClose').addEventListener('click', () => $('set').close());
  $('saveBtn').addEventListener('click', () => { readSet(); $('set').close(); });
  $('testBtn').addEventListener('click', test);
  $('speakBtn').setAttribute('aria-pressed', !!S.speak); $('wave').setAttribute('opacity', S.speak ? 1 : .25);
}

// ---------- 시작 ----------
// 링크로 할 말을 미리 채워 열 수 있다: ?q=할말&mode=team (보내기는 Ki가 직접 누른다)
const QP = new URLSearchParams(location.search);
renderModes(); render();
idb.get('data').then(d => { if (d) D = { ...D, ...d };
  if (QP.get('q')) { D.cur = null; $('input').value = QP.get('q'); if (AI[QP.get('mode')]) D.mode = QP.get('mode'); window.history.replaceState(null, '', location.pathname); setTimeout(grow); }
  renderModes(); render(); if (!S.kClaude && !S.kGemini && !S.kGpt) openSet(); }).catch(() => { if (!S.kClaude && !S.kGemini && !S.kGpt) openSet(); });
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
