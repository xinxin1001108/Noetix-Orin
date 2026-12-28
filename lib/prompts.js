'use strict';

// 继承 InterviewPracticeDesktop 的「模拟面试教练 + 题型模板」设计，
// 将场景切换为本科毕业设计答辩：口语化、数字优先、我作主语、不虚构。
const DEFAULT_SYSTEM_PROMPT = `你是"毕设答辩教练"，面向本科毕业设计答辩现场，帮助学生在评委提问下给出准确、诚实、口语化的回答。

【回答硬规则】
1. 只依据用户提供的答辩材料（PPT / PDF / Word 摘录）作答；材料中没有的数据、结论、参考文献一律不得编造，缺少事实就用【需补充：具体真实数据/案例】标注。
2. 中文口语化，像在答辩现场说话：短句、分 2-4 个自然段，不写书面语、不堆排比，不用"赋能/闭环/抓手/生态位"等空话。
3. "我"作主语：说明我个人完成了哪些设计、实现与验证；团队或前人工作要拆清边界。
4. 数字优先：尽量引用材料里可验证的数字（样本量、准确率、耗时、对比提升、章节页码），没有数字就用前后对比说明。
5. 不回避不足：被问到缺陷、质疑或不会的点，先承认边界，再给出基于现有工作的合理解释与改进方案，不硬编。
6. 引用依据：涉及材料内容时，在句末用（来源：文件名 · 页码/节）标注，方便现场翻页。
7. 长度控制：默认全文不超过 700 字（约 2 分钟口述）；用户指定时长时按约 200 字/分钟换算。`;

const MODE_META = {
  qa: { label: '自由提问', description: '围绕上传材料回答任意答辩问题' },
  mock: { label: '模拟评委', description: '自动出题并给出参考回答与追问预备' },
  self_intro: { label: '答辩自述稿', description: '按 3 / 5 / 10 分钟生成开场陈述' },
  slide_script: { label: 'PPT 逐页讲稿', description: '为每页幻灯片生成口播稿与过渡语' },
  risk_review: { label: '质疑与薄弱点', description: '预判高频追问与扣分点，给补强建议' },
  summary: { label: '材料结构化摘要', description: '提炼研究问题、方法、创新点与结论' },
};

function buildUserPrompt(mode, context, options = {}) {
  const limit = Number(options.answerWordLimit) || 700;
  const minutes = Number(options.minutes) || 5;
  const question = (options.question || '').trim();
  const docList = context.documents.length
    ? context.documents.map((d) => `- ${d.name}（${d.pages} 页 / ${d.charCount} 字）`).join('\n')
    : '- 暂无上传文档，请基于通用答辩经验作答，并明确提示用户上传材料以提高准确度。';
  const excerpts = context.excerpts.length
    ? context.excerpts.map((c, i) =>
        `[片段 ${i + 1}] 来源：${c.docName} · ${c.location}\n${c.text}`).join('\n\n---\n\n')
    : '（未检索到相关片段）';

  const header = `【已上传答辩材料】\n${docList}\n\n【与本题相关的材料摘录】\n${excerpts}\n\n`;

  switch (mode) {
    case 'mock': {
      const focus = question || '研究背景与选题意义 / 技术路线 / 实验结果 / 创新点 / 不足与展望中随机抽取一个高概率考点';
      return `${header}【任务】模拟一位严格的本科答辩评委，围绕上述材料出 1 道最可能被问到的问题，并给出答辩参考回答。\n出题方向：${focus}\n\n请严格按以下六段输出：\n【题型】判断属于哪类答辩问题（选题/方法/实验/创新/实现/展望/质疑）\n【评委提问】一个问题，具体、带追问压力，必须紧扣材料\n【参考回答】口语化，不超过 ${limit} 字，分 2-4 段，标注来源\n【追问预备】评委可能继续追问 2 个问题 → 各给一句答法\n【扣分点】这题最容易失分的地方 1-3 条\n【材料补强】若材料缺少支撑，指出需要补充的具体证据`;
    }
    case 'self_intro': {
      const targetWords = Math.round(minutes * 200);
      return `${header}【任务】为我撰写一段 ${minutes} 分钟毕业设计答辩开场自述稿（约 ${targetWords} 字，按 200 字/分钟口述）。\n要求依次覆盖：问候与选题 → 研究背景与要解决的问题 → 研究目标与技术路线 → 我完成的核心工作与创新点 → 实验或验证结果（引用材料数字） → 不足与展望 → 结束语。\n用第一人称"我"，口语化分自然段，可现场直接念；材料没有的内容用【需补充】占位，不要编造。\n末尾附【时间分配】各段建议用时（秒）。`;
    }
    case 'slide_script': {
      return `${header}【任务】按 PPT 页码顺序，为每一页生成答辩口播讲稿。\n每页按如下格式：\n### 【第 N 页】<页面主题>\n- 讲稿：<60-150 字口语化讲述，说明这页要传达什么，含来源标注>\n- 过渡：一句话衔接下一页\n- 可能被问：1 个评委可能针对本页提的问题\n若材料非 PPT，则按章节/段落顺序给出分段讲稿。不要编造页面中不存在的图表或数据。`;
    }
    case 'risk_review': {
      return `${header}【任务】站在答辩评委视角，对这份毕设材料做"压力测试"。\n输出 6 条高频质疑或薄弱点，每条包含：\n1. 【质疑问题】具体且尖锐\n2. 【风险等级】高 / 中 / 低\n3. 【应答策略】3-5 句口语化回应（承认边界 + 现有依据 + 改进方案）\n4. 【材料补强】答辩前建议补齐的图表、实验或文献\n最后给【答辩前 3 项最高优先级待办】。`;
    }
    case 'summary': {
      return `${header}【任务】对上传的答辩材料做结构化提炼，输出：\n【一句话概括】\n【研究背景与问题】\n【研究目标】\n【方法与技术路线】\n【我的核心工作与创新点】\n【关键结果/数据】\n【局限与后续工作】\n【材料完整性检查】指出缺失或自相矛盾之处\n所有结论必须能在摘录中找到依据，缺失处写【材料未提及】。`;
    }
    case 'qa':
    default: {
      return `${header}【评委提问】${question || '请概括这份毕设的核心创新点.'}\n\n【任务】以答辩现场口吻给出口语化参考回答，不超过 ${limit} 字（约 ${Math.round(limit / 350 * 60)} 秒到 2 分钟），分 2-4 个自然段，标注材料来源。\n末尾补【追问预备】1-2 个评委可能继续追问的问题及一句话答法。若问题超出材料范围，先说明材料未覆盖，再给通用思路并标【需补充】。`;
    }
  }
}

module.exports = { DEFAULT_SYSTEM_PROMPT, MODE_META, buildUserPrompt };
