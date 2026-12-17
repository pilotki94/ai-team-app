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
};
const MODES = [
  ['claude', 'Claude 혼자'], ['team', '팀으로 나눠서'], ['gemini', 'Gemini'], ['gpt', 'ChatGPT'], ['image', '그림'],
];
const SMALL_CLAUDE = 'claude-haiku-5-5'; // 프로젝트 고르기·노트 정리 같은 작은 일
const DEFAULTS = { mClaude: 'claude-opus-5-5', mGemini: 'gemini-3.8-flash', mGpt: 'gpt-6-luna', mImg: 'gpt-image-1.5', wClaude: false, autoSend: false };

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
  return { get: k => tx('readonly', s => s.get(k)), set: (k, v) => tx('readwrite', s => s.put(v, k)) };
})();

let D = { chats: [], projects: [], cur: null, mode: 'claude' };
let saveT;
const persist = () => { clearTimeout(saveT); saveT = setTimeout(() => idb.set('data', D).catch(() => {}), 300); };
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
const curChat = () => D.chats.find(c => c.id === D.cur);
const projOf = c => D.projects.find(p => p.id === c?.projectId);

// ---------- AI 호출 ----------
let claudeClient, claudeKey;
const claude = () => {
  if (!S.kClaude) throw new Error('설정에서 Claude API 키를 넣어 주세요.');
  if (claudeKey !== S.kClaude) { claudeClient = new Anthropic({ apiKey: S.kClaude, dangerouslyAllowBrowser: true }); claudeKey = S.kClaude; }
  return claudeClient;
};

async function callClaude({ system, messages, search = false, schema = null, effort = 'medium', model = S.mClaude, signal }) {
  const c = claude();
  const isSmall = model === SMALL_CLAUDE;
  const params = {
    model, max_tokens: schema ? 4000 : 16000, system, messages: [...messages],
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

async function callGemini({ system, messages, search = true, signal }) {
  if (!S.kGemini) throw new Error('설정에서 Gemini API 키를 넣어 주세요.');
  const body = {
    contents: messages.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    ...(search ? { tools: [{ google_search: {} }] } : {}),
  };
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(S.mGemini)}:generateContent`, {
    method: 'POST', signal, headers: { 'Content-Type': 'application/json', 'x-goog-api-key': S.kGemini }, body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  // 무료 키는 구글 검색 사용량이 먼저 바닥날 수 있어서, 검색 없이 한 번 더 시도한다.
  if (r.status === 429 && search) return callGemini({ system, messages, search: false, signal });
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
async function callGpt({ system, messages, signal }) {
  const j = await openai('responses', { model: S.mGpt, instructions: system, input: messages.map(m => ({ role: m.role, content: m.content })) }, signal);
  const text = j.output_text || (j.output || []).flatMap(o => o.content || []).filter(c => c.type === 'output_text').map(c => c.text).join('');
  return { text, sources: [] };
}
async function genImage(prompt, signal) {
  const j = await openai('images/generations', { model: S.mImg, prompt, size: '1024x1024' }, signal);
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
  if (/model.*(not found|does not exist)|not_found/i.test(m)) return '모델 이름이 맞지 않아요. 설정에서 \'연결 시험 + 모델 불러오기\'를 눌러 주세요.';
  return m;
}
const dedupe = a => [...new Map(a.filter(s => /^https:\/\//.test(s.url)).map(s => [s.url, s])).values()].slice(0, 8);

// ---------- 역할 안내 ----------
const today = () => new Date().toLocaleDateString('ko-KR', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });
const baseSystem = (who, proj) => [
  `너는 Ki의 개인 앱 'AI팀'에서 일하는 ${who}야. 오늘은 ${today()}.`,
  '항상 한국어로, 쉽고 친절하게 답해. 결론부터 말하고, 코드가 필요하면 완성된 코드를 코드 블록으로 줘.',
  '이 앱에는 파일을 저장하거나 PC를 조작하는 기능이 없어. 코드는 Ki가 복사해서 쓸 수 있게 써 줘.',
  '매매·자산 프로그램이라면 실제 주문이 나가는 코드는 모의투자로 먼저 시험하라고 알려 줘.',
  '그림으로 보여 주면 이해가 쉬운 설명(장치의 작동 원리, 계통도, 흐름)에는 단순한 그림을 ```svg 코드 블록으로 넣어 줘. viewBox를 쓰고, 글자는 한국어, 색은 3~4가지만, 선과 상자 위주로 단순하게.',
  '내용이 여러 갈래면(예: 작동 원리 / 매뉴얼 설명 / 비정상 상황 대처) 각 갈래를 <details><summary>제목</summary> ... </details> 로 접어 두어 Ki가 골라서 펼쳐 보게 해. <summary> 줄 다음과 </details> 앞에는 빈 줄을 넣어.',
  '항공기 계통이나 절차를 설명할 때는 일반적인 지식이라는 점을 밝히고, 실제 운항에는 회사의 최신 FCOM·QRH를 따르라고 짧게 덧붙여. 절차 이름과 순서를 지어내지 마.',
  proj ? `\n지금 진행 중인 프로젝트: "${proj.name}"\n프로젝트 노트(지금까지의 결정과 진행 상황):\n${proj.notes || '(아직 없음)'}` : '',
].join('\n');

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
async function send(text) {
  text = text.trim(); if (!text || busy) return;
  let chat = curChat();
  if (!chat) { chat = { id: uid(), title: text.slice(0, 30), msgs: [], projectId: null, updated: Date.now() }; D.chats.unshift(chat); D.cur = chat.id; }
  chat.msgs.push({ role: 'user', text });
  chat.updated = Date.now();
  const mode = D.mode;
  const ai = { role: 'ai', ai: mode === 'team' ? 'team' : mode, text: '', status: '생각하는 중…' };
  chat.msgs.push(ai);
  render(); persist();
  const ctl = new AbortController(); busy = ctl; setBusy(true);
  try {
    await routeProject(chat, text);
    const proj = projOf(chat);
    const msgs = tidy(history(chat));
    if (mode === 'claude') Object.assign(ai, await callClaude({ system: baseSystem('Claude', proj), messages: msgs, search: S.wClaude, signal: ctl.signal }));
    else if (mode === 'gemini') Object.assign(ai, await callGemini({ system: baseSystem('Gemini, 조사 담당', proj), messages: msgs, signal: ctl.signal }));
    else if (mode === 'gpt') Object.assign(ai, await callGpt({ system: baseSystem('ChatGPT, 검토와 아이디어 담당', proj), messages: msgs, signal: ctl.signal }));
    else if (mode === 'image') { ai.status = '그림 그리는 중…'; render(); ai.img = await genImage(text, ctl.signal); ai.text = '그림을 그렸어요.'; }
    else { await planTeam(ai, proj, msgs, ctl.signal); delete ai.status; return; }
    delete ai.status;
    if (S.speak) speak(ai.text);
    updateNotes(chat);
  } catch (e) {
    delete ai.status;
    ai.error = e.name === 'AbortError' ? '멈췄어요.' : friendly(e.message || String(e));
  } finally {
    busy = null; setBusy(false); chat.updated = Date.now(); render(); persist();
  }
}

async function planTeam(ai, proj, msgs, signal) {
  ai.status = '팀장 Claude가 일을 나누는 중…'; render();
  const have = { claude: !!S.kClaude, gemini: !!S.kGemini, gpt: !!S.kGpt, image: !!S.kGpt };
  const schema = { type: 'object', additionalProperties: false, required: ['steps'], properties: { steps: { type: 'array', items: {
    type: 'object', additionalProperties: false, required: ['ai', 'task'], properties: { ai: { type: 'string', enum: ['gemini', 'gpt', 'image', 'claude'] }, task: { type: 'string' } } } } } };
  const plan = await callClaude({ effort: 'low', schema, signal, system: baseSystem('팀장 Claude', proj), messages: tidy([...msgs.slice(0, -1), { role: 'user', content:
    `Ki의 요청: """${msgs.at(-1).content}"""\n\n이 일을 팀원에게 나눠 줘. 팀원: gemini(구글 검색 기반 조사·비교·최신 정보), gpt(두 번째 의견·검토·문구 아이디어), image(그림 생성, task에 영어 그림 설명), claude(기획·코딩·글쓰기·정리).\n` +
    `지금 쓸 수 있는 팀원: ${Object.keys(have).filter(k => have[k]).join(', ')}. 쓸 수 없는 팀원은 넣지 마.\n` +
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
  delete ai.draft; delete ai.error;
  const ctl = new AbortController(); busy = ctl; setBusy(true);
  try {
    await runTeam(ai, projOf(chat), tidy(history({ msgs: chat.msgs.slice(0, mi) })), ctl.signal);
    delete ai.status;
    if (S.speak) speak(ai.text);
    updateNotes(chat);
  } catch (e) {
    delete ai.status;
    ai.error = e.name === 'AbortError' ? '멈췄어요.' : friendly(e.message || String(e));
  } finally {
    busy = null; setBusy(false); chat.updated = Date.now(); render(); persist();
  }
}

async function runTeam(ai, proj, msgs, signal) {
  ai.parts = [];
  render();
  let ctx = '';
  for (const st of ai.plan) {
    st.state = 'run'; render();
    try {
      const sys = baseSystem(`${AI[st.ai].name} (AI팀 팀원)`, proj);
      const m = [{ role: 'user', content: `Ki의 원래 요청: """${msgs.at(-1).content}"""\n${ctx ? '\n앞 팀원들의 결과:\n' + ctx + '\n' : ''}\n네가 할 일: ${st.task}` }];
      let out;
      if (st.ai === 'gemini') out = await callGemini({ system: sys, messages: m, signal });
      else if (st.ai === 'gpt') out = await callGpt({ system: sys, messages: m, signal });
      else if (st.ai === 'image') out = { text: st.task, img: await genImage(st.task, signal) };
      else out = await callClaude({ system: sys, messages: m, signal });
      ai.parts.push({ ai: st.ai, task: st.task, ...out });
      ctx += `\n[${AI[st.ai].name}] ${st.ai === 'image' ? '(그림을 만들었음: ' + st.task + ')' : out.text.slice(0, 6000)}\n`;
      st.state = 'done';
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      const why = friendly(e.message);
      // 조사·검토 팀원이 실패하면 Claude가 대신 맡는다 (그림은 대신할 수 없음).
      if (st.ai !== 'image' && st.ai !== 'claude' && S.kClaude) try {
        const out = await callClaude({ system: baseSystem(`Claude (${AI[st.ai].name} 대신)`, proj), search: st.ai === 'gemini', signal, messages: [{ role: 'user', content:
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
  ai.status = '팀장 Claude가 정리하는 중…'; render();
  const fin = await callClaude({ signal, system: baseSystem('팀장 Claude', proj), messages: tidy([...msgs.slice(0, -1), { role: 'user', content:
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
  renderHeader();
  if (!chat || !chat.msgs.length) {
    el.innerHTML = `<div class="hello"><img src="icons/icon-192.png" alt=""><h2>무엇을 함께 만들어 볼까요?</h2><p>아래에서 누구에게 맡길지 고르고, 말하거나 써 주세요.</p>
      <div class="ideas">${['나를 위한 운동 프로그램 만들자', '자산관리 프로그램 이어서 하자', '요즘 인기 있는 가계부 앱 기능 조사해 줘'].map(t => `<button data-idea="${esc(t)}">${esc(t)}</button>`).join('')}</div></div>`;
    return;
  }
  el.innerHTML = chat.msgs.map((m, i) => m.role === 'user' ? `<div class="msg user"><div class="bub">${esc(m.text)}</div></div>` : `
    <div class="msg ai">${who(m.ai)}
      ${m.plan && m.draft ? `<div class="plan"><h3>팀장이 나눈 일 · 확인하고 고친 뒤 '진행'을 눌러 주세요</h3>${m.plan.map((s, j) => `<div class="estep">
          <select data-mi="${i}" data-si="${j}" data-f="ai" aria-label="${j + 1}단계 담당">${['gemini', 'gpt', 'image', 'claude'].map(k => `<option value="${k}"${s.ai === k ? ' selected' : ''}>${esc(AI[k].name)}</option>`).join('')}</select>
          <textarea data-mi="${i}" data-si="${j}" data-f="task" rows="2" aria-label="${j + 1}단계 할 일">${esc(s.task)}</textarea>
          <button type="button" class="btn" data-del="${i}:${j}" aria-label="${j + 1}단계 빼기">빼기</button></div>`).join('')}
        <div class="row"><button type="button" class="btn" data-add="${i}">+ 단계 추가</button><button type="button" class="btn pri" data-go="${i}">진행</button></div></div>` : ''}
      ${m.plan && !m.draft ? `<div class="plan"><h3>팀장이 나눈 일</h3>${m.plan.map(s => `<div class="step ${s.state}"><span class="st">${ICON[s.state]}</span><span><b>${esc(AI[s.ai]?.name)}</b>${s.sub ? ' <small>(Claude가 대신함)</small>' : ''} ${esc(s.task)}</span></div>`).join('')}</div>` : ''}
      ${(m.parts || []).map(p => `<details class="part"${p.error ? " open" : ""}><summary>${esc(AI[p.ai]?.name)}의 결과 보기${p.note ? ' (대신함)' : ''}</summary>${p.note ? `<p class="note">${esc(p.note)}</p>` : ''}${p.error ? `<p class="err">${esc(p.error)}</p>` : img(p.img) + md(p.ai === 'image' ? '' : p.text)}${srcs(p.sources)}</details>`).join('')}
      <div class="body">${img(m.img)}${m.text ? md(m.text) : ''}</div>
      ${m.status ? `<div class="think">${esc(m.status)}</div>` : ''}
      ${m.error ? `<p class="err">${esc(m.error)}</p>` : ''}
      ${srcs(m.sources)}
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
function renderModes() {
  $('modes').innerHTML = MODES.map(([k, t]) => `<button type="button" data-mode="${k}" aria-pressed="${D.mode === k}"><span class="dot" style="background:${AI[k].color}"></span>${t}</button>`).join('');
  $('hint').textContent = { claude: 'Claude가 혼자 처음부터 끝까지 해요.', team: '팀장 Claude가 Gemini, ChatGPT에게 잘하는 일을 나눠 맡겨요.', gemini: 'Gemini가 구글 검색으로 조사해서 답해요.', gpt: 'ChatGPT가 답해요.', image: 'ChatGPT가 그림을 그려요.' }[D.mode];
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

// ---------- 음성 ----------
const plain = s => (s || '').replace(/```[\s\S]*?```/g, ' 코드는 화면에서 확인해 주세요. ').replace(/[#*_`>|-]+/g, ' ').replace(/\[(.*?)\]\(.*?\)/g, '$1');
function speak(t) {
  if (!('speechSynthesis' in window)) return;
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(plain(t).slice(0, 4000)); u.lang = 'ko-KR';
  const v = speechSynthesis.getVoices().find(v => v.lang?.startsWith('ko')); if (v) u.voice = v;
  speechSynthesis.speak(u);
}
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
let rec = null;
function toggleMic() {
  if (!SR) { $('hint').textContent = '이 브라우저는 앱 안 음성 입력을 지원하지 않아요. 키보드의 마이크 버튼(Windows는 Windows 키 + H)을 써 주세요.'; return; }
  if (rec) { rec.stop(); return; }
  rec = new SR(); rec.lang = 'ko-KR'; rec.interimResults = true; rec.continuous = false;
  const base = $('input').value ? $('input').value + ' ' : '';
  rec.onresult = e => { $('input').value = base + [...e.results].map(r => r[0].transcript).join(''); grow(); };
  rec.onend = () => { $('mic').classList.remove('on'); rec = null; if (S.autoSend && $('input').value.trim()) submit(); };
  rec.onerror = e => { $('hint').textContent = e.error === 'not-allowed' ? '마이크 사용을 허용해 주세요.' : '음성 입력이 멈췄어요. 다시 눌러 주세요.'; };
  $('mic').classList.add('on'); rec.start();
}

// ---------- 설정 ----------
const F = ['kClaude', 'mClaude', 'kGemini', 'mGemini', 'kGpt', 'mGpt', 'mImg'];
function openSet() { for (const f of F) $(f).value = S[f] || ''; $('wClaude').checked = !!S.wClaude; $('autoSend').checked = !!S.autoSend; $('testOut').textContent = ''; $('set').showModal(); }
function readSet() { for (const f of F) S[f] = $(f).value.trim(); S.wClaude = $('wClaude').checked; S.autoSend = $('autoSend').checked; saveSettings(); }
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
    const im = all.filter(i => /image/.test(i));
    fill('lGpt', txt); fill('lImg', im);
    if (!txt.includes(S.mGpt) && txt.length) S.mGpt = txt[0];
    if (!im.includes(S.mImg) && im.length) S.mImg = im[0];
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
  $('modes').addEventListener('click', e => { const b = e.target.closest('[data-mode]'); if (b) { D.mode = b.dataset.mode; renderModes(); persist(); } });
  $('chat').addEventListener('click', e => {
    const id = e.target.closest('[data-idea]'); if (id) { $('input').value = id.dataset.idea; grow(); $('input').focus(); }
    const c = e.target.closest('[data-copy]'); if (c) copy(curChat().msgs[c.dataset.copy].text, c);
    const s = e.target.closest('[data-say]'); if (s) speak(curChat().msgs[s.dataset.say].text);
    const del = e.target.closest('[data-del]'); if (del) { const [a, b] = del.dataset.del.split(':').map(Number); curChat().msgs[a].plan.splice(b, 1); render(); persist(); }
    const add = e.target.closest('[data-add]'); if (add) { curChat().msgs[add.dataset.add].plan.push({ ai: 'claude', task: '', state: 'wait' }); render(); persist(); }
    const go = e.target.closest('[data-go]'); if (go) runPlan(Number(go.dataset.go));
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
