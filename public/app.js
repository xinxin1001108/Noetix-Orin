'use strict';

/**
 * Noetix-Orin 实时听辨工作台
 * 链路：扬声器回路 + 本地 Whisper 转写 → SSE 推送 → 调用用户配置的大模型 API → 流式口述回答
 * 上传的 PPT/PDF/Word 仅作为模型了解「我的毕设做了什么」的上下文。
 */

const $ = (id) => document.getElementById(id);
// 由 Electron 悬浮窗 preload 注入；普通浏览器中为 null
const desktop = window.desktopAPI || null;

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(location.hostname);
const urlRoom = new URLSearchParams(location.search).get('room');
function resolveRoom() {
  if (LOCAL_HOST && !urlRoom) return ''; // 本机保持默认房间，兼容不带参数的旧代理
  const saved = localStorage.getItem('defense.room');
  const room = (urlRoom || saved || Math.random().toString(36).slice(2, 8))
    .replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
  localStorage.setItem('defense.room', room);
  return room;
}
const ROOM = resolveRoom();
let ACCESS_TOKEN = localStorage.getItem('defense.accessToken') || '';
let PUBLIC_URL = '';
let authPrompted = false;

const state = {
  docs: [],
  selected: new Set(),
  settings: null,
  generating: false,
  abortController: null,
  lastSources: [],
  lastAnswerText: '',
  // 默认直接使用浏览器麦克风，打开页面即可开始识别；扬声器回路仍可手动切换。
  listenSource: 'mic',
  listenEngine: 'browser',
  transcriptHistory: [],
  listening: false,
  paused: false,
  listener: null,
  lastAsr: null,
  capturing: false,
  partialText: '',
};

function toast(message, isError = false) {
  const el = $('toast');
  el.textContent = message;
  el.className = `toast${isError ? ' error' : ''}`;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, 4200);
}

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderMarkdown(text) {
  const lines = escapeHtml(text).split('\n');
  let html = '';
  let inList = false;
  const closeList = () => { if (inList) { html += '</ul>'; inList = false; } };
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (/^###\s+/.test(line)) { closeList(); html += `<h3>${line.replace(/^###\s+/, '')}</h3>`; continue; }
    if (/^##\s+/.test(line)) { closeList(); html += `<h2>${line.replace(/^##\s+/, '')}</h2>`; continue; }
    if (/^>\s?/.test(line)) { closeList(); html += `<blockquote>${line.replace(/^>\s?/, '')}</blockquote>`; continue; }
    if (/^[-*•]\s+/.test(line)) {
      if (!inList) { html += '<ul>'; inList = true; }
      html += `<li>${line.replace(/^[-*•]\s+/, '')}</li>`;
      continue;
    }
    if (/^\d+[.、]\s*/.test(line)) {
      if (!inList) { html += '<ul>'; inList = true; }
      html += `<li>${line}</li>`;
      continue;
    }
    if (!line.trim()) { closeList(); continue; }
    closeList();
    html += `<p>${line.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/`([^`]+)`/g, '<code>$1</code>')}</p>`;
  }
  closeList();
  return html;
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function authHeaders(extra = {}) {
  const headers = { ...extra };
  if (ACCESS_TOKEN) headers['x-access-token'] = ACCESS_TOKEN;
  if (ROOM) headers['x-room'] = ROOM;
  return headers;
}

async function api(url, options = {}) {
  const res = await fetch(url, { ...options, headers: authHeaders(options.headers) });
  if (res.status === 401 && !authPrompted) {
    authPrompted = true;
    const input = window.prompt('该站点启用了访问口令，请输入后继续（由部署者提供）：');
    if (input && input.trim()) {
      ACCESS_TOKEN = input.trim();
      localStorage.setItem('defense.accessToken', ACCESS_TOKEN);
    }
    authPrompted = false;
    if (input && input.trim()) return api(url, options);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `请求失败（${res.status}）`);
  return data;
}

// ---------- 初始化 ----------
async function init() {
  bindEvents();
  initListening();
  initWindowBar();
  await Promise.all([loadSettings(), loadDocs(), loadHealth()]);
  refreshAccessUI();
}

async function loadHealth() {
  const h = await api('/api/health');
  PUBLIC_URL = h.access?.publicUrl || '';
  updateStatus(h);
}

/** 房间码、分享链接与「本地回环代理」启动命令：按当前访问地址自动生成。 */
function refreshAccessUI() {
  // 线上分享链接的 sharecode 是访问凭据：必须原样带给本机回环代理，否则推送会被网关拒绝
  const shareCode = new URLSearchParams(location.search).get('sharecode');
  const base = PUBLIC_URL || location.origin;
  let origin = base;
  if (shareCode) origin = `${base}?sharecode=${encodeURIComponent(shareCode)}`;
  // Windows 一键脚本优先（自动探测 Python / 装依赖 / cd 到项目根目录），python 命令作为备用
  let cmd = '.\\start-loopback.bat'; // CMD 与 PowerShell 都从当前目录执行
  let pyCmd = 'python tools/loopback_whisper.py';
  const args = [];
  if (!LOCAL_HOST || PUBLIC_URL) args.push(`--url "${origin}"`);
  if (ROOM) args.push(`--room ${ROOM}`);
  if (ACCESS_TOKEN) args.push(`--token ${ACCESS_TOKEN}`);
  if (args.length) {
    cmd += ` ${args.join(' ')}`;
    pyCmd += ` ${args.join(' ')}`;
  }
  $('loopbackCmd').textContent = cmd;
  if ($('loopbackCmdPython')) $('loopbackCmdPython').textContent = pyCmd;

  const badge = $('roomBadge');
  const hint = $('roomHint');
  if (ROOM) {
    badge.hidden = false;
    badge.textContent = `房间 ${ROOM}`;
    hint.hidden = false;
    hint.textContent = `线上多人可用：把这个房间的链接发给同学/评委，各自使用自己的房间码；本机代理命令已带上 --room ${ROOM}，转写只会推给同房间的页面，互不串台。`;
  } else if (LOCAL_HOST) {
    badge.hidden = false;
    badge.textContent = '本机 / 局域网';
    hint.hidden = false;
    hint.textContent = '服务已监听 0.0.0.0：同一局域网可用 http://<你的内网IP>:3000 打开；要让外网所有人访问，请按 README 的「上线与多人使用」发布并复制分享链接。';
  }
}

function currentShareUrl() {
  const u = new URL(location.href); // 保留 sharecode 等访问凭据
  if (ROOM) u.searchParams.set('room', ROOM);
  else u.searchParams.delete('room');
  return u.toString();
}

function updateStatus(h) {
  const real = h.mode === 'llm';
  $('statusPill').className = `status-pill${real ? '' : ' demo'}`;
  $('statusText').textContent = real ? `大模型就绪 · ${h.models.main}` : '演示模式 · 未调用 API';
  const badge = $('apiState');
  badge.className = `api-state ${real ? 'online' : 'offline'}`;
  badge.textContent = real ? `真实 API · ${h.models.main}` : '演示模式 · 请填入 API Key';
  $('switchApiBtn').hidden = real;
}

async function loadSettings() {
  const s = await api('/api/settings');
  state.settings = s;
  $('apiBaseUrl').value = s.apiBaseUrl || '';
  $('model').value = s.model || '';
  $('visionModel').value = s.visionModel || '';
  $('apiKey').value = '';
  $('apiKey').placeholder = s.hasApiKey ? `已保存：${s.apiKeyMasked}（留空表示不修改）` : 'sk-...';
  $('temperature').value = s.temperature ?? 0.6;
  $('temperatureVal').textContent = s.temperature ?? 0.6;
  $('maxTokens').value = s.maxTokens ?? 1600;
  $('answerWordLimit').value = s.answerWordLimit ?? 700;
  $('demoMode').checked = Boolean(s.demoMode);
  $('jsonMode').checked = Boolean(s.jsonMode);
  $('useMaxCompletionTokens').checked = Boolean(s.useMaxCompletionTokens);
  $('customSystemPrompt').value = s.customSystemPrompt || '';
  $('asrBaseUrl').value = s.asrBaseUrl || '';
  $('asrModel').value = s.asrModel || '';
  $('autoAnswerToggle').checked = s.autoAnswer !== false;
  $('speakAnswerToggle').checked = Boolean(s.speakAnswer);
  state.listenEngine = s.asrEngine === 'api' ? 'api' : 'browser';
  syncListenEngineUI();
}

async function loadDocs() {
  state.docs = await api('/api/documents');
  const known = new Set(state.docs.map((d) => d.id));
  for (const id of Array.from(state.selected)) if (!known.has(id)) state.selected.delete(id);
  if (!state.selected.size) state.docs.forEach((d) => state.selected.add(d.id));
  renderDocs();
}

function renderDocs() {
  $('docCount').textContent = `${state.docs.length} 份`;
  $('selectAllDocs').checked = state.docs.length > 0 && state.selected.size === state.docs.length;
  const list = $('docList');
  if (!state.docs.length) {
    list.innerHTML = '<div class="empty-hint">上传论文、PPT 或开题报告后，模型会据此知道你做了什么。</div>';
    return;
  }
  list.innerHTML = state.docs.map((d) => `
    <div class="doc-item">
      <div class="doc-item-top">
        <input type="checkbox" data-doc-id="${d.id}" ${state.selected.has(d.id) ? 'checked' : ''} />
        <span class="doc-name">${escapeHtml(d.name)}</span>
        <span class="ext-badge ${d.ext.replace('.', '')}">${d.ext.replace('.', '')}</span>
      </div>
      <div class="doc-meta">${d.pages} 页/节 · ${d.charCount} 字 · ${formatSize(d.size)}</div>
      <div class="doc-preview">${escapeHtml(d.preview || '')}</div>
      <div class="doc-actions">
        <button class="link-btn" data-action="view" data-doc-id="${d.id}">查看解析</button>
        <button class="link-btn" data-action="delete" data-doc-id="${d.id}">删除</button>
      </div>
    </div>`).join('');
}

async function uploadFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  const status = $('uploadStatus');
  status.innerHTML = files.map((f) => `<div class="upload-item"><span>解析中：${escapeHtml(f.name)}</span><span>…</span></div>`).join('');
  const form = new FormData();
  files.forEach((f) => form.append('files', f));
  try {
    const data = await api('/api/documents/upload', { method: 'POST', body: form });
    status.innerHTML = data.results.map((r) =>
      r.ok
        ? `<div class="upload-item"><span>已解析：${escapeHtml(r.name)}</span><span style="color:var(--success)">${r.pages} 页 / ${r.charCount} 字</span></div>`
        : `<div class="upload-item error"><span>失败：${escapeHtml(r.name)}</span><span>${escapeHtml(r.error)}</span></div>`
    ).join('');
    await loadDocs();
    if (data.okCount) toast(`成功解析 ${data.okCount} 份文件${data.failCount ? `，${data.failCount} 份失败` : ''}`);
  } catch (err) {
    status.innerHTML = '';
    toast(err.message, true);
  } finally {
    $('fileInput').value = '';
    setTimeout(() => { status.innerHTML = ''; }, 9000);
  }
}

async function viewDoc(id) {
  try {
    const data = await api(`/api/documents/${id}/content`);
    $('docModalTitle').textContent = `${data.name} · 解析内容`;
    $('docModalBody').innerHTML = data.pages.map((p) => `
      <div class="doc-content-page"><h3>${escapeHtml(p.location)}</h3><pre>${escapeHtml(p.text)}</pre></div>`).join('');
    $('docModal').hidden = false;
  } catch (err) { toast(err.message, true); }
}

// ---------- 真实大模型流式回答 ----------
/** 通用 SSE 解析：/api/chat 与 /api/vision 共用，按 event 名分发。 */
async function consumeSSE(res, handlers = {}) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf8');
  let buffer = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split('\n\n');
    buffer = blocks.pop() || '';
    for (const block of blocks) {
      let event = 'message';
      let data = '';
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data += line.slice(5).trim();
      }
      if (!data) continue;
      let payload;
      try { payload = JSON.parse(data); } catch (_) { continue; }
      if (handlers[event]) handlers[event](payload);
    }
  }
}

/**
 * 流式渲染器：吐字阶段只做「文本节点增量追加」，不重建 DOM、不反复解析 Markdown。
 * 旧实现每个 delta 都 innerHTML = renderMarkdown(full) 并强制滚到底、结束时又跳回顶部，
 * 高频重排 + 滚动位置来回跳，就是页面「抽搐」的根源。
 */
const streamView = {
  active: false,
  node: null,
  pending: '',
  raf: 0,
  text: '',
  follow: true,
  stopped: false,
};
// 每次生成分配一个序号：老师连续提问时，旧请求的收尾逻辑不能改动新请求的 UI 状态
let generationSeq = 0;

function setGenerating(flag) {
  state.generating = flag;
  document.body.classList.toggle('generating', flag);
  $('stopBtn').disabled = !flag;
}

function beginStream(modelLabel) {
  if (streamView.raf) { cancelAnimationFrame(streamView.raf); streamView.raf = 0; }
  streamView.active = true;
  streamView.stopped = false;
  streamView.text = '';
  streamView.pending = '';
  streamView.follow = true;
  const body = $('answerBody');
  body.innerHTML = '<div class="stream-text" id="streamText"></div>';
  streamView.node = $('streamText');
  body.scrollTop = 0;
  if (modelLabel) $('answerModelTag').textContent = modelLabel;
}

/** 按帧合批追加，一帧最多一次 DOM 变更；用户手动上滚后不再自动跟随。 */
function appendStream(text) {
  if (!streamView.active || !text) return;
  streamView.text += text;
  streamView.pending += String(text);
  if (streamView.raf) return;
  streamView.raf = requestAnimationFrame(() => {
    streamView.raf = 0;
    if (!streamView.active || !streamView.pending || !streamView.node) return;
    const chunk = streamView.pending;
    streamView.pending = '';
    streamView.node.appendChild(document.createTextNode(chunk));
    if (streamView.follow) {
      const body = $('answerBody');
      body.scrollTop = body.scrollHeight;
    }
  });
}

/** 收尾：一次完整 Markdown 渲染，并保持当前阅读位置（不再跳回顶部）。 */
function finishStream() {
  if (!streamView.active) return '';
  if (streamView.raf) { cancelAnimationFrame(streamView.raf); streamView.raf = 0; }
  if (streamView.pending && streamView.node) {
    streamView.node.appendChild(document.createTextNode(streamView.pending));
    streamView.pending = '';
  }
  streamView.active = false;
  const text = streamView.text;
  const body = $('answerBody');
  const top = body.scrollTop;
  if (text) body.innerHTML = renderMarkdown(text);
  body.scrollTop = top;
  streamView.node = null;
  state.lastAnswerText = text;
  return text;
}

function stopGeneration() {
  if (!state.generating) return;
  streamView.stopped = true;
  state.abortController?.abort();
  toast('已停止生成，保留当前已输出内容');
}

function setAnswerText(text, modelLabel) {
  if (streamView.active) finishStream();
  if (modelLabel) $('answerModelTag').textContent = modelLabel;
  $('answerBody').innerHTML = text ? renderMarkdown(text) : '<div class="placeholder">已清空回答。</div>';
}

function renderSources(sources) {
  state.lastSources = sources || [];
  const bar = $('sourcesBar');
  if (!sources || !sources.length) { bar.hidden = true; bar.innerHTML = ''; return; }
  bar.hidden = false;
  bar.innerHTML = '<span class="sources-label">依据材料：</span>' +
    sources.slice(0, 10).map((s) => `<span class="source-chip">${escapeHtml(s.docName)} · ${escapeHtml(s.location)}</span>`).join('');
}

function speakText(text) {
  if (!('speechSynthesis' in window)) return;
  const clean = String(text || '')
    .replace(/（来源：[^）]*）/g, '')
    .replace(/[#*`>【】]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1500);
  if (!clean) return;
  try {
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(clean);
    u.lang = 'zh-CN';
    u.rate = 1.05;
    window.speechSynthesis.speak(u);
  } catch (_) { /* 浏览器不支持朗读时忽略 */ }
}

async function generate(question) {
  const q = String(question || '').trim();
  if (state.generating) {
    // 老师连续提问时，取消上一题的生成，优先回答最新问题
    state.abortController?.abort();
  }
  const controller = new AbortController();
  const myId = ++generationSeq;
  state.abortController = controller;
  setGenerating(true);
  $('answerModeBadge').textContent = '实时听辨';
  $('answerQuestion').hidden = !q;
  $('answerQuestion').textContent = q ? `老师提问：${q}` : '';
  beginStream('连接中…');
  renderSources([]);
  let full = '';
  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ mode: 'qa', question: q, documentIds: Array.from(state.selected), live: true, asr: state.lastAsr }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `服务错误（${res.status}）`);
    }
    await consumeSSE(res, {
      meta: (payload) => {
        $('answerModelTag').textContent = payload.model;
        renderSources(payload.excerpts);
        if (payload.demoMode) setListenStatus('警告：当前为演示模式，未调用真实 API', 'error');
      },
      delta: (payload) => {
        full += payload.content || '';
        appendStream(payload.content || '');
      },
      error: (payload) => {
        toast(payload.message || '生成失败', true);
        if (!full) setAnswerText(`> 生成失败：${payload.message}`, '');
      },
    });
  } catch (err) {
    if (err.name !== 'AbortError') {
      toast(err.message, true);
      if (!full) setAnswerText(`> 请求失败：${err.message}`, '');
    }
  } finally {
    if (myId === generationSeq) {
      finishStream();
      if (full && $('speakAnswerToggle').checked && !streamView.stopped) speakText(full);
      setGenerating(false);
      state.abortController = null;
    }
  }
}

// ---------- 设置 ----------
function openSettings() {
  loadSettings();
  $('testResult').hidden = true;
  $('settingsModal').hidden = false;
}

async function saveSettings() {
  const payload = {
    apiBaseUrl: $('apiBaseUrl').value.trim(),
    model: $('model').value.trim(),
    visionModel: $('visionModel').value.trim(),
    temperature: Number($('temperature').value),
    maxTokens: Number($('maxTokens').value),
    answerWordLimit: Number($('answerWordLimit').value),
    demoMode: $('demoMode').checked,
    jsonMode: $('jsonMode').checked,
    useMaxCompletionTokens: $('useMaxCompletionTokens').checked,
    customSystemPrompt: $('customSystemPrompt').value,
    asrEngine: state.listenEngine,
    asrBaseUrl: $('asrBaseUrl').value.trim(),
    asrModel: $('asrModel').value.trim(),
    autoAnswer: $('autoAnswerToggle').checked,
    speakAnswer: $('speakAnswerToggle').checked,
  };
  const key = $('apiKey').value.trim();
  if (key) payload.apiKey = key;
  try {
    await api('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    await loadSettings();
    updateStatus(await api('/api/health'));
    toast('设置已保存，回答将调用你的 API');
    $('settingsModal').hidden = true;
  } catch (err) { toast(err.message, true); }
}

async function testConnection() {
  const btn = $('testConnBtn');
  const box = $('testResult');
  btn.disabled = true;
  btn.textContent = '测试中…';
  box.hidden = true;
  try {
    const key = $('apiKey').value.trim();
    await api('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        apiBaseUrl: $('apiBaseUrl').value.trim(),
        model: $('model').value.trim(),
        demoMode: false,
        ...(key ? { apiKey: key } : {}),
      }),
    });
    const r = await api('/api/test-connection', { method: 'POST' });
    box.className = `test-result ${r.ok ? 'ok' : 'fail'}`;
    box.textContent = `${r.ok ? '连接成功' : '连接失败'}｜模型：${r.model}｜${r.message}`;
    box.hidden = false;
    updateStatus(await api('/api/health'));
  } catch (err) {
    box.className = 'test-result fail';
    box.textContent = err.message;
    box.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = '测试连接';
  }
}

// ---------- 实时听辨 ----------
function setListenStatus(text, kind = '') {
  const el = $('listenStatus');
  el.textContent = text;
  el.className = `listen-status${kind ? ` ${kind}` : ''}`;
}

function renderLevel(rms) {
  const bars = $('levelMeter').children;
  const level = Math.min(1, Math.max(0, rms * 320));
  $('levelMeter').classList.toggle('active', level > 0.08);
  for (let i = 0; i < bars.length; i++) {
    const threshold = (i + 1) / bars.length;
    bars[i].style.height = `${3 + Math.round((level >= threshold ? 12 : Math.max(0, level / threshold) * 12))}px`;
  }
}

function syncListenEngineUI() {
  document.querySelectorAll('#asrEngineGroup .seg').forEach((s) => s.classList.toggle('active', s.dataset.engine === state.listenEngine));
  if (state.listener) state.listener.setEngine(state.listenEngine);
  $('asrEngineGroup').hidden = state.listenSource !== 'mic';
  $('loopbackGuide').hidden = state.listenSource !== 'loopback';
}

function friendlyListenError(message) {
  const raw = String(message || '监听异常');
  if (/network|浏览器语音识别出错/i.test(raw)) {
    return '浏览器在线语音识别连不上（需要访问外部服务）。请切回「扬声器回路 + 本地 Whisper」并启动回环代理，这是本系统的主用方案。';
  }
  return raw;
}

function toggleFocusMode(force) {
  const on = typeof force === 'boolean' ? force : !document.body.classList.contains('focus-mode');
  document.body.classList.toggle('focus-mode', on);
  const btn = $('focusModeBtn');
  btn.textContent = on ? '退出专注' : '专注模式';
  btn.className = on ? 'btn btn-primary btn-sm' : 'btn btn-ghost btn-sm';
  if (on) $('answerBody').scrollTop = 0;
}

function syncPauseUI() {
  const btn = $('pauseListenBtn');
  if (!btn) return;
  btn.hidden = !state.listening;
  btn.textContent = state.paused ? '继续听辨' : '暂停听辨';
  btn.className = state.paused ? 'btn btn-primary btn-sm' : 'btn btn-ghost btn-sm';
}

function renderTranscriptHistory() {
  const list = $('transcriptHistory');
  if (!state.transcriptHistory.length) { list.innerHTML = ''; return; }
  list.innerHTML = state.transcriptHistory.map((item, i) =>
    `<button class="transcript-chip${item.text === $('transcriptInput').value ? ' active' : ''}" data-transcript-index="${i}" title="${escapeHtml(item.text)}">${escapeHtml(item.text.slice(0, 46))}${item.text.length > 46 ? '…' : ''}</button>`
  ).join('');
}

function clearPartialUI() {
  state.partialText = '';
  $('transcriptInput').classList.remove('partial-text');
}

/** 说话过程中的草稿文字：即时显示，但绝不触发大模型作答。 */
function showPartialTranscript(text) {
  if (state.paused || !state.listening) return;
  let clean = String(text || '').trim();
  // 重复幻觉草稿不上屏，避免「卫生、卫生…」这类短语句反复刷新转写框
  if (window.DefenseQuality?.isPromptLeak(clean) || window.DefenseQuality?.isRepetitionLoop(clean)) clean = '';
  state.partialText = clean;
  setListenStatus(clean ? `正在听：${clean.slice(-42)}` : '正在聆听老师说话…', 'live');
  const input = $('transcriptInput');
  // 用户正在手动改转写文本时不覆盖，避免光标跳动
  if (document.activeElement !== input) {
    input.value = clean;
    input.classList.toggle('partial-text', Boolean(clean));
  }
}

function onTranscript(text, source, meta = null) {
  if (state.paused) return;
  // 前端最后一道防线：任何来源（浏览器识别 / API 转写 / 回环代理）的循环幻觉都不触发作答
  if (window.DefenseQuality?.isPromptLeak(text) || window.DefenseQuality?.isRepetitionLoop(text)) {
    setListenStatus('已过滤一段重复的识别噪声，未触发生成', 'live');
    clearPartialUI();
    return;
  }
  clearPartialUI();
  const label = { browser: '浏览器识别', api: 'API 转写', file: '音频文件', loopback: '回环代理', 'loopback-whisper': '本地 Whisper' }[source] || '转写';
  const low = meta?.confidence === 'low';
  state.lastAsr = low ? {
    confidence: 'low',
    candidates: (meta.candidates || []).slice(0, 3),
    terms: (meta.terms || []).slice(0, 60),
  } : null;
  const quality = $('asrQuality');
  quality.hidden = !low;
  if (low) {
    quality.className = 'asr-quality low';
    quality.textContent = meta?.preciseUsed ? '识别不确定 · 已高精度复核' : '识别不确定';
    quality.title = '模糊发音已触发高精度复核，回答生成时也会让模型结合术语表消歧；可点「AI 校正转写」核对';
  }
  setListenStatus(`${label}：${text.slice(0, 32)}${text.length > 32 ? '…' : ''}`);
  $('transcriptInput').value = text;
  state.transcriptHistory.unshift({ text, source, at: new Date().toISOString() });
  state.transcriptHistory = state.transcriptHistory.slice(0, 30);
  renderTranscriptHistory();
  if ($('autoAnswerToggle').checked) generate(text);
  else toast('已识别到老师提问，可点「用这段文字生成回答」');
}

async function correctTranscript() {
  const text = $('transcriptInput').value.trim();
  if (!text) return toast('暂无转写文本', true);
  const btn = $('correctTranscriptBtn');
  btn.disabled = true;
  btn.textContent = '校正中…';
  try {
    const r = await api('/api/listening/correct', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text,
        candidates: state.lastAsr?.candidates || [],
        terms: state.lastAsr?.terms || [],
      }),
    });
    const corrected = r.corrected || text;
    $('transcriptInput').value = corrected;
    state.lastAsr = null;
    $('asrQuality').hidden = true;
    toast('已结合答辩术语表校正转写');
    if ($('autoAnswerToggle').checked) generate(corrected);
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = 'AI 校正转写';
  }
}

async function copyShareLink() {
  const link = currentShareUrl();
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(link);
    toast(`分享链接已复制：${link}`);
  } else toast(link);
}

function initListening() {
  state.listener = new window.DefenseListening({
    onStatus: (text) => setListenStatus(text, 'live'),
    onLevel: renderLevel,
    onTranscript,
    onPartial: showPartialTranscript,
    room: ROOM,
    accessToken: ACCESS_TOKEN,
    onError: (err) => {
      const msg = friendlyListenError(err?.message);
      setListenStatus(msg, 'error');
      toast(msg, true);
    },
  });
  state.listener.setEngine(state.listenEngine);
  state.listener.connectLoopback((agent) => {
    const el = $('loopbackState');
    if (agent?.online) {
      const model = String(agent.model || '').split(/[\\/]/).pop();
      el.textContent = `本地 Whisper 代理：已连接${model ? ` · ${model}` : ''}${agent.backend ? ` (${agent.backend})` : ''}`;
      el.className = 'loopback-state online';
    } else {
      el.textContent = '本地 Whisper 代理：未启动';
      el.className = 'loopback-state';
    }
  });
}

function enterListeningState() {
  state.listening = true;
  state.paused = false;
  $('listenStartBtn').textContent = '停止监听';
  $('listenStartBtn').className = 'btn btn-ghost';
  syncPauseUI();
}

function toggleListening() {
  if (state.listening) {
    state.listener.setActive(false);
    state.listener.stop();
    state.listening = false;
    state.paused = false;
    clearPartialUI();
    $('listenStartBtn').textContent = state.listenSource === 'loopback' ? '开始听辨' : '开始监听老师说话';
    $('listenStartBtn').className = 'btn btn-primary';
    syncPauseUI();
    setListenStatus('已停止监听');
    return;
  }
  if (state.listenSource === 'loopback') {
    const online = $('loopbackState').classList.contains('online');
    state.listener.setActive(true);
    state.listener.setPaused(false);
    enterListeningState();
    setListenStatus(online ? '本地 Whisper 已连接，等待老师说话…' : '请先在终端启动本地 Whisper 回环代理（见上方命令）', online ? 'live' : 'error');
    return;
  }
  state.listener.start().then(() => {
    enterListeningState();
  }).catch((err) => {
    const msg = friendlyListenError(err?.message);
    setListenStatus(msg, 'error');
    toast(msg, true);
  });
}

function togglePause() {
  if (!state.listening) return;
  state.paused = !state.paused;
  state.listener.setPaused(state.paused);
  if (state.paused) clearPartialUI();
  syncPauseUI();
  setListenStatus(state.paused ? '已暂停听辨：不再接收提问，也不会生成回答' : '已继续听辨，等待老师说话…', state.paused ? '' : 'live');
}

// ---------- 一键截屏识图 ----------
/** 把截图压到 ≤1600px 的 JPEG，控制请求体积，保证首字延迟。 */
function compressImage(dataUrl, maxEdge = 1600, quality = 0.82) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      try {
        const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth, img.naturalHeight));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', quality));
      } catch (err) { reject(new Error(`截图压缩失败：${err.message}`)); }
    };
    img.onerror = () => reject(new Error('截图内容读取失败，请重试。'));
    img.src = dataUrl;
  });
}

/** 普通浏览器环境：用 getDisplayMedia 取一帧，抓帧瞬间隐藏自身页面。 */
async function captureScreenViaBrowser() {
  if (!navigator.mediaDevices?.getDisplayMedia) {
    throw new Error('当前环境不支持屏幕捕获：请用桌面悬浮窗（start-window.bat）或 Chrome / Edge 打开。');
  }
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 1 }, audio: false });
  const track = stream.getVideoTracks()[0];
  const video = document.createElement('video');
  video.srcObject = stream;
  video.muted = true;
  try {
    await video.play();
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    document.body.classList.add('capture-hide');
    await new Promise((r) => setTimeout(r, 140));
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth || 1280;
    canvas.height = video.videoHeight || 720;
    canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png');
  } finally {
    document.body.classList.remove('capture-hide');
    try { track.stop(); } catch (_) { /* ignore */ }
    video.srcObject = null;
  }
}

function renderCapturePreview(image) {
  $('captureThumb').src = image;
  $('capturePreview').hidden = false;
  $('captureMeta').textContent = '已交给多模态模型读图';
}

/** 与 generate 共用回答区：一次多模态调用、流式吐字、写历史。 */
async function generateFromScreenshot(image) {
  // 老师口头补充（如「看第二问」）可写在转写框里，一起交给模型
  const note = $('transcriptInput').value.trim().slice(0, 500);
  if (state.generating) state.abortController?.abort();
  const controller = new AbortController();
  const myId = ++generationSeq;
  state.abortController = controller;
  setGenerating(true);
  $('answerModeBadge').textContent = '截屏识图';
  $('answerQuestion').hidden = true;
  renderCapturePreview(image);
  beginStream('读图中…');
  renderSources([]);
  let full = '';
  try {
    const res = await fetch('/api/vision', {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ image, note, documentIds: Array.from(state.selected) }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `服务错误（${res.status}）`);
    }
    await consumeSSE(res, {
      meta: (payload) => {
        $('answerModelTag').textContent = payload.model;
        renderSources(payload.excerpts);
        $('captureMeta').textContent = `${payload.modeLabel || '截屏识图'} · ${payload.model}`;
      },
      delta: (payload) => {
        full += payload.content || '';
        appendStream(payload.content || '');
      },
      error: (payload) => {
        toast(payload.message || '识图失败', true);
        if (!full) setAnswerText(`> 识图失败：${payload.message}`, '');
      },
    });
  } catch (err) {
    if (err.name !== 'AbortError') {
      toast(err.message, true);
      if (!full) setAnswerText(`> 请求失败：${err.message}`, '');
    }
  } finally {
    if (myId === generationSeq) {
      finishStream();
      if (full && $('speakAnswerToggle').checked && !streamView.stopped) speakText(full);
      setGenerating(false);
      state.abortController = null;
    }
  }
}

async function captureScreenshot() {
  if (state.capturing) return;
  state.capturing = true;
  $('screenshotBtn').disabled = true;
  $('screenshotBtnInline').disabled = true;
  try {
    // 桌面壳用 desktopCapturer 直接取屏（无弹窗、且窗口已从录屏捕获中排除）；
    // 普通浏览器退回 getDisplayMedia。
    const raw = desktop ? await desktop.captureScreen() : await captureScreenViaBrowser();
    if (!raw) throw new Error('没有取到屏幕画面，请重试。');
    const image = await compressImage(raw);
    await generateFromScreenshot(image);
  } catch (err) {
    if (err?.name === 'NotAllowedError' || /取消|Permission denied/i.test(err?.message || '')) {
      toast('已取消截屏');
    } else {
      toast(err.message || '截屏失败', true);
    }
  } finally {
    state.capturing = false;
    $('screenshotBtn').disabled = false;
    $('screenshotBtnInline').disabled = false;
  }
}

// ---------- 桌面悬浮窗控制条 ----------
async function initWindowBar() {
  if (!desktop) return;
  $('windowBar').hidden = false;
  document.body.classList.add('desktop-window');
  // 每个窗口自己决定房间码：回写主进程，重启后与页面生成的代理命令始终是同一个房间
  try { await desktop.setRoom(ROOM); } catch (_) { /* 老版本壳没有该接口 */ }
  const roomTag = $('windowRoom');
  if (roomTag) roomTag.textContent = ROOM ? `房间 ${ROOM}` : '默认房间';
  let st = {};
  try { st = await desktop.getState() || {}; } catch (_) { /* 用默认值 */ }
  const opacity = Math.round((Number(st.opacity) || 0.96) * 100);
  $('winAlwaysOnTop').checked = st.alwaysOnTop !== false;
  $('winStealth').checked = st.stealth !== false;
  $('winOpacity').value = opacity;
  $('winOpacityVal').textContent = `${opacity}%`;
  document.body.classList.toggle('stealth-off', st.stealth === false);

  $('winAlwaysOnTop').addEventListener('change', (e) => desktop.setAlwaysOnTop(e.target.checked));
  $('winStealth').addEventListener('change', (e) => {
    desktop.setStealth(e.target.checked);
    document.body.classList.toggle('stealth-off', !e.target.checked);
  });
  $('winOpacity').addEventListener('input', (e) => {
    const value = Number(e.target.value);
    $('winOpacityVal').textContent = `${value}%`;
    desktop.setOpacity(value / 100);
  });
  $('winMinimize').addEventListener('click', () => desktop.minimize());
  $('winClose').addEventListener('click', () => desktop.close());
  // 主进程注册的全局 Alt+S：即使焦点不在窗口上也能截屏
  desktop.onCaptureShortcut(() => captureScreenshot());
  desktop.onStealthChange((on) => {
    $('winStealth').checked = Boolean(on);
    document.body.classList.toggle('stealth-off', !on);
  });
}

// ---------- 事件绑定 ----------
function bindEvents() {
  const dz = $('dropzone');
  dz.addEventListener('click', () => $('fileInput').click());
  dz.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') $('fileInput').click(); });
  dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('dragover'); });
  dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
  dz.addEventListener('drop', (e) => { e.preventDefault(); dz.classList.remove('dragover'); uploadFiles(e.dataTransfer.files); });
  $('fileInput').addEventListener('change', (e) => uploadFiles(e.target.files));

  $('docList').addEventListener('change', (e) => {
    if (e.target.matches('input[data-doc-id]')) {
      const id = e.target.dataset.docId;
      if (e.target.checked) state.selected.add(id); else state.selected.delete(id);
      renderDocs();
    }
  });
  $('docList').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    if (btn.dataset.action === 'view') viewDoc(btn.dataset.docId);
    if (btn.dataset.action === 'delete') {
      if (!confirm('确定删除这份材料及解析内容？')) return;
      api(`/api/documents/${btn.dataset.docId}`, { method: 'DELETE' })
        .then(() => { state.selected.delete(btn.dataset.docId); return loadDocs(); })
        .then(() => toast('已删除材料'))
        .catch((err) => toast(err.message, true));
    }
  });
  $('selectAllDocs').addEventListener('change', (e) => {
    state.selected = e.target.checked ? new Set(state.docs.map((d) => d.id)) : new Set();
    renderDocs();
  });
  $('clearDocsBtn').addEventListener('click', async () => {
    if (!state.docs.length || !confirm('确定清空全部答辩材料？')) return;
    await Promise.all(state.docs.map((d) => api(`/api/documents/${d.id}`, { method: 'DELETE' })));
    state.selected.clear();
    await loadDocs();
    toast('已清空资料库');
  });

  $('copyBtn').addEventListener('click', async () => {
    const text = $('answerBody').innerText;
    if (!text || text.includes('已清空')) return toast('暂无可复制内容', true);
    await navigator.clipboard.writeText(text);
    toast('已复制到剪贴板');
  });
  $('clearAnswerBtn').addEventListener('click', () => {
    if (state.generating) state.abortController?.abort();
    setAnswerText('');
    $('answerQuestion').hidden = true;
    $('answerModelTag').textContent = '待生成';
    renderSources([]);
  });
  $('stopBtn').addEventListener('click', stopGeneration);
  // 用户手动往上翻时暂停自动跟随，回到底部再恢复；不再强制每帧抢滚动位置
  $('answerBody').addEventListener('scroll', () => {
    if (!streamView.active) return;
    const b = $('answerBody');
    streamView.follow = b.scrollHeight - b.scrollTop - b.clientHeight < 60;
  }, { passive: true });

  $('openSettingsBtn').addEventListener('click', openSettings);
  $('closeSettingsBtn').addEventListener('click', () => { $('settingsModal').hidden = true; });
  $('settingsModal').addEventListener('click', (e) => { if (e.target === $('settingsModal')) $('settingsModal').hidden = true; });
  $('closeDocModalBtn').addEventListener('click', () => { $('docModal').hidden = true; });
  $('docModal').addEventListener('click', (e) => { if (e.target === $('docModal')) $('docModal').hidden = true; });
  $('apiPresets').addEventListener('click', (e) => {
    const btn = e.target.closest('.preset-btn');
    if (!btn) return;
    $('apiBaseUrl').value = btn.dataset.base;
    $('model').value = btn.dataset.model;
    if (btn.dataset.base.includes('localhost')) $('apiKey').value = 'ollama';
    toast(`已填入 ${btn.textContent} 预设，请补充 API Key`);
  });
  $('temperature').addEventListener('input', (e) => { $('temperatureVal').textContent = e.target.value; });
  $('toggleKeyBtn').addEventListener('click', () => {
    const input = $('apiKey');
    input.type = input.type === 'password' ? 'text' : 'password';
    $('toggleKeyBtn').textContent = input.type === 'password' ? '显示' : '隐藏';
  });
  $('resetPromptBtn').addEventListener('click', () => { $('customSystemPrompt').value = ''; toast('已恢复内置提示词（保存后生效）'); });
  $('loadBuiltinPromptBtn').addEventListener('click', async () => {
    try {
      const s = state.settings || await api('/api/settings');
      $('customSystemPrompt').value = s.builtinSystemPrompt || s.effectiveSystemPrompt || '';
      toast('已载入内置提示词，可直接修改后保存；留空则始终使用内置版');
    } catch (err) { toast(err.message, true); }
  });
  $('saveSettingsBtn').addEventListener('click', saveSettings);
  $('testConnBtn').addEventListener('click', testConnection);
  $('switchApiBtn').addEventListener('click', async () => {
    await api('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ demoMode: false }) });
    updateStatus(await api('/api/health'));
    toast('已切换为真实大模型 API');
  });

  $('audioSourceGroup').addEventListener('click', (e) => {
    const seg = e.target.closest('.seg');
    if (!seg) return;
    if (state.listening) toggleListening();
    state.listenSource = seg.dataset.source;
    document.querySelectorAll('#audioSourceGroup .seg').forEach((s) => s.classList.toggle('active', s === seg));
    state.listener.setSource(state.listenSource);
    $('listenStartBtn').textContent = state.listenSource === 'loopback' ? '开始听辨' : '开始监听老师说话';
    syncListenEngineUI();
    syncPauseUI();
  });
  $('asrEngineGroup').addEventListener('click', (e) => {
    const seg = e.target.closest('.seg');
    if (!seg) return;
    if (state.listening) toggleListening();
    state.listenEngine = seg.dataset.engine;
    syncListenEngineUI();
    api('/api/settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ asrEngine: state.listenEngine }),
    }).catch(() => {});
  });
  $('listenStartBtn').addEventListener('click', toggleListening);
  $('pauseListenBtn').addEventListener('click', togglePause);
  $('focusModeBtn').addEventListener('click', () => toggleFocusMode());
  $('screenshotBtn').addEventListener('click', captureScreenshot);
  $('screenshotBtnInline').addEventListener('click', captureScreenshot);
  $('clearCaptureBtn').addEventListener('click', () => {
    $('capturePreview').hidden = true;
    $('captureThumb').removeAttribute('src');
  });
  document.addEventListener('keydown', (e) => {
    // Esc 优先中断大模型输出；没有生成中任务时才用于退出专注模式
    if (e.key === 'Escape' && state.generating) {
      e.preventDefault();
      stopGeneration();
      return;
    }
    if (e.key === 'Escape' && document.body.classList.contains('focus-mode') && $('settingsModal').hidden) {
      toggleFocusMode(false);
    }
    // 网页内快捷键；桌面壳另有全局快捷键，见 initWindowBar()
    if (e.altKey && !e.ctrlKey && (e.key === 's' || e.key === 'S')) {
      e.preventDefault();
      captureScreenshot();
    }
  });
  $('copyLoopbackCmdBtn').addEventListener('click', async () => {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText($('loopbackCmd').textContent);
      toast('启动命令已复制，在项目根目录打开 CMD 粘贴运行；Windows 也可直接双击 start-loopback.bat');
    } else toast('请手动复制上方命令', true);
  });
  $('retryTranscriptBtn').addEventListener('click', () => {
    const text = $('transcriptInput').value.trim();
    if (!text) return toast('暂无转写文本', true);
    generate(text);
  });
  $('correctTranscriptBtn').addEventListener('click', correctTranscript);
  $('shareLinkBtn').addEventListener('click', copyShareLink);
  $('transcriptHistory').addEventListener('click', (e) => {
    const chip = e.target.closest('.transcript-chip');
    if (!chip) return;
    const item = state.transcriptHistory[Number(chip.dataset.transcriptIndex)];
    if (!item) return;
    $('transcriptInput').value = item.text;
    renderTranscriptHistory();
  });
  $('autoAnswerToggle').addEventListener('change', (e) => {
    api('/api/settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ autoAnswer: e.target.checked }),
    }).catch(() => {});
  });
  $('speakAnswerToggle').addEventListener('change', (e) => {
    if (!e.target.checked && 'speechSynthesis' in window) window.speechSynthesis.cancel();
    api('/api/settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ speakAnswer: e.target.checked }),
    }).catch(() => {});
  });
}

init().catch((err) => toast(`初始化失败：${err.message}`, true));
