'use strict';

const $ = (id) => document.getElementById(id);

const MODE_DESC = {
  listen: '扬声器回路录音 + 本地 Whisper 转写老师提问 → 调用你的 API 生成可直接照念的回答。',
  mock: '模拟评委自动出题，给出参考回答、追问预备与扣分点。',
  qa: '围绕上传材料回答任意答辩问题，并标注文档页码来源。',
  self_intro: '按 3 / 5 / 10 分钟生成可直接口播的答辩开场自述稿。',
  slide_script: '按 PPT 页码顺序生成逐页讲稿、过渡语与可能追问。',
  risk_review: '站在评委视角做压力测试，预判高频质疑与补强建议。',
  summary: '提炼研究背景、方法、创新点、关键结果与材料缺口。',
};

const QUICK_QUESTIONS = [
  '你的毕业设计解决了什么问题？创新点在哪里？',
  '为什么选择这个技术路线，有没有对比过其他方案？',
  '实验结果如何验证？指标提升来自哪个模块？',
  '你个人独立完成的部分有哪些？',
  '这个系统有哪些局限性？下一步怎么改进？',
  '如果换成更大规模的数据，你的方案还成立吗？',
];

const state = {
  docs: [],
  selected: new Set(),
  mode: 'listen',
  minutes: 5,
  settings: null,
  generating: false,
  abortController: null,
  history: [],
  lastSources: [],
  lastAnswerText: '',
  timerSeconds: 0,
  timerRunning: false,
  timerHandle: null,
  listenSource: 'loopback',
  listenEngine: 'browser',
  transcriptHistory: [],
  listening: false,
  listener: null,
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
    if (/^---+$/.test(line)) { closeList(); html += '<hr />'; continue; }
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

function formatTime(iso) {
  try { return new Date(iso).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }); }
  catch (_) { return ''; }
}

async function api(url, options = {}) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `请求失败（${res.status}）`);
  return data;
}

// ---------- 初始化 ----------
async function init() {
  renderQuickQuestions();
  bindEvents();
  initListening();
  await Promise.all([loadSettings(), loadDocs(), loadHistory(), loadHealth()]);
}

async function loadHealth() {
  const h = await api('/api/health');
  updateStatus(h);
}

function updateStatus(h) {
  const pill = $('statusPill');
  pill.className = `status-pill${h.mode === 'demo' ? ' demo' : ''}`;
  $('statusText').textContent = h.mode === 'demo'
    ? '演示模式 · 待配置模型'
    : `大模型就绪 · ${h.models.main}`;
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
  $('asrApiKey').value = '';
  $('asrApiKey').placeholder = s.hasAsrApiKey ? `已保存：${s.asrApiKeyMasked}（留空表示不修改）` : 'sk-...（可选，留空复用主 Key）';
  $('autoAnswerToggle').checked = s.autoAnswer !== false;
  $('speakAnswerToggle').checked = Boolean(s.speakAnswer);
  state.listenEngine = s.asrEngine === 'api' ? 'api' : 'browser';
  syncListenEngineUI();
}

async function loadDocs() {
  state.docs = await api('/api/documents');
  // 保留已有勾选，新文档默认勾选
  const known = new Set(state.docs.map((d) => d.id));
  for (const id of Array.from(state.selected)) if (!known.has(id)) state.selected.delete(id);
  for (const d of state.docs) {
    if (!state.selected.has(d.id) && state._initializedDocs) state.selected.add(d.id);
  }
  state._initializedDocs = true;
  if (!state.selected.size) state.docs.forEach((d) => state.selected.add(d.id));
  renderDocs();
}

function renderDocs() {
  $('docCount').textContent = `${state.docs.length} 份`;
  $('contextInfo').textContent = `已选 ${state.selected.size} / ${state.docs.length} 份材料`;
  $('selectAllDocs').checked = state.docs.length > 0 && state.selected.size === state.docs.length;
  const list = $('docList');
  if (!state.docs.length) {
    list.innerHTML = '<div class="empty-hint">上传论文、PPT 或开题报告后，回答将严格依据材料内容生成并标注页码。</div>';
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
  status.innerHTML = files.map((f) => `<div class="upload-item" data-name="${escapeHtml(f.name)}"><span>解析中：${escapeHtml(f.name)}</span><span>…</span></div>`).join('');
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
    loadHealth();
    if (data.okCount) toast(`成功解析 ${data.okCount} 份文件${data.failCount ? `，${data.failCount} 份失败` : ''}`);
  } catch (err) {
    status.innerHTML = '';
    toast(err.message, true);
  } finally {
    $('fileInput').value = '';
    setTimeout(() => { if (status.textContent.includes('已解析') || status.textContent.includes('失败')) status.innerHTML = ''; }, 9000);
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

// ---------- 流式生成 ----------
function setGenerating(flag) {
  state.generating = flag;
  $('generateBtn').disabled = flag;
  $('generateBtn').textContent = flag ? '生成中…' : '开始生成';
  $('stopBtn').hidden = !flag;
  $('streamTag').hidden = !flag;
}

function setAnswerText(text, modeLabel, modelLabel) {
  $('answerModeBadge').textContent = modeLabel || modeName(state.mode);
  if (modelLabel) $('answerModelTag').textContent = modelLabel;
  $('answerBody').innerHTML = text ? renderMarkdown(text) : '<div class="placeholder">已清空回答。</div>';
  $('answerBody').scrollTop = $('answerBody').scrollHeight;
}

function modeName(mode) {
  return { listen: '实时听辨', mock: '模拟评委', qa: '自由提问', self_intro: '答辩自述稿', slide_script: 'PPT 逐页讲稿', risk_review: '质疑与薄弱点', summary: '材料摘要' }[mode] || mode;
}

function renderSources(sources) {
  state.lastSources = sources || [];
  const bar = $('sourcesBar');
  if (!sources || !sources.length) { bar.hidden = true; bar.innerHTML = ''; return; }
  bar.hidden = false;
  bar.innerHTML = '<span class="sources-label">引用片段：</span>' +
    sources.slice(0, 10).map((s) => `<span class="source-chip">${escapeHtml(s.docName)} · ${escapeHtml(s.location)}</span>`).join('');
}

function speakText(text) {
  if (!('speechSynthesis' in window)) return;
  const clean = String(text || '')
    .replace(/^【演示模式[^\n]*\n[^\n]*\n?/m, '')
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

async function generate(options = {}) {
  if (state.generating) return;
  const question = options.question !== undefined ? options.question : $('questionInput').value.trim();
  const mode = options.mode || state.mode;
  const documentIds = Array.from(state.selected);
  const controller = new AbortController();
  state.abortController = controller;
  setGenerating(true);
  setAnswerText('', modeName(mode), '连接中…');
  renderSources([]);
  let full = '';
  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode, question, documentIds, minutes: state.minutes }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `服务错误（${res.status}）`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf8');
    let buffer = '';
    let latest = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop() || '';
      for (const block of blocks) {
        const lines = block.split('\n');
        let event = 'message';
        let data = '';
        for (const line of lines) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) data += line.slice(5).trim();
        }
        if (!data) continue;
        let payload;
        try { payload = JSON.parse(data); } catch (_) { continue; }
        if (event === 'meta') {
          $('answerModelTag').textContent = payload.model;
          renderSources(payload.excerpts);
          $('answerModeBadge').textContent = payload.modeLabel;
        } else if (event === 'delta') {
          full += payload.content || '';
          setAnswerText(full);
        } else if (event === 'error') {
          toast(payload.message || '生成失败', true);
          if (!full) setAnswerText(`> 生成失败：${payload.message}`, '错误', '');
        }
      }
    }
    if (full) {
      latest = full;
      state.lastAnswerText = full;
      if ($('speakAnswerToggle').checked) speakText(full);
      await loadHistory();
    }
  } catch (err) {
    if (err.name !== 'AbortError') {
      toast(err.message, true);
      if (!full) setAnswerText(`> 请求失败：${err.message}`, '错误', '');
    }
  } finally {
    setGenerating(false);
    state.abortController = null;
    if (latest) $('answerBody').scrollTop = 0;
  }
}

async function loadHistory() {
  state.history = await api('/api/history');
  const list = $('historyList');
  if (!state.history.length) {
    list.innerHTML = '<div class="empty-hint">生成一次回答后，记录会保存在本机。</div>';
    return;
  }
  list.innerHTML = state.history.map((h) => `
    <div class="history-item" data-history-id="${h.id}">
      <div class="h-top"><span>${escapeHtml(h.modeLabel || h.mode)}</span><span class="h-time">${formatTime(h.createdAt)}</span></div>
      <div class="h-q">${escapeHtml(h.question)}</div>
    </div>`).join('');
}

// ---------- 设置与弹窗 ----------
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
  const asrKey = $('asrApiKey').value.trim();
  if (asrKey) payload.asrApiKey = asrKey;
  try {
    const s = await api('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    state.settings = s;
    await loadSettings();
    const h = await api('/api/health');
    updateStatus(h);
    toast('设置已保存到本机');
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
    // 先保存当前表单，保证测试使用最新输入
    const key = $('apiKey').value.trim();
    await api('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        apiBaseUrl: $('apiBaseUrl').value.trim(),
        model: $('model').value.trim(),
        visionModel: $('visionModel').value.trim(),
        demoMode: $('demoMode').checked,
        jsonMode: $('jsonMode').checked,
        useMaxCompletionTokens: $('useMaxCompletionTokens').checked,
        ...(key ? { apiKey: key } : {}),
      }),
    });
    const r = await api('/api/test-connection', { method: 'POST' });
    box.className = `test-result ${r.ok ? 'ok' : 'fail'}`;
    box.textContent = `${r.ok ? '连接成功' : '连接失败'}｜模型：${r.model}｜${r.message}`;
    box.hidden = false;
    const h = await api('/api/health');
    updateStatus(h);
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
  $('loopbackGuide').hidden = state.listenSource !== 'loopback';
  const hints = {
    loopback: '主链路复刻参考项目：扬声器回路录音 + 本地 Whisper 离线转写 → 调用你配置的大模型 API 生成口述回答；线下无会议音频时可切到「麦克风（线下）」。',
    mic: state.listenEngine === 'browser'
      ? '麦克风音频默认在浏览器内实时识别（Chrome / Edge 免费），回答由你在「模型设置」中配置的大模型 API 生成。'
      : '麦克风音频切片会发往你在「模型设置 → 语音转写」中配置的 OpenAI 兼容接口；未配置 ASR Key 时复用主模型 Key。',
    tab: '共享会议/标签页时请勾选「同时分享标签页音频」，并把「语音转写」切到「API 转写」。',
    file: '选择本地音频文件（wav / mp3 / webm 等）直接转写并生成回答，适合复盘老师提问。',
  };
  $('listenHint').textContent = hints[state.listenSource] || hints.mic;
}

function renderTranscriptHistory() {
  const list = $('transcriptHistory');
  if (!state.transcriptHistory.length) { list.innerHTML = ''; return; }
  list.innerHTML = state.transcriptHistory.map((item, i) =>
    `<button class="transcript-chip${item.text === $('transcriptInput').value ? ' active' : ''}" data-transcript-index="${i}" title="${escapeHtml(item.text)}">${escapeHtml(item.text.slice(0, 46))}${item.text.length > 46 ? '…' : ''}</button>`
  ).join('');
}

function onTranscript(text, source) {
  const label = { browser: '浏览器识别', api: 'API 转写', file: '音频文件', loopback: '回环代理', 'loopback-whisper': '本地 Whisper' }[source] || '转写';
  setListenStatus(`${label}：${text.slice(0, 32)}${text.length > 32 ? '…' : ''}`);
  $('transcriptInput').value = text;
  state.transcriptHistory.unshift({ text, source, at: new Date().toISOString() });
  state.transcriptHistory = state.transcriptHistory.slice(0, 30);
  renderTranscriptHistory();
  if ($('autoAnswerToggle').checked) {
    generate({ mode: 'qa', question: text });
  } else {
    toast('已识别到老师提问，可点「用这段文字生成回答」');
  }
}

function initListening() {
  state.listener = new window.DefenseListening({
    onStatus: (text) => setListenStatus(text, 'live'),
    onLevel: renderLevel,
    onTranscript,
    onError: (err) => {
      setListenStatus(err.message || '监听异常', 'error');
      toast(err.message || '监听异常', true);
    },
  });
  state.listener.setEngine(state.listenEngine);
  state.listener.connectLoopback((agent) => {
    const el = $('loopbackState');
    if (agent?.online) {
      el.textContent = `本地 Whisper 代理：已连接${agent.model ? ` · ${agent.model}` : ''}${agent.backend ? ` (${agent.backend})` : ''}`;
      el.className = 'loopback-state online';
    } else {
      el.textContent = '本地 Whisper 代理：未启动';
      el.className = 'loopback-state';
    }
  });
}

async function toggleListening() {
  if (state.listening) {
    state.listener.stop();
    state.listening = false;
    $('listenStartBtn').textContent = state.listenSource === 'loopback' ? '查看本地代理状态' : '开始监听老师说话';
    $('listenStartBtn').className = 'btn btn-primary';
    setListenStatus('已停止监听');
    return;
  }
  if (state.listenSource === 'loopback') {
    const online = $('loopbackState').classList.contains('online');
    setListenStatus(online ? '本地 Whisper 已连接，等待老师说话…' : '请先在终端启动本地 Whisper 回环代理（见上方命令）', online ? 'live' : 'error');
    return;
  }
  if (state.listenSource === 'file') {
    $('audioFileInput').click();
    return;
  }
  try {
    await state.listener.start();
    state.listening = true;
    $('listenStartBtn').textContent = '停止监听';
    $('listenStartBtn').className = 'btn btn-ghost';
  } catch (err) {
    setListenStatus(err.message, 'error');
    toast(err.message, true);
  }
}

async function handleAudioFile(file) {
  if (!file) return;
  setListenStatus(`转写音频文件：${file.name}`, 'live');
  try {
    await state.listener.transcribeFile(file);
  } catch (err) {
    setListenStatus(err.message, 'error');
    toast(err.message, true);
  } finally {
    $('audioFileInput').value = '';
  }
}

// ---------- 计时器 ----------
function renderTimer() {
  const m = String(Math.floor(state.timerSeconds / 60)).padStart(2, '0');
  const s = String(state.timerSeconds % 60).padStart(2, '0');
  $('timerDisplay').textContent = `${m}:${s}`;
  $('timerToggleBtn').textContent = state.timerRunning ? '暂停' : '开始';
}
function toggleTimer() {
  state.timerRunning = !state.timerRunning;
  if (state.timerRunning) {
    state.timerHandle = setInterval(() => { state.timerSeconds += 1; renderTimer(); }, 1000);
  } else {
    clearInterval(state.timerHandle);
  }
  renderTimer();
}

function renderQuickQuestions() {
  $('quickQuestions').innerHTML = QUICK_QUESTIONS.map((q) =>
    `<button class="quick-q" data-q="${escapeHtml(q)}">${escapeHtml(q)}</button>`).join('');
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

  $('modeTabs').addEventListener('click', (e) => {
    const tab = e.target.closest('.mode-tab');
    if (!tab) return;
    const prevMode = state.mode;
    state.mode = tab.dataset.mode;
    if (prevMode === 'listen' && state.mode !== 'listen' && state.listening) toggleListening();
    document.querySelectorAll('.mode-tab').forEach((t) => t.classList.toggle('active', t === tab));
    $('modeDesc').textContent = MODE_DESC[state.mode];
    $('answerModeBadge').textContent = modeName(state.mode);
    $('listenPanel').hidden = state.mode !== 'listen';
    document.querySelector('.composer').hidden = state.mode === 'listen';
    $('questionRow').hidden = state.mode === 'self_intro' || state.mode === 'slide_script' || state.mode === 'summary' || state.mode === 'risk_review';
    $('minutesRow').hidden = state.mode !== 'self_intro';
    $('questionInput').placeholder = state.mode === 'mock'
      ? '输入想让评委追问的方向（留空则自动围绕材料出题）…'
      : '输入答辩问题（基于上传材料作答，并标注来源页码）…';
  });

  $('minutesGroup').addEventListener('click', (e) => {
    const seg = e.target.closest('.seg');
    if (!seg) return;
    state.minutes = Number(seg.dataset.minutes);
    document.querySelectorAll('#minutesGroup .seg').forEach((s) => s.classList.toggle('active', s === seg));
  });

  $('generateBtn').addEventListener('click', () => generate());
  $('stopBtn').addEventListener('click', () => { state.abortController?.abort(); toast('已停止生成'); });
  $('questionInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); generate(); }
  });
  $('copyBtn').addEventListener('click', async () => {
    const text = $('answerBody').innerText;
    if (!text || text.includes('已清空')) return toast('暂无可复制内容', true);
    await navigator.clipboard.writeText(text);
    toast('已复制到剪贴板');
  });
  $('clearAnswerBtn').addEventListener('click', () => {
    $('answerBody').innerHTML = '<div class="placeholder">已清空回答。</div>';
    $('answerModelTag').textContent = '待生成';
    renderSources([]);
  });

  $('quickQuestions').addEventListener('click', (e) => {
    const btn = e.target.closest('.quick-q');
    if (!btn) return;
    document.querySelector('.mode-tab[data-mode="qa"]').click();
    $('questionInput').value = btn.dataset.q;
    $('questionInput').focus();
  });
  $('historyList').addEventListener('click', (e) => {
    const item = e.target.closest('.history-item');
    if (!item) return;
    const h = state.history.find((x) => x.id === item.dataset.historyId);
    if (!h) return;
    setAnswerText(h.answer, h.modeLabel, h.model);
    renderSources((h.sources || []).map((s) => ({ docName: s.split(' · ')[0], location: s.split(' · ')[1] || '' })));
    $('answerBody').scrollTop = 0;
  });
  $('clearHistoryBtn').addEventListener('click', async () => {
    if (!state.history.length || !confirm('确定清空全部演练记录？')) return;
    await api('/api/history', { method: 'DELETE' });
    await loadHistory();
    toast('已清空记录');
  });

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
  $('resetPromptBtn').addEventListener('click', () => { $('customSystemPrompt').value = ''; toast('已恢复默认提示词（保存后生效）'); });
  $('saveSettingsBtn').addEventListener('click', saveSettings);
  $('testConnBtn').addEventListener('click', testConnection);

  $('timerToggleBtn').addEventListener('click', toggleTimer);
  $('timerResetBtn').addEventListener('click', () => {
    state.timerRunning = false;
    clearInterval(state.timerHandle);
    state.timerSeconds = 0;
    renderTimer();
  });

  // 实时听辨事件
  $('audioSourceGroup').addEventListener('click', (e) => {
    const seg = e.target.closest('.seg');
    if (!seg) return;
    if (state.listening) toggleListening();
    state.listenSource = seg.dataset.source;
    document.querySelectorAll('#audioSourceGroup .seg').forEach((s) => s.classList.toggle('active', s === seg));
    state.listener.setSource(state.listenSource);
    $('listenStartBtn').textContent = {
      loopback: '查看本地代理状态',
      file: '选择音频文件转写',
    }[state.listenSource] || '开始监听老师说话';
    syncListenEngineUI();
  });
  $('asrEngineGroup').addEventListener('click', (e) => {
    const seg = e.target.closest('.seg');
    if (!seg) return;
    if (state.listening) toggleListening();
    state.listenEngine = seg.dataset.engine;
    syncListenEngineUI();
    api('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ asrEngine: state.listenEngine }),
    }).catch(() => {});
  });
  $('listenStartBtn').addEventListener('click', toggleListening);
  $('copyLoopbackCmdBtn').addEventListener('click', async () => {
    const cmd = $('loopbackCmd').textContent;
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(cmd);
      toast('启动命令已复制，在终端粘贴运行即可');
    } else {
      toast('请手动复制上方命令', true);
    }
  });
  $('audioFileInput').addEventListener('change', (e) => handleAudioFile(e.target.files?.[0]));
  $('retryTranscriptBtn').addEventListener('click', () => {
    const text = $('transcriptInput').value.trim();
    if (!text) return toast('暂无转写文本', true);
    generate({ mode: 'qa', question: text });
  });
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
  document.querySelector('.asr-presets')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.preset-btn');
    if (!btn) return;
    $('asrBaseUrl').value = btn.dataset.asrBase;
    $('asrModel').value = btn.dataset.asrModel;
    toast(`已填入 ${btn.textContent} 转写预设`);
  });
}

init().catch((err) => toast(`初始化失败：${err.message}`, true));
