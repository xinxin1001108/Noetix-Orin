'use strict';

const { getSettings, getEffectiveSystemPrompt, isDemoMode } = require('./store');
const { buildUserPrompt, MODE_META } = require('./prompts');

function resolveEndpoint(baseUrl) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) throw new Error('请先在「模型设置」中填写 API 地址。');
  if (base.endsWith('/chat/completions')) return base;
  return `${base}/chat/completions`;
}

// 已知会先输出「思考过程」的推理型模型：实时听辨不能等它想完再出正文。
const THINKING_MODEL_RE = /reasoner|v4-pro|thinking|qwq|deepseek-r1|glm-z1|hunyuan-t1|(^|[-_/])o[134]([-_-]|$)/i;

function buildRequestBody(settings, messages, options = {}) {
  const body = {
    model: settings.model || 'deepseek-chat',
    messages,
    stream: true,
    temperature: Number(settings.temperature ?? 0.6),
  };
  if (settings.useMaxCompletionTokens) {
    body.max_completion_tokens = Number(settings.maxTokens) || 1600;
  } else {
    body.max_tokens = Number(settings.maxTokens) || 1600;
  }
  if (settings.jsonMode) {
    body.response_format = { type: 'json_object' };
  }
  // 推理模型关闭思考链：模型 ID 不变、提示词不精简，只是不再等它先写长篇推理。
  // DeepSeek v4-pro / R1 系与多数国产 OpenAI 兼容端点接受 thinking:{type:'disabled'}。
  if (options.disableThinking || settings.disableThinking === true) {
    body.thinking = { type: 'disabled' };
  }
  return body;
}

/** 把 undici 的 "fetch failed" 翻译成可排查的中文提示。 */
function describeNetworkError(err) {
  const cause = err?.cause;
  const code = cause?.code || cause?.errors?.[0]?.code || '';
  const detail = String(cause?.message || err?.message || '');
  const all = `${code} ${detail}`;
  const hints = [
    [/ECONNRESET|UND_ERR_SOCKET|socket hang up/i, '连接被中途重置，多为网络抖动或代理不稳定'],
    [/ENOTFOUND|EAI_AGAIN/i, 'DNS 解析失败，请检查网络或代理设置'],
    [/ECONNREFUSED|UND_ERR_CONNECT_TIMEOUT|ETIMEDOUT/i, '连不上模型地址，请检查 API 地址与本机代理'],
    [/CERT|SSL|TLS/i, '证书校验失败，请检查系统时间或代理证书'],
  ];
  const matched = hints.find(([re]) => re.test(all));
  return `连接模型服务失败（${code || 'fetch failed'}）：${matched ? matched[1] : (detail.slice(0, 160) || '请检查网络、API 地址与代理设置')}`;
}

function isNetworkError(err) {
  if (!err) return false;
  if (err.name === 'AbortError' || err.message === 'cancelled' || err.message === 'timeout') return false;
  return err.message === 'fetch failed' || Boolean(err.cause?.code);
}

// 只返回思考过程、没有正文；用于触发「关闭思考链」重试（对用户透明，不换模型）。
class ThinkingOnlyError extends Error {}
// 服务端不认识 thinking 参数；用于触发「去掉该参数」重试。
class UnsupportedThinkingError extends Error {}

/**
 * 调用 OpenAI 兼容 Chat Completions (SSE)，逐块回调 delta.content。
 * 设计沿用 InterviewPracticeDesktop 的 AnswerStreaming：仅解析 delta.content，
 * 以 [DONE] 结束，带超时与本机取消能力。
 * 额外：网络抖动自动重试（仅在尚未吐出任何字时）；兼容推理模型的 reasoning_content。
 */
async function streamChat({ messages, settings, signal, onDelta, retries = 2 }) {
  const endpoint = resolveEndpoint(settings.apiBaseUrl);
  const apiKey = String(settings.apiKey || '').trim();
  if (!apiKey) throw new Error('请先填写 API Key，或开启「演示模式」体验完整流程。');

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('timeout')), 90000);
  const abortFromClient = () => controller.abort(new Error('cancelled'));
  if (signal) {
    if (signal.aborted) abortFromClient();
    else signal.addEventListener('abort', abortFromClient, { once: true });
  }

  let emitted = false;
  const emit = (delta) => { emitted = true; if (onDelta) onDelta(delta); };

  const once = async (disableThinking = false) => {
    let response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(buildRequestBody(settings, messages, { disableThinking })),
        signal: controller.signal,
      });
    } catch (err) {
      if (err?.name === 'AbortError' || err?.message === 'cancelled') {
        throw new Error('已取消生成，或请求超时（90 秒）。');
      }
      if (err?.message === 'timeout') throw new Error('回答生成超时（90 秒），请稍后重试。');
      if (isNetworkError(err)) throw new Error(describeNetworkError(err));
      throw err;
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      let detail = errText.slice(0, 400);
      try {
        const parsed = JSON.parse(errText);
        detail = parsed.error?.message || parsed.message || detail;
      } catch (_) { /* keep raw */ }
      if (disableThinking && response.status === 400 && /thinking|unknown|unexpected|extra|not allowed|unsupported/i.test(errText)) {
        throw new UnsupportedThinkingError(detail);
      }
      throw new Error(`模型服务返回 ${response.status}：${detail || '请求被拒绝，请检查 API 地址、模型 ID 与密钥'}`);
    }
    if (!response.body) throw new Error('模型服务未返回流式响应。');

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf8');
    let buffer = '';
    let full = '';
    let reasoning = '';
    let done = false;

    try {
      while (!done) {
        const { value, done: streamDone } = await reader.read();
        if (streamDone) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') { done = true; break; }
          if (!data) continue;
          let json;
          try { json = JSON.parse(data); } catch (_) { continue; }
          if (json.error) throw new Error(json.error.message || '模型流式返回错误');
          const delta = json.choices?.[0]?.delta;
          // 推理型模型（deepseek-reasoner / v4-pro 等）只吐 reasoning_content，
          // 思考过程不能给答辩现场照念，单独收集用于给出明确诊断。
          const think = typeof delta?.reasoning_content === 'string' ? delta.reasoning_content : '';
          if (think) reasoning += think;
          const content = delta?.content;
          if (typeof content === 'string' && content.length) {
            full += content;
            if (full.length > 2 * 1024 * 1024) throw new Error('流式回答内容异常，已中止。');
            emit(content);
          }
        }
      }
    } catch (err) {
      if (err?.name === 'AbortError' || err?.message === 'cancelled') {
        throw new Error('已取消生成，或请求超时（90 秒）。');
      }
      if (err?.message === 'timeout') throw new Error('回答生成超时（90 秒），请稍后重试。');
      if (isNetworkError(err)) throw new Error(describeNetworkError(err));
      throw err;
    }

    if (!full) {
      if (reasoning) {
        throw new ThinkingOnlyError(
          disableThinking
            ? `模型「${settings.model}」只返回思考过程、没有可照念的正文；已尝试关闭思考链但服务端未生效，请检查该模型是否支持低延迟模式。`
            : '模型只返回思考过程，正在以低延迟模式重试…'
        );
      }
      throw new Error('模型未返回有效内容，请稍后重试。');
    }
    return full;
  };

  // 识别到推理模型 → 直接关闭思考链，模型 ID 与提示词完全不变。
  let disableThinking = settings.disableThinking === true || THINKING_MODEL_RE.test(String(settings.model || ''));
  let triedDisabled = disableThinking;

  try {
    let attempt = 0;
    while (true) {
      try {
        return await once(disableThinking);
      } catch (err) {
        if (!emitted && !controller.signal.aborted) {
          // 未知推理模型：发现只吐思考过程后，自动关思考再试一次
          if (err instanceof ThinkingOnlyError && !triedDisabled) {
            triedDisabled = true;
            disableThinking = true;
            continue;
          }
          // 中转服务不认 thinking 参数：去掉参数重试
          if (err instanceof UnsupportedThinkingError) {
            disableThinking = false;
            continue;
          }
          // 网络抖动：仅在尚未吐出任何字时重试，避免前端出现重复文本
          if (/^连接模型服务失败/.test(err.message) && attempt < retries) {
            attempt += 1;
            await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
            continue;
          }
        }
        throw err;
      }
    }
  } finally {
    clearTimeout(timeout);
    if (signal) signal.removeEventListener('abort', abortFromClient);
  }
}

async function testConnection() {
  const settings = getSettings();
  if (isDemoMode(settings)) {
    return { ok: true, model: '演示模式（本地模板）', message: '当前为演示模式，无需 API Key；填入真实密钥后可切换为大模型。' };
  }
  try {
    const reply = await streamChat({
      settings,
      messages: [{ role: 'user', content: '请只回复：连接成功' }],
    });
    return { ok: true, model: settings.model, message: reply.slice(0, 120) };
  } catch (err) {
    return { ok: false, model: settings.model, message: err.message };
  }
}

// ---------- 演示模式：基于已解析材料本地生成结构化内容（不调用真实大模型） ----------

function pickLines(excerpts, keywords, max = 4) {
  const lines = [];
  for (const ex of excerpts) {
    for (const line of ex.text.split('\n')) {
      const clean = line.trim().replace(/^[-*•\d.、\s]+/, '');
      if (clean.length < 8) continue;
      const hasKw = keywords.some((k) => clean.includes(k));
      const hasNum = /\d/.test(clean);
      if (hasKw || hasNum) lines.push({ text: clean.slice(0, 150), source: `${ex.docName} · ${ex.location}` });
    }
  }
  const seen = new Set();
  return lines.filter((l) => {
    if (seen.has(l.text)) return false;
    seen.add(l.text);
    return true;
  }).slice(0, max);
}

function firstExcerpt(excerpts) {
  return excerpts[0] || { text: '', docName: '未上传材料', location: '' };
}

function demoGenerate({ mode, context, question, minutes, answerWordLimit }) {
  const docs = context.documents;
  const ex = context.excerpts || [];
  const cite = (item) => `（来源：${item.source}）`;
  const docNames = docs.map((d) => d.name).join('、') || '尚未上传的答辩材料';
  const head = `【演示模式｜本地模板生成，未调用真实大模型】\n> 当前解析到 ${docs.length} 份材料：${docNames}；相关片段 ${ex.length} 个。配置 API Key 后即可切换为真实模型作答。\n\n`;
  const first = firstExcerpt(ex);
  const evidence = pickLines(ex, ['创新', '方法', '实现', '结果', '实验', '数据', '结论', '背景', '目标', '设计'], 4);
  const evidenceText = evidence.length
    ? evidence.map((e, i) => `${i + 1}. ${e.text}${cite(e)}`).join('\n')
    : `1. 材料摘录：${first.text.slice(0, 160) || '暂无文本'}${cite(first)}`;
  const limit = answerWordLimit || 700;
  const q = (question || '').trim() || '请介绍这份毕业设计的核心工作';

  if (mode === 'mock') {
    return `${head}【题型】研究方法与实验验证\n【评委提问】${docs.length ? `你在《${docs[0].name}》中采用的方法，相比现有方案具体解决了什么问题？请给出可验证的依据。` : '请说明你这份毕业设计的核心创新点，以及它是如何被验证的？'}\n\n【参考回答】\n我围绕"${q}"这个问题展开工作。根据材料，我的核心做法是：${first.text.slice(0, 140) || '【需补充：关键技术路线】'}${cite(first)}。\n\n支撑这一做法的依据主要有：\n${evidenceText}\n\n在答辩现场我会重点讲清"我本人负责了哪一部分、结果如何验证"，而不是只描述系统整体功能。以上回答控制在 ${limit} 字以内，可按 2 分钟口述。\n\n【追问预备】\n- 评委可能追：如果换一个数据集/场景，你的方法还成立吗？ → 一句答法：先说明当前验证边界，再给出迁移时需要调整的关键参数。\n- 评委可能追：这个结果与基线相比提升来自哪里？ → 一句答法：拆到具体模块说明贡献，并引用材料中的对比数字；材料未给出的部分标【需补充】。\n\n【扣分点】\n- 只讲功能不讲验证指标；\n- 把团队成果说成个人独立完成；\n- 引用了材料中不存在的数据。\n\n【材料补强】\n- 补充 1 张方法流程图与 1 组消融对比实验；\n- 为关键结论标注具体页码，便于现场翻页。`;
  }

  if (mode === 'self_intro') {
    const m = Number(minutes) || 5;
    const words = m * 200;
    return `${head}各位老师好，我是本次答辩的学生，我的毕业设计题目围绕"${docs[0]?.name.replace(/\.[^.]+$/, '') || '【请填写论文题目】'}"展开。接下来我用约 ${m} 分钟汇报，目标篇幅约 ${words} 字。\n\n第一，选题背景与要解决的问题。${first.text.slice(0, 150) || '【需补充：研究背景与痛点】'}${cite(first)}\n\n第二，研究目标与技术路线。我把它拆成"需求建模 → 方案设计 → 实现验证"三个环节，其中我个人主要承担了方案设计与核心模块实现。\n\n第三，核心工作与关键依据：\n${evidenceText}\n\n第四，结果与不足。材料中的结果如上；对于尚未覆盖的边界条件，我会在后续工作中补充更大规模的对比验证。\n\n以上是我的自述，请各位老师批评指正。\n\n【时间分配】问候与选题 ${Math.round(m * 60 * 0.1)} 秒｜背景与问题 ${Math.round(m * 60 * 0.2)} 秒｜方法与我做的工作 ${Math.round(m * 60 * 0.35)} 秒｜结果与不足 ${Math.round(m * 60 * 0.25)} 秒｜收尾 ${Math.round(m * 60 * 0.1)} 秒。`;
  }

  if (mode === 'slide_script') {
    const pages = docs.flatMap((d) => (context.pageTitlesByDoc?.[d.id] || []).slice(0, 10));
    const source = pages.length
      ? pages.map((p, i) => `### 【第 ${i + 1} 页】${p}\n- 讲稿：这一页我重点说明${p}，对应材料中的依据是${first.text.slice(0, 60) || '【需补充】'}${cite(first)}\n- 过渡：接下来看下一部分是如何落地验证的。\n- 可能被问：这一页的结论依据是什么？`).join('\n\n')
      : `### 【第 1 页】选题与背景\n- 讲稿：${first.text.slice(0, 120) || '【需补充：选题背景】'}${cite(first)}\n- 过渡：下面介绍我的研究目标与方法。\n- 可能被问：这个问题的实际价值在哪里？`;
    return `${head}${source}\n\n> 提示：接入真实大模型后，会按实际每页内容逐页生成讲稿、过渡语与评委追问。`;
  }

  if (mode === 'risk_review') {
    return `${head}基于当前材料（${ex.length} 个相关片段），以下是答辩评委最可能发起的 6 个压力点：\n\n1. 【质疑问题】你的方案相比基线方法的提升，是否来自数据划分或参数调优而非方法本身？\n   - 风险等级：高\n   - 应答策略：先承认需要控制变量，再说明我在实验中固定了哪些条件；材料未给出的消融结果标【需补充】。\n   - 材料补强：补一张消融实验表，列出各模块贡献。\n\n2. 【质疑问题】"${q}"这个问题的边界条件是什么，失效场景有哪些？\n   - 风险等级：高\n   - 应答策略：诚实说明当前适用范围，给出失败案例与改进方向，不硬拗。\n   - 材料补强：补充 1 个失败/边界样例分析。\n\n3. 【质疑问题】你的创新点到底"新"在哪里，与近两年相关工作的区别是什么？\n   - 风险等级：中\n   - 应答策略：用"前人做了 A，我针对 B 做了 C，验证结果是 D"四句话回答。\n   - 材料补强：补 2-3 篇近两年对比文献并标出差异。\n\n4. 【质疑问题】系统实现里你个人独立完成的部分占多少，如何证明？\n   - 风险等级：中\n   - 应答策略：用模块分工表和提交记录说明"我"的具体贡献。\n   - 材料补强：在开发说明中列出个人负责模块。\n\n5. 【质疑问题】实验样本量/评价指标是否足以支撑结论？\n   - 风险等级：中\n   - 应答策略：说明样本来源、指标选择理由与统计显著性（若有）。\n   - 材料补强：补样本分布与指标定义。\n\n6. 【质疑问题】如果继续做，下一步最优先解决什么？\n   - 风险等级：低\n   - 应答策略：给一个具体、可执行、和现有工作直接衔接的改进点。\n   - 材料补强：在结论章写清 2-3 条可量化后续目标。\n\n【答辩前 3 项最高优先级待办】\n1. 补齐关键实验对比与数字依据；\n2. 为每张核心图表准备一句话口播与来源页码；\n3. 针对第 1、2 条高风险问题各练一遍 2 分钟回答。`;
  }

  if (mode === 'summary') {
    return `${head}【一句话概括】${first.text.slice(0, 120) || '【材料未提及】'}${cite(first)}\n\n【研究背景与问题】\n${evidence[0]?.text || first.text.slice(0, 140) || '【材料未提及】'}${cite(evidence[0] || first)}\n\n【研究目标】\n【需从材料中提炼目标；当前自动提取到的相关表述】${evidence[1]?.text || '【材料未提及】'}\n\n【方法与技术路线】\n${evidence[2]?.text || '【材料未提及】'}\n\n【我的核心工作与创新点】\n${evidence[3]?.text || '【材料未提及】'}\n\n【关键结果/数据】\n${evidence.filter((e) => /\d/.test(e.text)).map((e) => `- ${e.text}${cite(e)}`).join('\n') || '【材料未提及可验证数字，建议补充】'}\n\n【局限与后续工作】\n【材料未提及】\n\n【材料完整性检查】\n- 已解析 ${docs.length} 份文件，共 ${context.totalChunks} 个文本片段；\n- 建议检查是否包含：研究背景、方法流程图、实验对比数据、参考文献、个人分工说明。`;
  }

  // 默认 qa
  return `${head}【针对提问】${q}\n\n【参考回答】\n结合我上传的材料，我从三个方面回答这个问题。\n\n第一，直接回应：${first.text.slice(0, 150) || '【需补充：与该问题直接相关的结论】'}${cite(first)}。\n\n第二，材料中的支撑依据：\n${evidenceText}\n\n第三，边界与补充：目前材料中对该问题的直接论述集中在以上片段；如果老师进一步追问具体实现细节或对比数据，我会结合对应页码补充说明，材料未覆盖的部分我不会编造，标注为【需补充】。\n\n【追问预备】\n- 评委可能追：这个结论在别的条件下还成立吗？ → 一句答法：先限定当前实验条件，再说明推广时需要验证的关键假设。\n- 评委可能追：有没有量化数据支撑？ → 一句答法：引用${evidence.find((e) => /\d/.test(e.text))?.source || '材料中的对比表'}中的具体数字；无数字则说明后续补测计划。`;
}

async function streamAnswer({ mode, context, question, minutes, settings, signal, onDelta, asr = null }) {
  if (isDemoMode(settings)) {
    const text = demoGenerate({ mode, context, question, minutes, answerWordLimit: settings.answerWordLimit });
    // 分块推送，模拟真实 SSE 流式体验
    const step = 12;
    for (let i = 0; i < text.length; i += step) {
      if (signal?.aborted) throw new Error('已取消生成。');
      const chunk = text.slice(i, i + step);
      if (onDelta) onDelta(chunk);
      await new Promise((resolve) => setTimeout(resolve, 8));
    }
    return text;
  }

  const systemPrompt = getEffectiveSystemPrompt();
  const userPrompt = buildUserPrompt(mode, context, { question, minutes, answerWordLimit: settings.answerWordLimit, asr });
  return streamChat({
    settings,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    signal,
    onDelta,
  });
}

module.exports = {
  resolveEndpoint,
  buildRequestBody,
  streamChat,
  streamAnswer,
  testConnection,
  MODE_META: require('./prompts').MODE_META,
};
