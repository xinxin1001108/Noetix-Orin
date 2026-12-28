'use strict';

const { loadParsed } = require('./store');

const STOPWORDS = new Set([
  '的', '了', '和', '是', '在', '有', '与', '及', '对', '我', '你', '他', '它', '们', '这', '那',
  '一个', '一下', '一些', '什么', '怎么', '如何', '为什么', '可以', '请', '帮我', '给', '用',
  'the', 'a', 'an', 'of', 'to', 'in', 'for', 'and', 'is', 'are', 'with', 'on', 'by', 'from',
]);

const MODE_KEYWORDS = {
  qa: ['结论', '结果', '方法', '实现', '创新', '实验', '数据', '背景', '问题', '目标'],
  mock: ['创新点', '实验结果', '技术路线', '研究方法', '不足', '展望', '对比', '数据集', '选题'],
  risk_review: ['不足', '局限', '缺陷', '问题', '实验', '数据', '验证', '对比', '假设', '误差', '展望'],
  self_intro: ['摘要', '背景', '目标', '方法', '实现', '结果', '创新', '结论', '展望'],
  slide_script: [],
  summary: [],
};

function tokenize(text) {
  const lower = String(text || '').toLowerCase();
  const tokens = new Set();
  // 英文与数字词
  const latin = lower.match(/[a-z0-9][a-z0-9_.-]{1,}/g) || [];
  for (const w of latin) if (!STOPWORDS.has(w)) tokens.add(w);
  // 中文按 2-gram 切分，兼顾未登录词
  const hanBlocks = lower.match(/[\u4e00-\u9fa5]{2,}/g) || [];
  for (const block of hanBlocks) {
    for (let i = 0; i < block.length - 1; i++) {
      const gram = block.slice(i, i + 2);
      if (!STOPWORDS.has(gram)) tokens.add(gram);
    }
  }
  return tokens;
}

function scoreChunk(chunk, queryTokens, bonusTokens) {
  const textTokens = tokenize(`${chunk.docName} ${chunk.location} ${chunk.text}`);
  let score = 0;
  for (const t of queryTokens) if (textTokens.has(t)) score += 3;
  for (const t of bonusTokens) if (textTokens.has(t)) score += 1;
  // 适度归一化，避免长片段单纯因为字数多而胜出
  return score / Math.sqrt(Math.max(1, chunk.text.length / 200));
}

function selectContext({ documentIds = [], mode = 'qa', question = '', budget = 12000, maxExcerpts = 24 } = {}) {
  const allDocs = [];
  for (const id of documentIds) {
    const parsed = loadParsed(id);
    if (parsed) allDocs.push(parsed);
  }

  const documents = allDocs.map((d) => ({
    id: d.docId,
    name: d.name,
    ext: d.ext,
    pages: d.pages.length,
    charCount: d.charCount,
    pageTitles: d.pages.slice(0, 30).map((p) => `${p.location}: ${p.text.slice(0, 60).replace(/\n/g, ' ')}`),
  }));

  const chunks = allDocs.flatMap((d) => d.chunks || []);
  const queryTokens = tokenize(question);
  const bonusTokens = tokenize((MODE_KEYWORDS[mode] || []).join(' '));
  const ranked = ['qa', 'mock', 'risk_review'].includes(mode) && (queryTokens.size || bonusTokens.size)
    ? chunks
        .map((c, idx) => ({ c, idx, score: scoreChunk(c, queryTokens, bonusTokens) }))
        .sort((a, b) => b.score - a.score)
    : chunks.map((c, idx) => ({ c, idx, score: 1 }));

  const picked = [];
  let used = 0;
  const perDocCount = {};
  for (const item of ranked) {
    const { c } = item;
    if (used + c.text.length > budget) continue;
    const key = c.docId;
    perDocCount[key] = perDocCount[key] || 0;
    if (perDocCount[key] >= 8 && ranked.length > 8) continue;
    picked.push(item);
    perDocCount[key] += 1;
    used += c.text.length;
    if (picked.length >= maxExcerpts || used >= budget * 0.9) break;
  }
  picked.sort((a, b) => a.idx - b.idx);

  return {
    documents,
    excerpts: picked.map((p) => ({
      docId: p.c.docId,
      docName: p.c.docName,
      location: p.c.location,
      text: p.c.text,
      score: Number(p.score.toFixed(2)),
    })),
    totalChunks: chunks.length,
    selectedChunks: picked.length,
  };
}

module.exports = { selectContext, tokenize };
