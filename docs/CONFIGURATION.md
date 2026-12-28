# Noetix-Orin（Qianshuo·Wang）配置指南

本指南说明如何把系统从「演示模式」切换为真实大模型驱动，以及如何按自己的场景调整模型、提示词和参数。

---

## 1. 启动与首次访问

```bash
# 1) 安装依赖（仅首次）
npm install

# 2) 启动服务（默认监听 3000 端口）
npm start
```

打开浏览器访问 <http://localhost:3000>。

- 首次启动默认开启**演示模式**：无需 API Key，系统会基于解析出的文档内容用本地模板生成结构化回答，便于先熟悉界面和流程。
- 界面顶部状态标签会显示当前是「演示模式 · 待配置模型」还是「大模型就绪 · <模型 ID>」。
- 可先上传 `samples/` 中自带的 3 份示例材料（PPTX / DOCX / PDF）测试解析效果。

---

## 2. 接入真实大模型（推荐）

点击右上角 **「模型设置」**，按下面步骤填写：

### 2.1 选择服务商预设

设置面板顶部提供一键预设，点击后会自动填入「API 地址」和「主模型 ID」：

| 预设 | API 地址 | 默认模型 ID | 密钥获取地址 |
|---|---|---|---|
| DeepSeek（推荐，性价比高） | `https://api.deepseek.com/v1` | `deepseek-chat` | <https://platform.deepseek.com/api_keys> |
| OpenAI | `https://api.openai.com/v1` | `gpt-4o-mini` | <https://platform.openai.com/api-keys> |
| 通义千问 | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `qwen-plus` | <https://dashscope.console.aliyun.com/apiKey> |
| 智谱 GLM | `https://open.bigmodel.cn/api/paas/v4` | `glm-4-flash` | <https://open.bigmodel.cn/usercenter/apikeys> |
| 本地 Ollama | `http://localhost:11434/v1` | `qwen2.5:7b` | 无需密钥（填 `ollama` 占位） |

> 任意兼容 OpenAI `/chat/completions` 接口的服务都可以填：在「API 地址」填服务根地址（如 `https://api.example.com/v1`）或完整 `/chat/completions` 地址，系统会自动拼接。

### 2.2 填写 API Key

- 填入服务商控制台创建的 API Key（`sk-...`）。
- Key 只保存在本机 `data/settings.json`，**不会上传到 GitHub**（`.gitignore` 已排除 `data/`）。
- 可以点「显示 / 隐藏」切换明文查看；已保存后再次打开输入框会显示掩码，留空即表示不修改。
- **填入 API Key 后系统会自动关闭「演示模式」**（也可手动切换）。

### 2.3 测试并保存

1. 点 **「测试连接」**：系统用一句极短提示词请求主模型，返回结果会显示在下方（成功 / 失败与具体原因）。
2. 显示「连接成功」后点 **「保存设置」**。
3. 回到主界面选择答辩模式，点击「开始生成」即可看到流式回答。

---

## 3. 本地离线模型（Ollama，无需付费 API）

适合不想申请云端密钥、或需要完全离线的答辩演练：

```bash
# 1) 安装 Ollama：https://ollama.com/download
# 2) 拉取中文能力较强的模型（任选其一）
ollama pull qwen2.5:7b
# 或
ollama pull deepseek-r1:7b

# 3) 启动 Ollama 服务（安装后通常已自动运行）
ollama serve
```

在「模型设置」中选择「本地 Ollama」预设：
- API 地址：`http://localhost:11434/v1`
- 主模型 ID：与 `ollama pull` 的名称一致，如 `qwen2.5:7b`
- API Key：填 `ollama`（本地服务不校验密钥，但不能留空）
- 关闭「演示模式」→ 点「测试连接」→「保存设置」

> 本地 7B 模型在 CPU 上速度较慢，建议适当调低「最大输出 tokens」（如 1200），并勾选「使用 max_completion_tokens」视模型兼容性而定。

---

## 4. 高级参数说明

| 参数 | 作用 | 建议 |
|---|---|---|
| **主模型 ID** | 负责答辩问答、自述稿、逐页讲稿等文本任务的模型 | 写作类用 `deepseek-chat` / `qwen-plus`；逻辑推理强可用 `deepseek-reasoner` |
| **识图 / 备用模型 ID** | 预留给多模态图表识别扩展（当前文本链路不使用） | 如 `qwen-vl-max`、`gpt-4o`，可留空 |
| **Temperature** | 输出随机性，0 最稳定、1.5 最发散 | 答辩稿建议 `0.4 ~ 0.7` |
| **最大输出 tokens** | 单次回答长度上限 | 默认 1600；10 分钟自述稿可调到 3000 |
| **口语化回答字数上限** | 注入提示词的口述长度约束 | 默认 700 字（约 2 分钟），可在模拟评委 / 自由提问中生效 |
| **JSON 输出模式** | 开启后请求带 `response_format: {"type":"json_object"}` | 仅当服务商支持时开启；报错 `response_format` 时请关闭 |
| **使用 max_completion_tokens** | 新参数名，替代 `max_tokens` | 使用 o1 / GPT-5 等新模型时勾选 |
| **Custom System Prompt** | 完全替换内置「毕设答辩教练」提示词，最长 8000 字 | 留空即用内置模板；点「恢复默认提示词」可还原 |

### 内置答题规范（留空提示词时生效）

1. 只依据上传材料作答，不编造数据、结论与文献，缺失处标 `【需补充：...】`
2. 中文口语化，短句分自然段，不用「赋能 / 闭环 / 抓手」等空话
3. 第一人称「我」作主语，拆清个人与团队贡献
4. 数字优先，引用材料中可验证的样本量、准确率、耗时等
5. 引用依据标注 `（来源：文件名 · 页码/节）`
6. 默认不超过 700 字，按约 200 字/分钟换算自述稿时长

---

## 5. 上传材料与格式要求

| 格式 | 解析方式 | 说明 |
|---|---|---|
| `.pptx` | 按幻灯片页抽取文本与演讲备注 | 保留页码，支持逐页讲稿 |
| `.docx` | 按段落抽取正文 | 每 25 段为一节 |
| `.pdf` | 按页抽取文本 | **扫描版图片 PDF 需先做 OCR**，否则无法提取文字 |
| `.txt` / `.md` | 按行分段 | 适合放论文摘要或开题报告纯文本 |
| `.doc` / `.ppt` | 不支持 | 请在 Office / WPS 中「另存为」`.docx` / `.pptx` |

- 单文件上限 **40 MB**，单次最多 10 个文件。
- 上传后可在左侧点击「查看解析」核对提取结果；若解析为空，先检查是否为扫描件或纯图片。
- 左侧勾选框控制哪些材料参与检索，可只选当前要演练的几份文件。

---

## 6. 数据与安全

- 所有上传文件、解析文本、API Key、演练记录均保存在本机 `data/` 目录：
  - `data/uploads/`：原始上传文件
  - `data/parsed/`：解析后的页/节与切片
  - `data/settings.json`：模型配置与 API Key
  - `data/history.json`：演练历史
- `data/` 已被 `.gitignore` 排除；分享代码仓库或打包给他人时不会携带这些文件。
- 只有**关闭演示模式并发起问答**时，与当前问题相关的材料摘录才会被发送到你配置的模型服务；未使用的文件不会离开本机。
- 如需更换数据目录，可设置环境变量 `DEFENSE_DATA_DIR`（例如 `DEFENSE_DATA_DIR=D:/defense-data npm start`）。

---

## 7. 常见问题排查

| 现象 | 原因与处理 |
|---|---|
| `请先填写 API Key，或开启「演示模式」` | 设置里没有 Key 且关闭了演示模式；填入 Key 或重新勾选演示模式 |
| `模型服务返回 401 / 403` | API Key 无效、过期或余额不足；到服务商控制台核对 |
| `模型服务返回 404` | API 地址或模型 ID 写错；对照第 2.1 节预设检查（注意是否多写 `/v1`） |
| `HTTP 400: response_format` | 服务商不支持 JSON 模式；取消勾选「JSON 输出模式」 |
| `回答生成超时（90 秒）` | 网络慢或本地模型算力不足；降低「最大输出 tokens」，或换更快的模型 |
| `未从 PDF 中提取到文本` | 扫描版图片 PDF；先用 OCR 工具转成可复制文本再上传 |
| `检测到旧版二进制 Office 格式` | `.doc` / `.ppt` 需另存为 `.docx` / `.pptx` |
| 上传中文文件名乱码 | 已做兼容处理；若仍乱码，请重命名后再上传 |
| 端口 3000 被占用 | 启动前设置 `PORT=3001 npm start`（Windows PowerShell：`$env:PORT=3001; npm start`） |

---

## 8. 验证安装是否完整

```bash
npm test
```

该命令会在临时目录自动完成：示例 PPTX / DOCX / PDF 上传解析 → 6 种答辩模式 SSE 流式输出 → 历史记录与 Markdown 导出 → 删除校验。全部 `[PASS]` 即表示核心链路正常。
