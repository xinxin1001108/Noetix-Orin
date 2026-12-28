'use strict';

/**
 * 从已上传的答辩材料里抽取「答辩专有词表」。
 *
 * 用途有两个（都针对模糊发音 / 专业词误识别）：
 *  1) 作为 faster-whisper 的 initial_prompt，让声学模型在解码时偏向材料里真实存在的术语；
 *  2) 作为大模型做语音转写语义纠错时的候选词表。
 *
 * 不引入分词依赖：英文/数字按 token 抽取，中文按 2-8 字 n-gram 频次统计并过滤常见虚词，
 * 再按「出现次数 × 长度权重」排序，取前 N 个。Whisper 的 initial_prompt 宜短，故限制总长度。
 */

const EN_TOKEN_RE = /[A-Za-z][A-Za-z0-9+#._-]{1,23}/g;
const CN_CHUNK_RE = /[\u4e00-\u9fa5]{2,8}/g;
const CN_SPLIT_RE = /[^\u4e00-\u9fa5]+/;

const STOP_EN = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'into', 'are', 'was', 'were', 'has', 'have', 'had',
  'not', 'but', 'you', 'your', 'our', 'can', 'will', 'use', 'using', 'used', 'also', 'than', 'then', 'when',
  'where', 'which', 'what', 'how', 'why', 'all', 'any', 'one', 'two', 'three', 'more', 'most', 'some',
  'http', 'https', 'www', 'com', 'cn', 'org', 'pdf', 'ppt', 'pptx', 'docx', 'doc', 'txt', 'md', 'jpg', 'png',
  'table', 'figure', 'fig', 'page', 'chapter', 'section', 'index', 'abstract', 'contents', 'summary',
  'name', 'date', 'time', 'year', 'type', 'value', 'result', 'results', 'data', 'based', 'show', 'shows',
  'file', 'files', 'size', 'version', 'default', 'true', 'false', 'null', 'none', 'get', 'set', 'new',
  'increasingly', 'becoming', 'systematic', 'applied', 'sciences', 'information', 'applications',
  'technologies', 'education', 'generation', 'learning', 'based', 'study', 'studies', 'paper',
  'approach', 'model', 'models', 'system', 'systems', 'student', 'students', 'teacher', 'teachers',
  'analysis', 'design', 'development', 'implementation', 'conclusion', 'introduction', 'background',
  'research', 'technology', 'science', 'review', 'method', 'methods', 'process', 'framework',
]);

const STOP_CN = /^(?:我们|你们|他们|这个|那个|这些|那些|可以|因为|所以|但是|如果|虽然|然后|以及|并且|进行|通过|使用|采用|实现|完成|设计|开发|分析|研究|问题|方法|结果|内容|方面|情况|时候|目前|主要|相关|不同|相同|一个|一种|一些|首先|其次|最后|综上|本文|本章|本节|如下|所示|其中|此外|同时|并且|或者|对于|关于|具有|没有|就是|这样|怎样|什么|为什么|如何|是否|能够|需要|应该|可能|比较|非常|更加|已经|正在|将会|提出|给出|得到|达到|基于|根据|按照|为了|由于|不仅|而且|以及|大学|学院|专业|学生|教师|指导|答辩|毕业|设计|论文|目录|第一章|第二章|第三章|第四章|第五章)$/;

/** 中文 n-gram 噪声过滤：含常见虚词起止、叠字、纯量词结构的直接丢掉。 */
const CN_EDGE_RE = /^(?:的|了|和|与|或|在|是|有|把|被|让|使|对|从|到|为|以|及|等|中|上|下|内|外|前|后|时|里|着|过|们|这|那|其|之|而|并|且|就|都|也|还|很|更|最|不|无|各|每|该|此|由|向|所|者|来|去|做|说|明|第|个|些|种|项|次|条|类|点|方面)/;
const CN_TAIL_RE = /(?:的|了|和|与|或|在|是|有|把|被|让|使|对|从|到|为|以|及|等|中|上|下|内|外|前|后|时|里|着|过|们|这|那|其|之|而|并|且|就|都|也|还|很|更|最|不|无|各|每|该|此|由|向|所|者)$/;

function collectEn(fullText) {
  const counts = new Map();
  for (const raw of fullText.match(EN_TOKEN_RE) || []) {
    const token = raw.replace(/[._-]+$/, '');
    const lower = token.toLowerCase();
    if (token.length < 3 || token.length > 24 || STOP_EN.has(lower)) continue;
    if (/^\d/.test(token)) continue;
    counts.set(token, (counts.get(token) || 0) + 1);
  }
  return counts;
}

function collectCn(fullText) {
  const counts = new Map();
  for (const sentence of fullText.split(CN_SPLIT_RE)) {
    if (sentence.length < 2 || sentence.length > 4000) continue;
    // 每个短句内做 2-6 字滑动窗口；只统计在整篇里重复出现的组合
    for (let n = 2; n <= 6; n += 1) {
      for (let i = 0; i + n <= sentence.length; i += 1) {
        const gram = sentence.slice(i, i + n);
        if (STOP_CN.test(gram) || CN_EDGE_RE.test(gram) || CN_TAIL_RE.test(gram)) continue;
        if (/^(.)\1+$/.test(gram)) continue;
        counts.set(gram, (counts.get(gram) || 0) + 1);
      }
    }
  }
  return counts;
}

/** 去掉被更长且同频（或更高频）词条完全包含的短词，并抑制中文 n-gram 的滑动碎片。 */
function sharesLongRun(a, b, n = 3) {
  for (let i = 0; i + n <= a.length; i += 1) {
    if (b.includes(a.slice(i, i + n))) return true;
  }
  return false;
}

function pruneSubstrings(entries, limit, chinese = false) {
  const picked = [];
  for (const item of entries) {
    if (picked.length >= limit) break;
    if (picked.some((p) => p.text.includes(item.text) && p.score >= item.score * 0.85)) continue;
    if (chinese && picked.some((p) => sharesLongRun(p.text, item.text, 3))) continue;
    picked.push(item);
  }
  return picked;
}

/**
 * @param {Array<{name:string, fullText?:string}>} documents
 * @param {{limit?:number, maxChars?:number}} options
 * @returns {{terms:string[], prompt:string, documentNames:string[], charCount:number}}
 */
function buildVocabulary(documents = [], options = {}) {
  const limit = options.limit || 60;
  const maxChars = options.maxChars || 420;
  const en = new Map();
  const cn = new Map();
  const documentNames = [];

  for (const doc of documents) {
    if (doc.name) documentNames.push(String(doc.name));
    const fullText = String(doc.fullText || '');
    if (!fullText) continue;
    for (const [k, v] of collectEn(fullText)) en.set(k, (en.get(k) || 0) + v);
    for (const [k, v] of collectCn(fullText)) cn.set(k, (cn.get(k) || 0) + v);
  }

  const enEntries = [...en.entries()]
    // 只出现一次的普通小写词多半是行文用词，不是专有名词
    .filter(([token, c]) => c >= 2 || /[A-Z]|[0-9]|[-+#.]/.test(token))
    .map(([text, count]) => ({ text, score: count * 2 + Math.min(text.length, 12) / 12 }))
    .sort((a, b) => b.score - a.score);
  const cnEntries = [...cn.entries()]
    .filter(([text, count]) => count >= 2 && text.length >= 2)
    .map(([text, count]) => ({ text, score: count * (1 + (text.length - 2) * 0.35) }))
    .sort((a, b) => b.score - a.score);

  const terms = [
    ...pruneSubstrings(enEntries, Math.ceil(limit * 0.45)).map((e) => e.text),
    ...pruneSubstrings(cnEntries, Math.ceil(limit * 0.55), true).map((e) => e.text),
  ];

  // 论文题目本身通常信息密度最高，优先放进词表
  const titles = documentNames
    .map((n) => n.replace(/\.[^.]+$/, '').replace(/[（(].*?[)）]/g, '').trim())
    .filter((n) => n.length >= 3 && n.length <= 40);
  const ordered = [...new Set([...titles, ...terms])];

  let length = 0;
  const picked = [];
  for (const term of ordered) {
    if (length + term.length + 1 > maxChars) break;
    picked.push(term);
    length += term.length + 1;
  }
  // prompt 用顿号分隔更接近自然语言，利于 Whisper 的语言模型先验
  const list = picked.join('、');
  return {
    terms: picked,
    prompt: list ? `以下是本次本科毕业设计答辩涉及的术语与专有名词：${list}。` : '',
    documentNames,
    charCount: list.length,
  };
}

module.exports = { buildVocabulary };
