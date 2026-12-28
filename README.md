# Noetix-Orin（Qianshuo·Wang）· 毕设答辩助手

> 基于大模型的毕业设计答辩辅助系统 · Thesis Defense Assistant

上传毕业设计答辩所需的 **PPT / PDF / Word** 材料，由 OpenAI 兼容大模型基于材料内容流式生成答辩稿、模拟评委追问与参考回答，并标注引用的文件与页码。

**详细配置教程见：[docs/CONFIGURATION.md](docs/CONFIGURATION.md)**（含各服务商 API 地址、模型 ID、API Key 获取、本地 Ollama 部署与常见报错排查）。

本项目基于 [bitshowmaker-rgb/InterviewPracticeDesktop](https://github.com/bitshowmaker-rgb/InterviewPracticeDesktop) 的架构与答题模板思路改造：保留「OpenAI 兼容 Chat Completions + SSE 流式输出 + 可配置模型与系统提示词 + 口语化答题规范 + 本地密钥保存」的设计，把「扬声器回路录音 + Whisper 转写」替换成「答辩文档上传 + 页/节级文本解析 + 片段检索」，场景从求职面试切换为本科毕业设计答辩。

---

## 核心功能

| 模块 | 说明 |
|---|---|
| 多格式材料解析 | `.pptx` 按幻灯片与演讲备注抽取；`.docx` 按段落抽取；`.pdf` 按页抽取；另支持 `.txt` / `.md`。解析结果可在线预览 |
| 页码级片段检索 | 文档切片 + 中文 2-gram / 英文词元混合打分，把与问题最相关的片段注入提示词，回答附来源文件与页码 |
| 六种答辩模式 | 模拟评委、自由提问、答辩自述稿（3/5/10 分钟）、PPT 逐页讲稿、质疑与薄弱点压力测试、材料结构化摘要 |
| 流式作答 | SSE 转发 `delta.content`，边生成边显示，可随时停止；沿用参考项目 90 秒超时与长度保护 |
| 模型与提示词配置 | 支持 DeepSeek / OpenAI / 通义千问 / 智谱 GLM / 本地 Ollama 及任意 OpenAI 兼容服务；可自定义主模型、识图/备用模型、系统提示词（最长 8000 字），支持 `response_format` 与 `max_completion_tokens` 开关、连接测试 |
| 演示模式 | 未配置 API Key 时自动使用本地模板生成结构化内容，方便答辩演练与功能演示（界面明确标注「非真实大模型」） |
| 演练辅助 | 答辩计时器、高频评委问题快捷入口、历史记录本地保存与 Markdown 导出 |

---

## 快速开始

环境要求：Node.js ≥ 18（已在 Node 22 验证）。

```bash
npm install
npm start
```

浏览器打开 <http://localhost:3000>。

首次打开默认为**演示模式**，可直接上传 `samples/` 中的三份示例材料（PPTX / DOCX / PDF）体验完整流程。配置真实模型：

1. 点击右上角「模型设置」→ 选择服务商预设（或填写自定义 API 地址与模型 ID）
2. 填写 API Key，关闭「演示模式」
3. 点「测试连接」确认，再点「保存设置」

常用 API 地址：

| 服务商 | API 地址 | 示例模型 |
|---|---|---|
| DeepSeek | `https://api.deepseek.com/v1` | `deepseek-chat` |
| OpenAI | `https://api.openai.com/v1` | `gpt-4o-mini` |
| 通义千问 | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `qwen-plus` |
| 智谱 GLM | `https://open.bigmodel.cn/api/paas/v4` | `glm-4-flash` |
| 本地 Ollama | `http://localhost:11434/v1` | `qwen2.5:7b` |

> 提示：若服务商不支持 `response_format`，请关闭「JSON 输出模式」；若模型要求新参数名，请勾选「使用 max_completion_tokens」。

---

## 目录结构

```
ThesisDefenseAssistant/
├─ server.js                     # Express 服务与 SSE /api/chat 接口
├─ lib/
│  ├─ parsers.js                 # PPTX / DOCX / PDF / TXT / MD 解析与切片
│  ├─ retrieval.js               # 片段相关度检索与上下文预算控制
│  ├─ prompts.js                 # 内置答辩教练系统提示词与 6 种任务提示词
│  ├─ llm.js                     # OpenAI 兼容 SSE 客户端 + 演示模式生成器
│  └─ store.js                   # 设置、文档与历史记录的本地 JSON 持久化
├─ public/                       # 零构建前端（index.html / styles.css / app.js）
├─ docs/CONFIGURATION.md         # 详细配置指南（服务商、密钥、Ollama、排错）
├─ samples/                      # 可直接上传测试的 PPTX / DOCX / PDF 示例材料
├─ scripts/                      # 示例材料生成脚本
├─ tests/smoke-test.js           # 全链路冒烟测试
└─ data/                         # 运行时自动生成（已 gitignore，含 API Key）
```

## 运行测试

```bash
npm test
```

测试使用独立临时数据目录，自动完成示例文件上传解析、6 种答辩模式 SSE 流、历史导出与删除的端到端校验。

## 隐私与限制

- 上传文件、解析文本、API Key 与演练记录仅保存在本机 `data/` 目录，`.gitignore` 已排除该目录，不会随代码提交。
- 只有在关闭演示模式发起问答时，与问题相关的材料摘录才会发送到你自己填写的模型服务。
- 旧版二进制 `.doc` / `.ppt` 请先另存为 `.docx` / `.pptx`；扫描版图片 PDF 需先做 OCR，否则无法提取文字。
- 系统提示词继承参考项目的答题规范：第一人称「我」、数字优先、不虚构经历/数据、引用标注来源；实际答辩前仍建议人工核对所有关键结论。

## License

MIT
