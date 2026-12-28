# Noetix-Orin（Qianshuo·Wang）· 毕设答辩助手

> 扬声器回路录音 + 本地 Whisper 转写 + 用户 API 流式作答 · 照着念就能答

本项目基于 [bitshowmaker-rgb/InterviewPracticeDesktop](https://github.com/bitshowmaker-rgb/InterviewPracticeDesktop) 改造，完整保留「**WASAPI 扬声器回路录音 + 本地 Whisper 离线中文转写 + OpenAI 兼容大模型 SSE 流式回答**」核心链路，并把场景从求职面试切换为**本科毕业设计答辩**：

1. **听老师问**：Windows 本地代理采集默认扬声器播放的声音（线上答辩中老师说话，不采集麦克风），沿用参考项目的 16 kHz / 20 ms 端点检测与断句逻辑，由本地 Whisper 离线转写，**音频始终不出本机**。
2. **给模型背景**：你提前上传的 **PPT / PDF / Word** 答辩材料，相当于参考项目中的「简历 + JD」，经页/节级解析与片段检索后注入提示词，让模型清楚你的毕设做了什么、结论依据在哪一页。
3. **照着念**：转写的问题触发**用户配置的大模型 API**，流式生成第一人称口语化回答并标注来源（实时听辨场景限定约 350 字，约 2 秒出完整回答）；答辩时只需照着屏幕念即可。界面只保留「实时听辨 + 上传材料 + 回答区」，无多余演练功能。

**详细配置教程见：[docs/CONFIGURATION.md](docs/CONFIGURATION.md)**（含回环代理、服务商 API 地址、模型 ID、API Key 获取、本地 Ollama 部署与排错）。

---

## 核心功能

| 模块 | 说明 |
|---|---|
| 实时听辨：扬声器回路 + 本地 Whisper | 复刻参考项目：WASAPI 回路采集默认扬声器声音（不收麦克风）→ 20 ms 帧 RMS 端点检测 / 500 ms 静音断句 → 本地 Whisper 离线中文转写 → 自动调用你的模型 API 生成口述回答；默认 `base` 模型 + 贪婪解码，3 秒语音转写约 0.7 秒，另备麦克风（线下） |
| 多格式材料解析 | `.pptx` 按幻灯片与演讲备注抽取；`.docx` 按段落抽取；`.pdf` 按页抽取；另支持 `.txt` / `.md`。解析结果可在线预览 |
| 页码级片段检索 | 文档切片 + 中文 2-gram / 英文词元混合打分，把与问题最相关的片段注入提示词，回答附来源文件与页码 |
| 真实 API 流式作答 | SSE 转发 `delta.content`，边生成边显示，可随时停止；填入 API Key 后强制走真实大模型（不会被演示模式开关拦住）。**用你填的模型，不换模型、不精简提示词与材料**；遇到推理型模型自动关闭思考链提速，实测 `deepseek-v4-pro` 首字约 0.7 秒 |
| 模型与提示词配置 | 支持 DeepSeek / OpenAI / 通义千问 / 智谱 GLM / 本地 Ollama 及任意 OpenAI 兼容服务；可自定义主模型、识图/备用模型、系统提示词（最长 8000 字），支持 `response_format` 与 `max_completion_tokens` 开关、连接测试 |
| 内置「资深计算机科学与技术专业老师」提示词 | 既依据上传材料（标注来源页码），又运用老师自身的专业判断讲透原理、选型、指标与边界，并预判评委追问；材料没覆盖的问题照常作答、不拒答，但不虚构材料里的实验数据。可在设置里「查看 / 载入内置提示词」后自行改写 |
| 大字号回答区 + 专注模式 | 主回答区 20px 大字号；点「专注模式」整屏只留回答区（25px），按 Esc 退出，适合答辩现场照念 |
| 演示模式 | 仅当未配置 API Key 时生效，使用本地模板生成内容并明确标注「未调用 API」 |

---

## 快速开始

环境要求：Node.js ≥ 18（已在 Node 22 验证）。

```bash
npm install
npm start
```

浏览器打开 <http://localhost:3000>。

未配置 API Key 时自动进入**演示模式**；填入 Key 后系统**强制切换为真实大模型**（右上角显示「真实 API · 模型名」）。配置方法：

1. 点击右上角「模型设置」→ 选择服务商预设（或填写自定义 API 地址与模型 ID）
2. 填写 API Key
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

**答辩现场流程（扬声器回路 + 本地 Whisper，推荐）**：

```bash
# 仅首次：安装本地回路采集与 Whisper 依赖（注意 soundcard 需 0.4.6+ 以兼容 numpy 2.x）
pip install "soundcard>=0.4.6" faster-whisper

# 启动本地回环代理（自动加载本地 models/faster-whisper-base 离线模型，速度优先）
python tools/loopback_whisper.py
```

然后：左侧上传答辩材料 → 界面显示「本地 Whisper 代理：已连接」→ 点「开始听辨」→ 播放老师提问 → 话音停顿后转写并自动调用你配置的大模型 API 流式生成回答 → **照着念即可**。开始监听后会出现「暂停听辨」按钮：暂停期间不接收提问、不生成回答，点「继续听辨」立即恢复。可按需勾选「朗读参考回答」；识别有误差时直接改转写框后点「用这段文字生成回答」。

> **速度档位**：默认 `base`（3 秒音频约 0.67 秒）；追求更快用 `--model tiny`（约 0.35 秒），追求中文准确率用 `--model small`（约 2 秒）或 `--beam-size 5`。其余模型国内下载慢可设 `HF_ENDPOINT=https://hf-mirror.com`；GPU 机器可加 `--device cuda`。线下答辩无系统播放声音时，可切到「麦克风（线下备用）」。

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
├─ public/                       # 零构建前端（实时听辨工作台 index.html / styles.css / app.js / listening.js）
├─ tools/loopback_whisper.py     # Windows WASAPI 扬声器回路采集 + 本地 Whisper 转写代理
├─ docs/CONFIGURATION.md         # 详细配置指南（回环代理、服务商、密钥、Ollama、排错）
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

## 速度与常见问题

- **响应速度**：模型侧不做任何降级。对 `deepseek-v4-pro` / `deepseek-reasoner` 等推理型模型，系统自动附带 `thinking: {type: 'disabled'}` 关掉思考链（模型 ID 与提示词完全不变），实测从「10.7 秒且只返回思考过程」降到「首字约 0.7 秒、正文正常输出」；若服务商不认该参数，会自动去掉参数重试。网络抖动导致的 `fetch failed` 在未吐出任何字时自动重试 2 次，并把底层错误码翻译成中文提示。
- **生成失败：fetch failed / 连接模型服务失败**：多为网络或本机代理抖动，一般自动重试即可恢复；持续出现时检查「模型设置」里的 API 地址、系统代理与「测试连接」结果。
- **模型只返回思考过程、没有正文**：系统已自动以低延迟模式重试；若仍失败，说明该服务端不支持关闭思考链，可换用同一服务商的非推理模型或联系服务商。
- **浏览器语音识别出错：network**：浏览器在线语音识别依赖外部服务，国内网络常不可用。主用方案是「扬声器回路 + 本地 Whisper」，麦克风只是线下备用。

## 隐私与限制

- 上传文件、解析文本、API Key 与演练记录仅保存在本机 `data/` 目录，`.gitignore` 已排除该目录，不会随代码提交。
- 只有在关闭演示模式发起问答时，与问题相关的材料摘录才会发送到你自己填写的模型服务。
- 扬声器回路采集与 Whisper 转写全部在**本机完成**，音频不会离开本机，也不写入磁盘；只有转写后的文字与相关材料摘录会在你关闭演示模式发起回答时发送到你配置的模型 API。
- 若切到麦克风 / 标签页音频的「API 转写」模式，音频片段会发送到你配置的 OpenAI 兼容转写接口；浏览器实时识别则使用 Chrome / Edge 内置识别。
- 旧版二进制 `.doc` / `.ppt` 请先另存为 `.docx` / `.pptx`；扫描版图片 PDF 需先做 OCR，否则无法提取文字。
- 系统提示词继承参考项目的答题规范：第一人称「我」、数字优先、不虚构经历/数据、引用标注来源；实际答辩前仍建议人工核对所有关键结论。

## License

MIT
