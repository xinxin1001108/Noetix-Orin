'use strict';

const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { parseDocument, ALLOWED_EXTENSIONS } = require('./lib/parsers');
const store = require('./lib/store');
const { selectContext } = require('./lib/retrieval');
const { streamAnswer, streamChat, testConnection, MODE_META } = require('./lib/llm');
const { buildVocabulary } = require('./lib/vocabulary');
const { transcribeAudio } = require('./lib/asr');
const { buildVisionMessages, VISION_MODE_LABEL } = require('./lib/vision');
const { isRepetitionLoop, isPromptLeak } = require('./lib/repetition');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
// 可选访问口令：设置后，公网上的所有 /api 请求都要带上它（页面本身仍可直接打开）
const ACCESS_TOKEN = process.env.DEFENSE_ACCESS_TOKEN || '';
const LOOPBACK_TOKEN = process.env.DEFENSE_LOOPBACK_TOKEN || '';
const MAX_FILE_SIZE = 40 * 1024 * 1024; // 40 MB / 文件

store.ensureDirs();

// 截屏识图会带一张 base64 图片，所以 JSON 体积上限需要高于普通问答
app.use(express.json({ limit: '14mb' }));

// 公网多人使用时防止陌生人随意改设置 / 推送转写。EventSource 不能自定义 header，故同时支持 ?token=
app.use('/api', (req, res, next) => {
  if (!ACCESS_TOKEN || req.path === '/health') return next();
  const provided = String(req.headers['x-access-token'] || req.headers['x-loopback-token'] || req.query.token || '').trim();
  if (provided === ACCESS_TOKEN || (LOOPBACK_TOKEN && provided === LOOPBACK_TOKEN)) return next();
  return res.status(401).json({ error: '需要访问口令：请在页面提示中输入，或在启动代理时加 --token。' });
});

app.use(express.static(path.join(__dirname, 'public')));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE, files: 10 },
});
const audioUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
});

// 房间隔离：线上多人同时打开时，只把本机回环代理的转写给同一房间的浏览器
const listeningClients = new Map(); // res -> room
const agentByRoom = new Map(); // room -> { online, model, backend, preciseModel, lastSeen }

function roomOf(req) {
  return String(req.headers['x-room'] || req.query.room || req.body?.room || '').trim().slice(0, 40);
}

function publicAgentState(room = '') {
  const a = agentByRoom.get(room);
  const online = Boolean(a?.online) && Date.now() - a.lastSeen < 15000;
  return { online, model: a?.model || '', backend: a?.backend || '', preciseModel: a?.preciseModel || '' };
}

function sse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function broadcastListening(event, data, room = '') {
  let count = 0;
  for (const [res, clientRoom] of listeningClients) {
    if (clientRoom !== room) continue;
    try { sse(res, event, data); count += 1; } catch (_) { listeningClients.delete(res); }
  }
  return count;
}

app.get('/api/health', (req, res) => {
  const settings = store.getSettings();
  res.json({
    ok: true,
    name: '毕设答辩助手',
    version: '1.0.0',
    documents: store.listDocuments().length,
    history: store.listHistory(200).length,
    mode: store.isDemoMode(settings) ? 'demo' : 'llm',
    apiConfigured: Boolean(String(settings.apiKey || '').trim()),
    models: { main: settings.model, vision: settings.visionModel || settings.model },
    asr: {
      engine: settings.asrEngine || 'browser',
      model: settings.asrModel || 'whisper-1',
      hasKey: Boolean((settings.asrApiKey || settings.apiKey || '').trim()),
    },
    loopback: publicAgentState(roomOf(req)),
    access: {
      publicUrl: PUBLIC_URL,
      protected: Boolean(ACCESS_TOKEN),
      rooms: agentByRoom.size + listeningClients.size,
      host: HOST,
      port: PORT,
    },
  });
});

/** 供本机 Whisper 回环代理拉取：从已上传材料里抽出的专有词表（Whisper initial_prompt）。 */
app.get('/api/listening/vocabulary', (req, res) => {
  const docs = store.listDocuments().map((d) => ({
    name: d.name,
    fullText: store.loadParsed(d.id)?.fullText || '',
  }));
  res.json(buildVocabulary(docs));
});

/**
 * 语音转写语义纠错：把「模糊发音的转写」+ 候选 + 材料术语表交给模型，
 * 只输出纠正后的问题文本，不回答、不解释。供前端「AI 校正转写」按钮使用。
 */
app.post('/api/listening/correct', async (req, res) => {
  const { text = '', candidates = [], terms = [] } = req.body || {};
  const original = String(text).trim().slice(0, 1000);
  if (!original) return res.status(400).json({ error: '没有需要校正的转写文本。' });
  const settings = store.getSettings();
  if (store.isDemoMode(settings)) return res.json({ ok: true, corrected: original, skipped: true });
  const hints = [
    ...terms.slice(0, 60).map(String),
    ...candidates.slice(0, 3).map(String),
  ].filter(Boolean);
  const prompt = `下面是本科毕业设计答辩现场，语音识别得到的评委提问，可能因口音、模糊发音或专业术语存在同音错字。\n` +
    `请结合答辩语境与术语表，还原老师最可能真正问的问题，只输出纠正后的一句话问题本身，不要回答、不要解释、不要加引号或前缀；无法判断的字词保持原样。\n\n` +
    `【术语表 / 候选转写】${hints.join('、') || '（无）'}\n\n【原始转写】${original}`;
  try {
    let corrected = '';
    await streamChat({
      settings: { ...settings, temperature: 0, maxTokens: Math.min(Number(settings.maxTokens) || 1600, 200), useMaxCompletionTokens: false },
      messages: [{ role: 'user', content: prompt }],
      onDelta: (d) => { corrected += d; },
      retries: 1,
    });
    const clean = corrected.trim().replace(/^["'「」【】]+|["'「」】]+$/g, '').slice(0, 1000);
    res.json({ ok: true, corrected: clean || original, original });
  } catch (err) {
    res.status(400).json({ error: `AI 校正失败：${err.message}` });
  }
});

app.get('/api/meta', (req, res) => {
  res.json({ modes: MODE_META, allowedExtensions: Array.from(ALLOWED_EXTENSIONS) });
});

app.get('/api/settings', (req, res) => res.json(store.publicSettings()));

app.post('/api/settings', (req, res) => {
  try {
    const patch = req.body || {};
    if (patch.apiBaseUrl && !/^https?:\/\//i.test(String(patch.apiBaseUrl).trim())) {
      return res.status(400).json({ error: 'API 地址必须以 http:// 或 https:// 开头。' });
    }
    if (patch.asrBaseUrl && !/^https?:\/\//i.test(String(patch.asrBaseUrl).trim())) {
      return res.status(400).json({ error: '语音转写 API 地址必须以 http:// 或 https:// 开头。' });
    }
    if (patch.customSystemPrompt && String(patch.customSystemPrompt).length > 8000) {
      return res.status(400).json({ error: '自定义系统提示词最长 8000 字。' });
    }
    res.json(store.saveSettings(patch));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/test-connection', async (req, res) => {
  res.json(await testConnection());
});

// ---------- 语音转写与实时监听 ----------

app.post('/api/audio/transcribe', audioUpload.single('file'), async (req, res) => {
  const file = req.file || (req.files && req.files[0]);
  if (!file) return res.status(400).json({ error: '没有收到音频文件。' });
  try {
    const settings = store.getSettings();
    const result = await transcribeAudio({
      buffer: file.buffer,
      filename: file.originalname,
      mimeType: file.mimetype,
      settings,
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err.message || '语音转写失败' });
  }
});

app.get('/api/listening/events', (req, res) => {
  const room = roomOf(req);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  listeningClients.set(res, room);
  const roomClients = [...listeningClients.values()].filter((r) => r === room).length;
  sse(res, 'ready', { clients: roomClients, loopback: publicAgentState(room) });
  sse(res, 'agent', publicAgentState(room));
  const heartbeat = setInterval(() => {
    try { res.write(': keepalive\n\n'); } catch (_) { /* ignore */ }
  }, 20000);
  res.on('close', () => {
    clearInterval(heartbeat);
    listeningClients.delete(res);
  });
});

/**
 * 说话过程中的「草稿转写」：只更新页面上的识别中文字，不触发大模型作答。
 * 让用户在老师开口时就能看到识别结果，而不是等整句断句后才第一次出字。
 */
app.post('/api/listening/partial', (req, res) => {
  if (LOOPBACK_TOKEN && String(req.headers['x-loopback-token'] || '') !== LOOPBACK_TOKEN) {
    return res.status(401).json({ error: '回环代理令牌不匹配。' });
  }
  const raw = String(req.body?.text || '').trim().slice(0, 500);
  // 重复幻觉草稿不显示：Whisper 在静音/背景音上会循环吐同一短语
  const clean = (isPromptLeak(raw) || isRepetitionLoop(raw)) ? '' : raw;
  const room = roomOf(req);
  const payload = { text: clean, at: new Date().toISOString() };
  let clients = broadcastListening('partial', payload, room);
  if (room) clients += broadcastListening('partial', payload, '');
  res.json({ ok: true, clients, room });
});

app.post('/api/listening/push', (req, res) => {
  if (LOOPBACK_TOKEN && String(req.headers['x-loopback-token'] || '') !== LOOPBACK_TOKEN) {
    return res.status(401).json({ error: '回环代理令牌不匹配。' });
  }
  const { text = '', source = 'loopback', autoAnswer = true } = req.body || {};
  const clean = String(text).trim();
  if (!clean || clean.length > 1000) {
    return res.status(400).json({ error: '转写文本为空或超过 1000 字。' });
  }
  // 服务端兜底：即使换用旧版回环代理，重复幻觉也不会被当成老师提问去触发大模型作答
  if (isPromptLeak(clean) || isRepetitionLoop(clean)) {
    return res.json({ ok: true, filtered: isPromptLeak(clean) ? 'prompt-leak' : 'repetition-loop', room: roomOf(req) });
  }
  const room = roomOf(req);
  const { confidence = 'high', candidates = [], terms = [], avgLogprob, preciseUsed = false } = req.body || {};
  const payload = {
    text: clean,
    source,
    autoAnswer: Boolean(autoAnswer),
    confidence: confidence === 'low' ? 'low' : 'high',
    candidates: Array.isArray(candidates) ? candidates.slice(0, 3).map(String) : [],
    terms: Array.isArray(terms) ? terms.slice(0, 60).map(String) : [],
    avgLogprob: Number(avgLogprob) || 0,
    preciseUsed: Boolean(preciseUsed),
    at: new Date().toISOString(),
  };
  let clients = broadcastListening('transcript', payload, room);
  // 兼容没带 ?room= 的主链接：代理指定了房间时，同时镜像给默认房间（其它房间仍隔离）
  if (room) clients += broadcastListening('transcript', payload, '');
  res.json({ ok: true, clients, room });
});

app.post('/api/listening/agent', (req, res) => {
  if (LOOPBACK_TOKEN && String(req.headers['x-loopback-token'] || '') !== LOOPBACK_TOKEN) {
    return res.status(401).json({ error: '回环代理令牌不匹配。' });
  }
  const { status = 'running', model = '', backend = '', preciseModel = '' } = req.body || {};
  const room = roomOf(req);
  const state = {
    online: status === 'running',
    model: String(model).slice(0, 120),
    backend: String(backend).slice(0, 40),
    preciseModel: String(preciseModel).slice(0, 120),
    lastSeen: Date.now(),
  };
  agentByRoom.set(room, state);
  const publicState = publicAgentState(room);
  broadcastListening('agent', publicState, room);
  if (room) {
    agentByRoom.set('', state);
    broadcastListening('agent', publicState, '');
  }
  res.json({ ok: true, ...publicState });
});

app.get('/api/documents', (req, res) => res.json(store.listDocuments()));

app.post('/api/documents/upload', upload.array('files', 10), async (req, res) => {
  const files = req.files || [];
  if (!files.length) return res.status(400).json({ error: '没有收到文件，请选择 PPTX / PDF / DOCX / TXT / MD 文件。' });

  const results = [];
  for (const file of files) {
    const originalName = Buffer.from(file.originalname, 'latin1').toString('utf8');
    // 若原始文件名本身就是 UTF-8 中文（部分客户端已正确编码），避免二次转换乱码
    const name = /[\u4e00-\u9fa5]/.test(file.originalname) ? file.originalname : originalName;
    try {
      const parsed = await parseDocument(file.buffer, name, 'tmp');
      const saved = store.saveParsed(parsed, file.buffer, name);
      results.push({
        ok: true,
        id: saved.docId,
        name: saved.name,
        ext: saved.ext,
        size: file.size,
        pages: saved.pages.length,
        charCount: saved.charCount,
        chunkCount: saved.chunks.length,
        preview: saved.fullText.slice(0, 220),
      });
    } catch (err) {
      results.push({ ok: false, name, error: err.message });
    }
  }
  res.json({ results, okCount: results.filter((r) => r.ok).length, failCount: results.filter((r) => !r.ok).length });
});

app.get('/api/documents/:id/content', (req, res) => {
  const parsed = store.loadParsed(req.params.id);
  if (!parsed) return res.status(404).json({ error: '文档不存在或已删除。' });
  res.json({
    id: parsed.docId,
    name: parsed.name,
    fullText: parsed.fullText,
    pages: parsed.pages.map((p) => ({ location: p.location, text: p.text })),
  });
});

app.delete('/api/documents/:id', (req, res) => {
  const ok = store.deleteDocument(req.params.id);
  res.status(ok ? 200 : 404).json({ ok });
});

/**
 * 一键截屏识图：把截图（data URL）交给用户配置的多模态模型，一次调用直接出参考答案。
 * 与 /api/chat 一样用 SSE 流式吐字；模型固定取 visionModel，未填则回落主模型，
 * 其余用户设置（temperature / tokens / 提示词 / 材料量）完全沿用，不做精简。
 */
app.post('/api/vision', async (req, res) => {
  const { image, note = '', documentIds = [] } = req.body || {};
  const settings = store.getSettings();
  const visionModel = String(settings.visionModel || '').trim() || settings.model;
  if (store.isDemoMode(settings)) {
    return res.status(400).json({
      error: '截屏识图需要真实多模态 API：请在「模型设置」填写 API Key，并把「识图模型 ID」设为支持图片的模型（如 qwen-vl-max / gpt-4o / glm-4v）。',
    });
  }

  let messages;
  let context;
  try {
    context = selectContext({ documentIds, mode: 'qa', question: String(note || '').trim() || '截图中的题目与代码' });
    messages = buildVisionMessages({
      image,
      note,
      context,
      systemPrompt: store.getEffectiveSystemPrompt(),
    });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const controller = new AbortController();
  res.on('close', () => { if (!res.writableEnded) controller.abort(); });

  sse(res, 'meta', {
    mode: 'screenshot',
    modeLabel: VISION_MODE_LABEL,
    model: visionModel,
    demoMode: false,
    documents: context.documents.map((d) => d.name),
    excerpts: context.excerpts.map((e) => ({ docName: e.docName, location: e.location })),
  });

  try {
    let full = '';
    const answer = await streamChat({
      messages,
      // 多模态消息是 content 数组，不能带 response_format: json_object
      settings: { ...settings, model: visionModel, jsonMode: false },
      signal: controller.signal,
      onDelta: (delta) => { full += delta; sse(res, 'delta', { content: delta }); },
      retries: 1,
    });
    store.appendHistory({
      mode: 'screenshot',
      modeLabel: VISION_MODE_LABEL,
      question: String(note || '').trim() || '屏幕截图中的题目 / 代码 / 白板',
      answer,
      model: visionModel,
      demoMode: false,
      sources: context.excerpts.map((e) => `${e.docName} · ${e.location}`),
    });
    sse(res, 'done', { chars: full.length });
  } catch (err) {
    if (!controller.signal.aborted) sse(res, 'error', { message: err.message || '识图生成失败' });
  } finally {
    if (!res.writableEnded) res.end();
  }
});

app.post('/api/chat', async (req, res) => {
  const { mode = 'qa', question = '', documentIds = [], minutes = 5, live = false, asr = null } = req.body || {};
  if (!MODE_META[mode]) return res.status(400).json({ error: `不支持的模式：${mode}` });

  const settings = store.getSettings();
  // 完整沿用用户配置的模型、篇幅与材料量，不做任何「精简」降级
  const chatSettings = settings;
  const context = selectContext({ documentIds, mode, question });
  // 供演示模式逐页讲稿使用
  context.pageTitlesByDoc = {};
  if (store.isDemoMode(settings)) {
    for (const doc of documentIds) {
      const parsed = store.loadParsed(doc);
      if (parsed) {
        context.pageTitlesByDoc[doc] = parsed.pages.slice(0, 12).map((p) =>
          `${p.location} ${p.text.replace(/\n/g, ' ').slice(0, 70)}`);
      }
    }
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const controller = new AbortController();
  res.on('close', () => { if (!res.writableEnded) controller.abort(); });

  sse(res, 'meta', {
    mode,
    modeLabel: MODE_META[mode].label,
    model: store.isDemoMode(settings) ? '演示模式（本地模板）' : settings.model,
    demoMode: store.isDemoMode(settings),
    documents: context.documents.map((d) => d.name),
    excerpts: context.excerpts.map((e) => ({ docName: e.docName, location: e.location })),
    selectedChunks: context.selectedChunks,
    totalChunks: context.totalChunks,
  });

  try {
    let full = '';
    const answer = await streamAnswer({
      mode,
      context,
      question,
      minutes,
      asr,
      settings: chatSettings,
      signal: controller.signal,
      onDelta: (delta) => {
        full += delta;
        sse(res, 'delta', { content: delta });
      },
    });
    store.appendHistory({
      mode,
      modeLabel: MODE_META[mode].label,
      question: question || `${MODE_META[mode].label}${mode === 'self_intro' ? `（${minutes} 分钟）` : ''}`,
      answer,
      model: store.isDemoMode(settings) ? '演示模式' : settings.model,
      demoMode: store.isDemoMode(settings),
      sources: context.excerpts.map((e) => `${e.docName} · ${e.location}`),
    });
    sse(res, 'done', { chars: full.length });
  } catch (err) {
    if (!controller.signal.aborted) {
      sse(res, 'error', { message: err.message || '生成失败' });
    }
  } finally {
    if (!res.writableEnded) res.end();
  }
});

app.get('/api/history', (req, res) => res.json(store.listHistory(100)));

app.delete('/api/history', (req, res) => {
  store.clearHistory();
  res.json({ ok: true });
});

app.get('/api/history/export.md', (req, res) => {
  const history = store.listHistory(200).reverse();
  const lines = ['# 毕设答辩演练记录', '', `导出时间：${new Date().toLocaleString('zh-CN')}`, ''];
  for (const h of history) {
    lines.push(`## ${h.modeLabel}｜${h.question}`, '');
    lines.push(`> 模型：${h.model}　时间：${h.createdAt}`, '');
    if (h.sources?.length) lines.push(`> 依据：${h.sources.slice(0, 8).join('；')}`, '');
    lines.push('', h.answer, '', '---', '');
  }
  res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="defense-history.md"');
  res.send(lines.join('\n'));
});

app.use((err, req, res, next) => {
  if (err?.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: '单个文件不能超过 40 MB。' });
  }
  console.error('[server error]', err);
  res.status(500).json({ error: err.message || '服务内部错误' });
});

if (require.main === module) {
  app.listen(PORT, HOST, () => {
    console.log(`毕设答辩助手已启动：http://localhost:${PORT}`);
    const lan = Object.values(os.networkInterfaces()).flat()
      .find((i) => i && i.family === 'IPv4' && !i.internal);
    if (lan) console.log(`同一局域网可访问：http://${lan.address}:${PORT}`);
    if (PUBLIC_URL) console.log(`公网分享地址：${PUBLIC_URL}`);
    if (ACCESS_TOKEN) console.log('已启用访问口令保护（DEFENSE_ACCESS_TOKEN）');
    console.log(`数据目录：${store.DATA_DIR}`);
  });
}

module.exports = app;
