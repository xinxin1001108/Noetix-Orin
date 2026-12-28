'use strict';

const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { parseDocument, ALLOWED_EXTENSIONS } = require('./lib/parsers');
const store = require('./lib/store');
const { selectContext } = require('./lib/retrieval');
const { streamAnswer, testConnection, MODE_META } = require('./lib/llm');
const { transcribeAudio } = require('./lib/asr');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const MAX_FILE_SIZE = 40 * 1024 * 1024; // 40 MB / 文件

store.ensureDirs();

app.use(express.json({ limit: '4mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE, files: 10 },
});
const audioUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
});

const listeningClients = new Set();
const loopbackAgent = { online: false, model: '', backend: '', lastSeen: 0 };
function publicAgentState() {
  const online = loopbackAgent.online && Date.now() - loopbackAgent.lastSeen < 15000;
  return { online, model: loopbackAgent.model || '', backend: loopbackAgent.backend || '' };
}

function sse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function broadcastListening(event, data) {
  for (const res of listeningClients) {
    try { sse(res, event, data); } catch (_) { listeningClients.delete(res); }
  }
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
    loopback: publicAgentState(),
  });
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
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  listeningClients.add(res);
  sse(res, 'ready', { clients: listeningClients.size, loopback: publicAgentState() });
  sse(res, 'agent', publicAgentState());
  const heartbeat = setInterval(() => {
    try { res.write(': keepalive\n\n'); } catch (_) { /* ignore */ }
  }, 20000);
  res.on('close', () => {
    clearInterval(heartbeat);
    listeningClients.delete(res);
  });
});

app.post('/api/listening/push', (req, res) => {
  const loopbackToken = process.env.DEFENSE_LOOPBACK_TOKEN;
  if (loopbackToken && String(req.headers['x-loopback-token'] || '') !== loopbackToken) {
    return res.status(401).json({ error: '回环代理令牌不匹配。' });
  }
  const { text = '', source = 'loopback', autoAnswer = true } = req.body || {};
  const clean = String(text).trim();
  if (!clean || clean.length > 5000) {
    return res.status(400).json({ error: '转写文本为空或超过 5000 字。' });
  }
  broadcastListening('transcript', {
    text: clean,
    source,
    autoAnswer: Boolean(autoAnswer),
    at: new Date().toISOString(),
  });
  res.json({ ok: true, clients: listeningClients.size });
});

app.post('/api/listening/agent', (req, res) => {
  const loopbackToken = process.env.DEFENSE_LOOPBACK_TOKEN;
  if (loopbackToken && String(req.headers['x-loopback-token'] || '') !== loopbackToken) {
    return res.status(401).json({ error: '回环代理令牌不匹配。' });
  }
  const { status = 'running', model = '', backend = '' } = req.body || {};
  loopbackAgent.online = status === 'running';
  loopbackAgent.model = String(model).slice(0, 120);
  loopbackAgent.backend = String(backend).slice(0, 40);
  if (loopbackAgent.online) loopbackAgent.lastSeen = Date.now();
  const state = publicAgentState();
  broadcastListening('agent', state);
  res.json({ ok: true, ...state });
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

app.post('/api/chat', async (req, res) => {
  const { mode = 'qa', question = '', documentIds = [], minutes = 5, live = false } = req.body || {};
  if (!MODE_META[mode]) return res.status(400).json({ error: `不支持的模式：${mode}` });

  const settings = store.getSettings();
  // 实时听辨场景：限制口述篇幅与生成上限，让老师提问后更快拿到可照念的回答
  const chatSettings = live
    ? {
        ...settings,
        answerWordLimit: Math.min(Number(settings.answerWordLimit) || 700, 350),
        maxTokens: Math.min(Number(settings.maxTokens) || 1600, 800),
      }
    : settings;
  const context = selectContext({ documentIds, mode, question });
  // 供演示模式逐页讲稿使用
  context.pageTitlesByDoc = {};
  for (const doc of documentIds) {
    const parsed = store.loadParsed(doc);
    if (parsed) {
      context.pageTitlesByDoc[doc] = parsed.pages.slice(0, 12).map((p) =>
        `${p.location} ${p.text.replace(/\n/g, ' ').slice(0, 70)}`);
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
    console.log(`数据目录：${store.DATA_DIR}`);
  });
}

module.exports = app;
