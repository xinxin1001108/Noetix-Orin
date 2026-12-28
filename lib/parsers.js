'use strict';

const AdmZip = require('adm-zip');
const pdfParse = require('pdf-parse/lib/pdf-parse.js');

const ALLOWED_EXTENSIONS = new Set(['.pptx', '.ppt', '.pdf', '.docx', '.doc', '.txt', '.md']);
const LEGACY_EXTENSIONS = new Set(['.ppt', '.doc']);
const OLE2_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

function decodeXmlEntities(input) {
  return String(input || '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => safeFromCodePoint(parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, dec) => safeFromCodePoint(parseInt(dec, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function safeFromCodePoint(code) {
  try {
    return Number.isFinite(code) ? String.fromCodePoint(code) : '';
  } catch (_) {
    return '';
  }
}

function cleanText(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractTagContents(xml, tagName) {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)</${tagName}>`, 'g');
  const out = [];
  let match;
  while ((match = re.exec(xml)) !== null) {
    const value = decodeXmlEntities(match[1].replace(/<[^>]+>/g, ''));
    if (value.trim()) out.push(value.trim());
  }
  return out;
}

function parsePptx(buffer, fileName) {
  const zip = new AdmZip(buffer);
  const entries = zip.getEntries()
    .filter((e) => /^ppt\/slides\/slide(\d+)\.xml$/i.test(e.entryName))
    .sort((a, b) => {
      const na = Number(a.entryName.match(/slide(\d+)\.xml$/i)[1]);
      const nb = Number(b.entryName.match(/slide(\d+)\.xml$/i)[1]);
      return na - nb;
    });

  if (!entries.length) {
    throw new Error('PPTX 中未找到幻灯片页面，请确认文件未损坏。');
  }

  const pages = entries.map((entry, index) => {
    const xml = entry.getData().toString('utf8');
    // 按段落聚合 <a:t>，保留 PPT 的文本阅读顺序
    const paragraphs = xml.split(/<\/a:p>/).map((part) => {
      const runs = extractTagContents(part, 'a:t');
      return runs.join('').trim();
    }).filter(Boolean);
    // 备注页（如有）
    const noteName = entry.entryName.replace('ppt/slides/slide', 'ppt/notesSlides/notesSlide');
    const noteEntry = zip.getEntry(noteName);
    let notes = '';
    if (noteEntry) {
      const noteXml = noteEntry.getData().toString('utf8');
      notes = extractTagContents(noteXml, 'a:t').join(' ').trim();
    }
    const body = paragraphs.join('\n');
    const text = notes ? `${body}\n[演讲备注] ${notes}` : body;
    return {
      location: `第 ${index + 1} 页`,
      pageNumber: index + 1,
      text: cleanText(text),
    };
  }).filter((p) => p.text);

  return { pages, fullText: pages.map((p) => `【${p.location}】\n${p.text}`).join('\n\n') };
}

function parseDocx(buffer) {
  const zip = new AdmZip(buffer);
  const entry = zip.getEntry('word/document.xml');
  if (!entry) throw new Error('DOCX 中未找到 word/document.xml，请确认文件未损坏。');

  const xml = entry.getData().toString('utf8');
  const bodyMatch = xml.match(/<w:body>([\s\S]*?)<\/w:body>/i);
  const bodyXml = bodyMatch ? bodyMatch[1] : xml;
  const paragraphs = bodyXml.split(/<\/w:p>/).map((part) => {
    const withTabs = part.replace(/<w:tab\s*\/>/g, '\t');
    return extractTagContents(withTabs, 'w:t').join('').trim();
  }).filter(Boolean);

  if (!paragraphs.length) {
    throw new Error('未从 Word 文档中提取到正文文本（若内容为图片扫描件，请先做 OCR）。');
  }

  // 以 25 个段落为一组，形成带位置的页段
  const groupSize = 25;
  const pages = [];
  for (let i = 0; i < paragraphs.length; i += groupSize) {
    const slice = paragraphs.slice(i, i + groupSize);
    pages.push({
      location: `第 ${Math.floor(i / groupSize) + 1} 节（段落 ${i + 1}-${i + slice.length}）`,
      pageNumber: Math.floor(i / groupSize) + 1,
      text: cleanText(slice.join('\n')),
    });
  }
  return { pages, fullText: pages.map((p) => `【${p.location}】\n${p.text}`).join('\n\n') };
}

async function parsePdf(buffer) {
  const pageTexts = [];
  let numPages = 0;
  const data = await pdfParse(buffer, {
    pagerender: async function (pageData) {
      const options = { normalizeWhitespace: false, disableCombineTextItems: false };
      const textContent = await pageData.getTextContent(options);
      let lastY = null;
      let text = '';
      for (const item of textContent.items) {
        const y = Array.isArray(item.transform) ? item.transform[5] : null;
        if (lastY !== null && y !== null && Math.abs(y - lastY) > 3) {
          text += '\n' + (item.str || '');
        } else {
          text += (item.str || '');
        }
        lastY = y;
      }
      pageTexts.push(cleanText(text));
      return text;
    },
  });
  numPages = data.numpages || pageTexts.length;
  const pages = pageTexts.map((text, i) => ({
    location: `第 ${i + 1} 页`,
    pageNumber: i + 1,
    text,
  })).filter((p) => p.text);

  if (!pages.length) {
    throw new Error('未从 PDF 中提取到文本（扫描版 PDF 需先进行 OCR 识别）。');
  }
  return { pages, pageCount: numPages, fullText: pages.map((p) => `【${p.location}】\n${p.text}`).join('\n\n') };
}

function parsePlainText(buffer, fileName, ext) {
  const text = cleanText(buffer.toString('utf8').replace(/^\uFEFF/, ''));
  if (!text) throw new Error('文本文件为空。');
  const lines = text.split('\n');
  const groupSize = ext === '.md' ? 60 : 80;
  const pages = [];
  for (let i = 0; i < lines.length; i += groupSize) {
    const slice = lines.slice(i, i + groupSize);
    pages.push({
      location: `第 ${Math.floor(i / groupSize) + 1} 段（行 ${i + 1}-${i + slice.length}）`,
      pageNumber: Math.floor(i / groupSize) + 1,
      text: cleanText(slice.join('\n')),
    });
  }
  return { pages, fullText: text };
}

function makeChunks(pages, docId, docName, chunkSize = 900, overlap = 120) {
  const chunks = [];
  for (const page of pages) {
    const text = page.text || '';
    if (text.length <= chunkSize) {
      chunks.push({ docId, docName, location: page.location, text: text });
      continue;
    }
    let start = 0;
    let part = 0;
    while (start < text.length) {
      const end = Math.min(start + chunkSize, text.length);
      chunks.push({
        docId,
        docName,
        location: part === 0 ? page.location : `${page.location} · 续${part}`,
        text: text.slice(start, end).trim(),
      });
      if (end >= text.length) break;
      start = Math.max(start + 1, end - overlap);
      part += 1;
    }
  }
  return chunks.filter((c) => c.text);
}

async function parseDocument(buffer, originalName, docId) {
  const ext = require('path').extname(originalName).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    throw new Error(`不支持的文件格式 ${ext || '（无扩展名）'}，仅支持 PPTX / PDF / DOCX / TXT / MD。`);
  }
  const isOle2 = buffer.length >= 8 && buffer.subarray(0, 8).equals(OLE2_MAGIC);
  if (LEGACY_EXTENSIONS.has(ext) || (isOle2 && ['.pptx', '.docx'].includes(ext))) {
    throw new Error(`检测到旧版二进制 Office 格式（${ext}），请另存为 .pptx / .docx 后重新上传。`);
  }

  let result;
  if (ext === '.pptx') result = parsePptx(buffer, originalName);
  else if (ext === '.docx') result = parseDocx(buffer);
  else if (ext === '.pdf') result = await parsePdf(buffer);
  else result = parsePlainText(buffer, originalName, ext);

  const pages = (result.pages || []).filter((p) => p.text);
  const chunks = makeChunks(pages, docId, originalName);
  return {
    docId,
    name: originalName,
    ext,
    pages,
    chunks,
    fullText: cleanText(result.fullText || pages.map((p) => p.text).join('\n\n')),
    pageCount: result.pageCount || pages.length,
    charCount: chunks.reduce((sum, c) => sum + c.text.length, 0),
  };
}

module.exports = {
  ALLOWED_EXTENSIONS,
  parseDocument,
  cleanText,
};
