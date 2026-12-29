'use strict';

/**
 * 一键截屏识图：把屏幕上的题目 / 代码 / 白板截图，直接交给多模态模型读图并给出参考答案。
 * 只做一次模型调用（不先 OCR 再问答），保证答辩现场的首字延迟。
 * 构造的是 OpenAI 兼容 Chat Completions 的 image_url 多模态消息。
 */

const VISION_EXTRA_PROMPT = `

【截屏识图专项要求】
现在用户附上的是答辩现场的一张屏幕截图，可能是评委出的题目、一段代码、算法/数据结构图、系统架构白板、公式、表格或实验结果图。
1. 先精准读图：把图中的文字、代码、符号、数字、选项、图形关系看清楚，不要凭常见题型猜测；图中文字有歧义时按最合理的方式还原并简短说明。
2. 判断题型后直接给出参考解答：
   - 概念/原理题：先给结论，再讲清专业依据、关键条件与容易踩的坑；
   - 代码/算法题：说明思路、关键步骤、时间与空间复杂度，必要时给出可直接照着写的核心代码或伪代码；
   - 白板/架构/流程图：解释各模块职责、数据流与调用关系，指出设计取舍；
   - 计算/表格题：列出计算依据与结果，数字一律以图中为准。
3. 结合上面的答辩材料摘录与你的计算机专业判断作答：涉及「我做了什么」时依据材料并标注（来源：文件名 · 页码/节）；图中题目本身属于通用专业知识时，用专业功底讲透，不需要来源标注。
4. 输出仍是可直接照念的中文第一人称口述回答，2-4 个自然段；可以用短小标题或编号让答案在答辩现场更容易扫读，但不要写成论文或点评，第一行就进入正题。
5. 图中看不清、被遮挡或信息不足的部分，直接说明「这部分看不清」，再基于可见信息给出最合理的推断与补充办法，不要编造图中不存在的数据。`;

const VISION_USER_TEXT = `请读取这张屏幕截图，按上面的要求给出答辩现场可直接照念的参考答案。{NOTE}{CONTEXT}`;

/** 校验并归一化前端传来的 data URL 图片。 */
function normalizeImage(image) {
  const raw = String(image || '').trim();
  const match = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/i.exec(raw);
  if (!match) throw new Error('图片格式不正确：需要 PNG / JPEG / WebP 的 base64 截图。');
  const type = match[1].toLowerCase() === 'jpg' ? 'jpeg' : match[1].toLowerCase();
  const base64 = match[2].replace(/\s/g, '');
  if (!base64) throw new Error('截图内容为空。');
  if (Buffer.byteLength(base64, 'utf8') > 12 * 1024 * 1024) {
    throw new Error('截图过大（超过 12MB），请缩小窗口或降低截图质量后重试。');
  }
  return `data:image/${type};base64,${base64}`;
}

/**
 * 构造多模态消息。context 来自 selectContext()（页/节级材料摘录），
 * 只做文本拼接，不改用户的模型、temperature、tokens 等任何设置。
 */
function buildVisionMessages({ image, note = '', context = null, systemPrompt = '' }) {
  const dataUrl = normalizeImage(image);
  const excerpts = context?.excerpts || [];
  const contextText = excerpts.length
    ? `\n\n【与截图相关的答辩材料摘录】\n` +
      excerpts.map((e) => `[来源：${e.docName} · ${e.location}]\n${String(e.text || '').slice(0, 1200)}`).join('\n\n---\n\n').slice(0, 12000)
    : '';
  const noteText = String(note || '').trim()
    ? `\n【补充说明 / 老师口头要求】${String(note).trim().slice(0, 500)}`
    : '';

  const messages = [
    { role: 'system', content: `${systemPrompt || ''}${VISION_EXTRA_PROMPT}`.trim() },
    {
      role: 'user',
      content: [
        {
          type: 'text',
          text: VISION_USER_TEXT.replace('{NOTE}', noteText).replace('{CONTEXT}', contextText),
        },
        { type: 'image_url', image_url: { url: dataUrl, detail: 'high' } },
      ],
    },
  ];
  return messages;
}

const VISION_MODE_LABEL = '一键截屏识图';

module.exports = { normalizeImage, buildVisionMessages, VISION_MODE_LABEL, VISION_EXTRA_PROMPT };
