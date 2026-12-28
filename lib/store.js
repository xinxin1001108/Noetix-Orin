'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DEFAULT_SYSTEM_PROMPT } = require('./prompts');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = process.env.DEFENSE_DATA_DIR
  ? path.resolve(process.env.DEFENSE_DATA_DIR)
  : path.join(ROOT, 'data');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const PARSED_DIR = path.join(DATA_DIR, 'parsed');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const DOCS_FILE = path.join(DATA_DIR, 'documents.json');
const HISTORY_FILE = path.join(DATA_DIR, 'history.json');

function ensureDirs() {
  for (const dir of [DATA_DIR, UPLOADS_DIR, PARSED_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function writeJson(file, value) {
  ensureDirs();
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

const DEFAULT_SETTINGS = {
  apiBaseUrl: 'https://api.deepseek.com/v1',
  apiKey: '',
  model: 'deepseek-chat',
  visionModel: '',
  temperature: 0.6,
  maxTokens: 1600,
  answerWordLimit: 700,
  jsonMode: false,
  useMaxCompletionTokens: false,
  customSystemPrompt: '',
  demoMode: true,
  asrEngine: 'browser', // browser | api
  asrBaseUrl: 'https://api.openai.com/v1',
  asrModel: 'whisper-1',
  asrApiKey: '',
  autoAnswer: true,
  speakAnswer: false,
};

function getSettings() {
  return { ...DEFAULT_SETTINGS, ...readJson(SETTINGS_FILE, {}) };
}

function saveSettings(patch) {
  const current = getSettings();
  const allowed = Object.keys(DEFAULT_SETTINGS);
  const next = { ...current };
  for (const key of allowed) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) {
      next[key] = patch[key];
    }
  }
  // 填入真实 API Key 时自动关闭演示模式，除非显式指定
  if (patch.apiKey && String(patch.apiKey).trim() && !Object.prototype.hasOwnProperty.call(patch, 'demoMode')) {
    next.demoMode = false;
  }
  writeJson(SETTINGS_FILE, next);
  return publicSettings(next);
}

/**
 * 是否已经填写有效 API Key。填了 Key 就一律走真实大模型，
 * 避免「演示模式」开关残留导致用户误以为 API 没被调用。
 */
function isDemoMode(settings = getSettings()) {
  return Boolean(settings.demoMode) && !String(settings.apiKey || '').trim();
}

function publicSettings(settings = getSettings()) {
  const { apiKey, asrApiKey, ...rest } = settings;
  return {
    ...rest,
    demoMode: isDemoMode(settings),
    hasApiKey: Boolean(apiKey && apiKey.trim()),
    apiKeyMasked: apiKey ? `${apiKey.slice(0, 4)}****${apiKey.slice(-4)}` : '',
    hasAsrApiKey: Boolean(asrApiKey && asrApiKey.trim()),
    asrApiKeyMasked: asrApiKey ? `${asrApiKey.slice(0, 4)}****${asrApiKey.slice(-4)}` : '',
    effectiveSystemPrompt: rest.customSystemPrompt.trim() || DEFAULT_SYSTEM_PROMPT,
    builtinSystemPrompt: DEFAULT_SYSTEM_PROMPT,
  };
}

function getEffectiveSystemPrompt() {
  const s = getSettings();
  return s.customSystemPrompt.trim() || DEFAULT_SYSTEM_PROMPT;
}

function listDocuments() {
  const docs = readJson(DOCS_FILE, []);
  return docs.map((d) => ({ ...d, preview: (d.preview || '').slice(0, 220) }));
}

function getDocumentMeta(id) {
  return readJson(DOCS_FILE, []).find((d) => d.id === id) || null;
}

function loadParsed(id) {
  const file = path.join(PARSED_DIR, `${id}.json`);
  return readJson(file, null);
}

function saveParsed(parsed, originalBuffer, originalName) {
  ensureDirs();
  const id = crypto.randomBytes(8).toString('hex');
  const storedName = `${id}${path.extname(originalName).toLowerCase()}`;
  const storedPath = path.join(UPLOADS_DIR, storedName);
  fs.writeFileSync(storedPath, originalBuffer);

  const payload = { ...parsed, docId: id, storedName };
  writeJson(path.join(PARSED_DIR, `${id}.json`), payload);

  const docs = readJson(DOCS_FILE, []);
  docs.push({
    id,
    name: parsed.name,
    ext: parsed.ext,
    size: originalBuffer.length,
    pages: parsed.pages.length,
    pageCount: parsed.pageCount,
    charCount: parsed.charCount,
    chunkCount: parsed.chunks.length,
    preview: parsed.fullText.slice(0, 220),
    uploadedAt: new Date().toISOString(),
    storedName,
  });
  writeJson(DOCS_FILE, docs);
  return payload;
}

function deleteDocument(id) {
  const docs = readJson(DOCS_FILE, []);
  const target = docs.find((d) => d.id === id);
  if (!target) return false;
  writeJson(DOCS_FILE, docs.filter((d) => d.id !== id));
  for (const file of [path.join(PARSED_DIR, `${id}.json`), path.join(UPLOADS_DIR, target.storedName || '')]) {
    try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch (_) { /* ignore */ }
  }
  return true;
}

function listHistory(limit = 100) {
  return readJson(HISTORY_FILE, []).slice(-limit).reverse();
}

function appendHistory(entry) {
  const history = readJson(HISTORY_FILE, []);
  history.push({
    id: crypto.randomBytes(6).toString('hex'),
    createdAt: new Date().toISOString(),
    ...entry,
  });
  // 最多保留 200 条
  const trimmed = history.slice(-200);
  writeJson(HISTORY_FILE, trimmed);
  return entry;
}

function clearHistory() {
  writeJson(HISTORY_FILE, []);
}

module.exports = {
  DATA_DIR,
  DEFAULT_SETTINGS,
  ensureDirs,
  getSettings,
  saveSettings,
  publicSettings,
  isDemoMode,
  getEffectiveSystemPrompt,
  listDocuments,
  getDocumentMeta,
  loadParsed,
  saveParsed,
  deleteDocument,
  listHistory,
  appendHistory,
  clearHistory,
};
