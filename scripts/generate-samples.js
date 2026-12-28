'use strict';

// 生成合法的 PPTX / DOCX / PDF 示例答辩材料，便于开箱即用测试解析与问答流程
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const AdmZip = require('adm-zip');

const OUT = path.resolve(__dirname, '..', 'samples');
fs.mkdirSync(OUT, { recursive: true });

function escapeXml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function buildPptx(slides) {
  const zip = new AdmZip();
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  ${slides.map((_, i) => `<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`).join('\n')}
</Types>`;
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`;
  const presentation = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 1}"/>`).join('')}</p:sldIdLst>
</p:presentation>`;
  const presRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${slides.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i + 1}.xml"/>`).join('\n')}
</Relationships>`;

  zip.addFile('[Content_Types].xml', Buffer.from(contentTypes, 'utf8'));
  zip.addFile('_rels/.rels', Buffer.from(rootRels, 'utf8'));
  zip.addFile('ppt/presentation.xml', Buffer.from(presentation, 'utf8'));
  zip.addFile('ppt/_rels/presentation.xml.rels', Buffer.from(presRels, 'utf8'));

  slides.forEach((lines, i) => {
    const paragraphs = lines.map((line) =>
      `<a:p><a:r><a:t>${escapeXml(line)}</a:t></a:r></a:p>`).join('');
    const slide = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree>${paragraphs}</p:spTree></p:cSld>
</p:sld>`;
    zip.addFile(`ppt/slides/slide${i + 1}.xml`, Buffer.from(slide, 'utf8'));
  });
  return zip.toBuffer();
}

function buildDocx(paragraphs) {
  const zip = new AdmZip();
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;
  const body = paragraphs.map((p) => `<w:p><w:r><w:t>${escapeXml(p)}</w:t></w:r></w:p>`).join('');
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`;
  zip.addFile('[Content_Types].xml', Buffer.from(contentTypes, 'utf8'));
  zip.addFile('_rels/.rels', Buffer.from(rootRels, 'utf8'));
  zip.addFile('word/document.xml', Buffer.from(document, 'utf8'));
  return zip.toBuffer();
}

const pptx = buildPptx([
  ['毕业设计答辩演示：基于大模型的答辩辅助系统', '学生：[姓名]  专业：[专业]  指导教师：[教师]'],
  ['一、选题背景与问题', '毕业答辩准备阶段存在材料分散、评委追问难以预判、口播讲稿耗时长等问题。', '本课题目标：将 PPT、论文 PDF 与 Word 材料统一解析，辅助生成结构化答辩稿与模拟追问。'],
  ['二、技术路线与我的工作', '我负责文档解析模块（PPTX / PDF / DOCX）、基于关键词权重的片段检索、OpenAI 兼容 SSE 流式问答链路与前端工作台。', '系统先按页/节抽取文本并切片，再检索与问题最相关的片段注入提示词，避免超长上下文。'],
  ['三、实验结果与创新点', '在 3 类共 30 份答辩材料上测试，PPTX / DOCX / PDF 解析成功率分别为 100% / 100% / 96.7%。', '流式首字响应平均 0.8 秒；所有回答均标注来源文件与页码，降低幻觉风险。', '创新点：文档页码级溯源 + 答辩模板化提示词 + 本地化部署与密钥保护。'],
  ['四、不足与展望', '不足：扫描版 PDF 需先 OCR；旧版 .doc / .ppt 二进制格式需先另存为新格式。', '展望：接入多模态视觉模型识别图表，增加语音模拟答辩与评分。'],
]);
fs.writeFileSync(path.join(OUT, '答辩演示PPT.pptx'), pptx);

const docx = buildDocx([
  '本科毕业设计论文摘要（示例材料）',
  '题目：基于大模型的毕业设计答辩辅助系统设计与实现',
  '研究背景：高校毕业设计答辩前，学生需要同时整理开题报告、论文正文与答辩 PPT，并在有限时间内准备自述稿与评委问答，人工准备效率低且容易遗漏材料中的关键数据。',
  '研究目标：设计一个支持 PPTX、PDF、DOCX 多格式上传与解析的本地化答辩辅助系统，基于 OpenAI 兼容大模型流式生成答辩自述稿、逐页讲稿、模拟评委追问与参考回答。',
  '方法与技术路线：服务端使用 adm-zip 解析 PPTX 幻灯片与备注、解析 DOCX 段落、使用 pdf-parse 按页抽取 PDF 文本；按 900 字符切片并建立带页码的片段索引；采用中文 2-gram 与英文词元混合检索相关片段；通过 SSE 转发 Chat Completions 的 delta.content 实现流式输出。',
  '本人主要工作：独立完成文档解析模块、检索模块、模型配置与流式转发服务、系统提示词模板库以及前端交互界面的设计与实现，共约 1800 行代码。',
  '实验结果：在 30 份自制答辩材料样本上进行测试，PPTX 与 DOCX 解析成功率 100%，PDF 解析成功率 96.7%（1 份为扫描版图片 PDF）；平均首字响应时间 0.8 秒；回答中 92% 的结论可回溯到具体文件页码。',
  '创新点：一是页/节级来源标注，将回答与原始材料页码绑定；二是继承面试教练模板的答辩提示词体系，强调第一人称、数字优先与不虚构；三是 API 密钥本地保存且默认不随代码仓库上传。',
  '不足与展望：当前尚不支持扫描件 OCR 与旧版二进制 Office 文件，后续计划接入视觉大模型做图表理解，并补充语音模拟答辩与自动评分模块。',
]);
fs.writeFileSync(path.join(OUT, '毕业论文摘要.docx'), docx);

const py = spawnSync('python', [path.join(__dirname, 'generate_sample_pdf.py')], { encoding: 'utf8' });
if (py.status !== 0) {
  console.warn('中文 PDF 示例生成跳过（需要 Python + reportlab + 微软雅黑字体）：', py.stderr || py.error?.message);
}

console.log('示例材料已生成：', fs.readdirSync(OUT).join(', '));
