# Noetix-Orin（Qianshuo·Wang）配置指南

本指南说明如何配置为真实大模型驱动、如何启动扬声器回路 + 本地 Whisper 听辨老师提问，以及如何调整识别速度与提示词参数。界面只保留「实时听辨 + 上传材料 + 回答区」。

---

## 0. 答辩现场怎么用（扬声器回路 + 本地 Whisper → API → 照着念）

核心链路与参考项目 InterviewPracticeDesktop 一致，场景换成本科毕设答辩：

**默认扬声器回路录音（老师说话，不收麦克风） → 本地 Whisper 离线中文转写 → 结合你上传的答辩材料检索上下文 → 调用你配置的大模型 API → 流式生成口述回答 → 照着念。**

### 0.1 安装本地回环与 Whisper 依赖（仅首次）

需要 Windows 10/11 64 位、Python 3.9+，以及能正常播放声音的默认扬声器/耳机输出设备（不需要麦克风）：

```bash
pip install "soundcard>=0.4.6" faster-whisper
```

> 注意：`soundcard` 需 0.4.6 及以上版本，0.4.3 及更早版本与 numpy 2.x 不兼容（真实播放声音时会报 `numpy.fromstring` 移除错误）。国内 pip 下载慢可用镜像：`pip install -i https://mirrors.cloud.tencent.com/pypi/simple "soundcard>=0.4.6" faster-whisper`。
>
> 离线模型可预先下载到 `models/faster-whisper-small/` 等目录（该目录已 gitignore，不随仓库分发），启动时代理会自动检测并直接加载，无需联网。若换用其他模型且 HuggingFace 下载缓慢，可设置 `HF_ENDPOINT=https://hf-mirror.com` 加速；有 NVIDIA 显卡可加 `--device cuda` 启用 GPU 推理。
>
> **准确率 / 速度实测（10 句真实普通话答辩提问，CPU int8，简体先验 + 术语 hotwords）**：
>
> | 配置 | 平均耗时（5~6 秒音频） | 字错率 CER |
> |---|---|---|
> | `tiny` beam1（旧预览） | 0.34 s | 7.2% |
> | `base` beam1 + 长术语 `initial_prompt`（旧默认） | 0.55 s | 6.4% |
> | `base` beam5 + 简体先验 + `hotwords`（快速档） | 0.76 s | 3.4% |
> | **`small` beam1 + 简体先验 + `hotwords`（新默认）** | **1.79 s** | **0.6%** |
>
> 默认主识别选 `small`：普通话错字基本消失，且**不再二遍复核**，延迟稳定可预测；预览用独立 `base`（草稿 CER 4.2%，旧 `tiny` 为 7.2%），不与 final 抢模型。Silero VAD 让 5 秒纯静音从 2478 ms 降到约 200 ms 且不再吐重复字；循环幻觉音频因 `max_new_tokens=128` + `no_repeat_ngram_size=4` + 硬过滤被直接丢弃。

### 0.2 启动本地回环代理

先启动 Web 服务（`npm start`）。**Windows 推荐双击项目根目录的 `start-loopback.bat`**：它会自动跳过 Microsoft Store 的 `python` 别名、找到真正可用的 Python（含 WorkBuddy 内置 Python）、检查并自动安装 `soundcard` / `faster-whisper`、切到项目根目录，然后启动代理。保持黑窗口开着即可，出现 `[监听中]` 表示就绪。

想指定线上地址或房间码，可在项目根目录建 `proxy.conf`（不提交到仓库）：

```
url=https://thesis-defense-listen.app.workbuddy.host/?sharecode=5XDZZRLWKC
room=abc123
```

也可改用命名参数（CMD / PowerShell 都需 `.\` 前缀，PowerShell 不从当前目录加载命令）：`.\start-loopback.bat --url "https://.../?sharecode=..." --room abc123`，参数原样透传给 Python，`proxy.conf` 的值只作默认值。手动方式（非 Windows / 高级用户）需在**项目根目录**另开终端运行：

```bash
python -u tools/loopback_whisper.py
```

可选参数（bat 脚本的第 3 个及之后的参数会原样透传，例如 `--beam-size 5`）：

| 参数 | 默认值 | 说明 |
|---|---|---|
| `--model` | 自动：优先 `models/faster-whisper-small`（准确率优先），其次 base / tiny | 也可填 `tiny` / `base` / `small` / `medium` / `large-v3-turbo` 或本地模型目录 |
| `--preview-model` | 自动：本地 `models/faster-whisper-base` | 实时预览草稿用独立实例，比 `tiny` 准得多；填空字符串则复用主模型 |
| `--precise-model` | 空（关闭） | 主识别已是 `small`，默认不加载二次复核模型以免白等 2~6 秒；需要时填 `small` / `medium` 再打开 |
| `--confidence-threshold` | `-0.95` | 平均 `avg_logprob` 低于该值才判为模糊发音并触发复核；也可被 `no_speech_prob > 0.8`、重复乱码触发 |
| `--silence-ms` | `220` | 说够 1.6 秒后的快速断句静音毫秒数；短句用 380 ms 避免句中停顿被切碎。低配/慢节奏可填 `180`，说话停顿多可填 `350` |
| `--no-preview` | 关 | 关闭说话过程中的实时预览转写（开口 0.5 秒起、每约 0.65 秒一次，独立 `base` 实例），低配机器可省 CPU |
| `--min-preview-sec` | `0.5` | 开口多久后开始出草稿文字 |
| `--no-vad` | 关 | 关闭 Silero 静音过滤（**默认开启**，跳过静音帧、显著降低幻觉与耗时） |
| `--max-new-tokens` | `128` | 单段最多解码 token 数，给幻觉循环设耗时天花板；正常提问远用不到 |
| `--beam-size` | `1` | `small` 模型用 1 已足够；若切到 `--model base`，建议设 `5` 显著降低错字（0.76 秒） |
| `--cpu-threads` | `4` | CPU 推理线程数，实测 12 线程反而因争用变慢 |
| `--device` | `cpu` | `cpu` / `cuda`；参考项目使用 large-v3-turbo F16 + CUDA，本脚本默认 int8 CPU 即可运行 |
| `--compute-type` | `int8` | 量化精度，CPU 推荐 `int8`，GPU 可用 `float16` |
| `--vocabulary` | 空 | 额外自定义术语；会自动与服务端从材料抽取的词表合并（后者 60 秒自动刷新） |
| `--no-auto-answer` | 关 | 只推送转写文本，不自动触发回答 |
| `--url` | `http://127.0.0.1:3000` | Web 服务地址（可填线上 HTTPS 分享链接，含 `?sharecode=` 会自动附加到每个 API 请求）；也可用 `DEFENSE_SERVER_URL` 环境变量 |
| `--room` | 空 | 房间码，线上多人使用时只把转写推给同房间的浏览器；也可用 `DEFENSE_ROOM` |
| `--token` | 空 | 服务端设置 `DEFENSE_ACCESS_TOKEN` / `DEFENSE_LOOPBACK_TOKEN` 时填相同值 |

代理启动后，Web 界面状态会变为「本地 Whisper 代理：已连接 · faster-whisper-small (cpu)」。页面「本地 Whisper 代理」区域会按当前访问地址自动生成带 `--url` / `--room` / `--token` 的完整命令，直接点「复制启动命令」即可，含线上分享链接的 `sharecode` 凭据。

### 0.3 答辩时的完整操作

1. 左侧上传答辩 PPT / 论文 PDF / Word 文档（相当于给模型一份「我的毕设做了什么」的资料库），点「查看解析」确认文字提取正常。
2. 「模型设置」填好你自己的 API 地址、主模型 ID 与 API Key（见第 2 节），点「测试连接」并保存；**填入 Key 后系统强制走真实 API**，右上角显示「真实 API · 模型名」。
3. 「实时听辨」保持默认的「扬声器回路 + 本地 Whisper」，勾选「识别到问题后自动作答」，可按需勾选「朗读参考回答」。
4. 点「开始听辨」。之后会出现「暂停听辨」按钮：暂停期间不接收提问、也不生成回答，点「继续听辨」立即恢复；点「停止监听」则完全结束。
5. 答辩开始后，老师声音从扬声器播放，代理按 20 ms 帧 RMS 0.0035 检测端点：**短句 380 ms 静音**（不被句中停顿切碎），**说够 1.6 秒后 220 ms 停顿即收尾**，最长分段 12 秒；老师开口约 0.5 秒起，独立 `base` 实例每约 0.65 秒先推一次「正在听：…」草稿文字到监听面板与转写框（斜体显示、不触发作答），让你在说话过程中就能看到较准的识别结果。Silero VAD 跳过静音帧，重复幻觉 / 高 `no_speech_prob` 段落三层过滤后直接丢弃，不再触发作答或复核。断句后的 `small` 精准 final 文本覆盖草稿（实测 10 句普通话字错率 0.6%），并过滤「嗯 / 好的 / 谢谢」等口头语与 2 分钟内的重复句。
6. 问题文本连同最相关的材料片段发送给**你配置的模型**（不换模型、不精简提示词与材料），内置「资深计算机科学与技术专业老师」提示词会让模型既依据材料、又用自己的专业判断回答并化解追问；回答以大字号**平稳流式**显示在主区域——吐字按帧合批追加、不重排整页，手动上翻时不会抢滚动位置，**照着屏幕念即可**。推理型模型会自动关闭思考链提速，`deepseek-v4-pro` 实测首字约 0.6 秒。回答不对路或太啰嗦时点「**停止生成 · Esc**」或直接按 `Esc` 中断，服务端会同步中止模型 API 请求，已输出内容保留在页面上。识别有误差时直接改转写框后点「用这段文字生成回答」，或点「AI 校正转写」让模型结合术语表先还原老师真正的问题再自动重答。
7. 觉得字还不够大，点回答区右上角「专注模式」：隐藏资料库与监听面板、整屏只留回答区且字号升到 25px，再点「退出专注」恢复；`Esc` 在**没有生成任务时**才用于退出专注模式（生成中优先用于中断输出）。

### 0.4 模糊发音、口音与专业术语识别不准怎么办

系统默认开启三层纠错，**正常清晰发音不增加任何延迟**（主识别 `small` 单次推理，默认不预载复核模型）：

1. **简体先验 + 术语 hotwords**：固定「以下是简体中文普通话毕设答辩提问。」作为 `initial_prompt` 保证简体字形；启动代理时自动调用 `/api/listening/vocabulary`，从你上传的 PPT/PDF/Word 全文里抽取专有名词（如 SSM、Spring、MySQL、ArkTS、RAG、实验记录管理），压成轻量 `hotwords` 偏置专有词。不再把整份术语表塞进强约束的 `initial_prompt`（那样会把普通词带偏），材料更新后 60 秒内自动刷新。
2. **置信度复核（默认关闭二次加载）**：每段转写都会计算 `avg_logprob`、`no_speech_prob`、`compression_ratio`；只有明显低于阈值（默认 -0.95 / `no_speech_prob > 0.8` / 重复乱码）时才追加一次复核。主识别已是 `small`，常规发音不会再花 2~6 秒白复核；复核后仍高度疑似环境噪声（`no_speech_prob > 0.8`）的段会直接丢弃。
3. **大模型语义消歧**：每条回环转写都会把术语表（及复核候选）放进**同一次**答题请求，要求模型按专业常识纠正「数据极/数据集」这类同音错字后再作答（提示词中的【语音转写纠错提示】段），不额外增加一次模型调用。低置信度时转写区会显示「识别不确定 · 已高精度复核」。

手动兜底：点「**AI 校正转写**」调用 `/api/listening/correct`，让模型结合术语表只输出纠正后的问题文本，填回转写框并在自动作答开启时立即重新生成回答。参数调优见 0.2 的 `--precise-model` 与 `--confidence-threshold`；环境很嘈杂可加 `--precise-model small --confidence-threshold -0.75` 让复核更积极（代价是部分段落变慢）。低配机器追求更快可换 `--model base --beam-size 5`（0.76 秒、CER 3.4%）。

### 0.5 让所有人都能访问（局域网 / 公网）

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `PORT` / `HOST` | `3000` / `0.0.0.0` | 已默认监听所有网卡，同一局域网用 `http://<内网IP>:3000` |
| `PUBLIC_URL` | 空 | 对外分享地址，会在启动日志与 `/api/health` 中显示 |
| `DEFENSE_ACCESS_TOKEN` | 空 | 设置后所有 `/api/*` 请求需带口令；浏览器首次弹窗输入，代理命令自动追加 `--token` |
| `DEFENSE_LOOPBACK_TOKEN` | 空 | 单独限制回环代理推送接口 |

公网用「房间码」隔离：`?room=abc123` 的页面只接收同房间的 SSE 转写与代理心跳。房间码由页面随机生成、显示在监听面板；点右上角「**分享链接**」复制的链接会自动保留 `sharecode` 等访问凭据和当前房间码。**本机 `localhost` 不启用房间码**，兼容旧版命令。

> 云端实例没有声卡，听辨代理仍需在答辩者本机运行，并用 `--url "https://<域名>/?sharecode=..."` 指向线上服务；推给云端的只有转写文字。线上单实例的材料与 API Key 设置是共享的，完全隔离请各自部署。

> 线下答辩或无法采集扬声器时，可把音频源切到「麦克风（线下备用）」，使用浏览器实时识别；浏览器权限需允许麦克风访问。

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

### 2.4 备选转写方式（麦克风 / 标签页音频）

主链路推荐使用第 0 节的「扬声器回路 + 本地 Whisper」。若在线下用麦克风，或需要采集会议标签页声音，可在「实时听辨」中切换转写方式：

- **浏览器实时识别**：默认方案，Chrome / Edge 免费实时中文，无需密钥，仅支持麦克风。
- **API 转写**：在「模型设置 → 实时听辨 · 语音转写」中填写 OpenAI 兼容转写接口：

| 字段 | 示例 | 说明 |
|---|---|---|
| ASR API 地址 | `https://api.openai.com/v1` | 任意兼容 OpenAI `/audio/transcriptions` 的服务根地址 |
| 转写模型 ID | `whisper-1` | 与服务商支持的转写模型一致 |
| ASR API Key | `sk-...` | 留空则自动复用第 2.2 节填写的主模型 Key |

填写后在「实时听辨」中将「语音转写」切到「API 转写」。音频按参考项目的端点检测参数分段（16 kHz 单声道、500 ms 静音断句、过滤短促噪声），每段转成 WAV 后调用 `POST {ASR_API}/audio/transcriptions`（`language=zh`），识别文本再进入大模型问答链路。

> 注意：DeepSeek 等部分服务商不提供语音转写接口；这类服务商请保持「浏览器实时识别」，仅把回答生成交给你的主模型 API。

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
| **识图模型 ID** | 「一键截屏识图」专用的多模态模型；`POST /api/vision` 用它读屏幕截图并直接给参考答案。留空回落到主模型（纯文本模型会报错） | `qwen-vl-max` / `qwen-vl-plus`、`gpt-4o` / `gpt-4o-mini`、`glm-4v`、本地 Ollama 视觉模型；需与主 API 地址同服务商 |
| **Temperature** | 输出随机性，0 最稳定、1.5 最发散 | 答辩稿建议 `0.4 ~ 0.7` |
| **最大输出 tokens** | 单次回答长度上限 | 默认 1600；10 分钟自述稿可调到 3000 |
| **口语化回答字数上限** | 注入提示词的口述长度约束 | 默认 700 字（约 2 分钟），可在模拟评委 / 自由提问中生效 |
| **JSON 输出模式** | 开启后请求带 `response_format: {"type":"json_object"}` | 仅当服务商支持时开启；报错 `response_format` 时请关闭 |
| **使用 max_completion_tokens** | 新参数名，替代 `max_tokens` | 使用 o1 / GPT-5 等新模型时勾选 |
| **自定义系统提示词** | 完全替换内置的「资深计算机科学与技术专业老师」提示词，最长 8000 字 | 留空即用内置模板；点「查看 / 载入内置提示词」可把内置全文放进编辑框改写成自己的版本，点「恢复默认提示词」还原 |

### 内置提示词：资深计算机科学与技术专业老师（留空自定义提示词时生效）

角色设定：长期指导本科毕设、担任答辩评委的计科老师，熟悉软件工程、算法与数据结构、数据库与系统架构、AI/机器学习、网络、操作系统、分布式与前端工程，清楚本科答辩的评分逻辑和追问套路。**材料摘录 + 老师自身的专业判断，两者都要用。**

1. 材料优先：涉及「我做了什么、怎么做的、结果如何、数据多少、个人分工」必须依据摘录，句末标 `（来源：文件名 · 页码/节）`，尽量引用可验证数字。
2. 主动用专业知识讲透：问到原理、算法复杂度、架构与模型选型、评价指标、实验设计、可扩展性、安全性、与常见方案对比，或材料根本没覆盖的问题时，用自身知识解释「为什么」、给出判断依据与边界条件；**不因材料没写就拒答或标 `【需补充】`**。
3. 预判追问：顺带讲清评委下一层会问的（为什么这样设计、换数据集或规模还成立吗、提升来自哪里、有没有消融与显著性检验、时空复杂度、工程代价），但保持自然口述，不写成清单。
4. 不编造事实：不虚构材料里的实验数字、准确率、样本量、参考文献、个人分工；没给具体数字就如实说明后继续讲原理。通用专业知识无需标来源。
5. 第一人称「我」、中文口语化短句分 2–4 段，不写点评寒暄与空话，第一行就是回答正文。
6. 不回避不足：先承认边界，再给可执行的改进方案（补什么实验、怎么控制变量、如何量化）。
7. 默认不超过 700 字，按约 200 字/分钟换算自述稿时长。

> 需要完全按自己学科或答辩口径重写时，点设置弹窗里的「查看 / 载入内置提示词」，在编辑框内改好再保存即可；清空编辑框则回到内置版。

---

### 4.1 一键截屏识图（多模态模型）

**用途**：老师把题目 / 代码 / 白板 / 结果表格投屏时，不必复述，直接截屏让多模态模型读图并给出可照念的参考答案。

配置步骤：

1. 「模型设置」→ **识图模型 ID** 填入支持图片的模型 ID；API 地址与 API Key 沿用同一个服务商（需兼容 OpenAI `image_url`）。
2. 保存后按 **`Alt+S`**（或点「一键截屏识图」）；桌面悬浮窗由 `desktopCapturer` 直接取主屏，普通浏览器会弹一次「选择共享内容」，选**整个屏幕**并允许。
3. 老师有口头补充（如「看第二问」）时写进转写框，会作为补充说明一并发送。
4. 回答区上方出现「本次截屏」缩略图，流式答案直接写进原有回答区与演练记录（模式：一键截屏识图）。

链路：`截屏 → canvas 压成 ≤1600px JPEG → POST /api/vision（SSE）→ 内置提示词 + 截屏专项要求 + 页/节级材料摘录 + image_url → 识图模型流式作答`。只调用一次模型，不先 OCR 再问答；多模态请求会自动去掉 `response_format`，其余设置不变。

常见报错：

| 现象 | 原因 / 处理 |
|---|---|
| `截屏识图需要真实多模态 API` | 未填 API Key；先在「模型设置」填 Key |
| 模型返回 400 / 提示不支持图片 | 识图 ID 留空回落到了纯文本主模型；填 `qwen-vl-max` / `gpt-4o` / `glm-4v` 等 |
| `当前环境不支持屏幕捕获` | 浏览器太旧或权限受限；用桌面悬浮窗 `start-window.bat` |
| 截图里出现了工具自己 | 普通浏览器无法排除自身；桌面壳在隐身开启或截屏瞬间会强制排除自身窗口 |

### 4.2 桌面悬浮窗与录屏隐身

双击项目根目录 **`start-window.bat`**（Electron 已装好时直接调用 `electron.exe`，**不需要 PATH 里有 `npm`**；仅首次自动安装 Electron 走 `npmmirror` 国内镜像、需 Node.js ≥ 18）。窗口默认打开 `proxy.conf` 里的 `url` 或内置在线地址。

#### 每个用户各自的房间码

房间码按以下优先级确定，**绝不使用某个写死的全局房间码**：

| 优先级 | 来源 | 典型场景 |
|---|---|---|
| 1 | `--room abc123` 启动参数 | 加入同学 / 评委分享的房间，或从页面复制的房间码 |
| 2 | `desktop/window-state.json` 的 `room` | 窗口上次用的房间，重启后保持一致 |
| 3 | 链接自带 `?room=` | 用 `desktop/window.conf` / 环境变量指定带房间的地址 |
| 4 | 本机 `proxy.conf` 的 `room` | 本机已有配置（该文件不随仓库分发） |
| 5 | 前端随机生成 | 全新用户，房间码写入浏览器本地并回写窗口 |

房间码显示在控制条「房间 xxxxx」标签，页面自动生成的回环代理命令带同一个 `--room`，因此三者房间一致、互不串台。录屏隐身与截屏识图是窗口本机能力，**与房间码无关**，任意房间的用户都可使用。

启动参数示例：`start-window.bat --room abc123`（CMD 与 PowerShell 均可；`--url "https://...?sharecode=..."` 可同时换地址）。

| 项目 | 说明 |
|---|---|
| 拖动 / 缩放 | 按住顶部控制条拖动；拖四边四角任意缩放（最小 420×360） |
| 置顶 | 控制条「置顶」开关，默认开（`screen-saver` 层级，压得住全屏 PPT） |
| 透明度 | 控制条滑块 30%–100%，默认 96% |
| 尺寸记忆 | 位置、宽高与开关状态写入 `desktop/window-state.json`（已 gitignore），下次启动恢复 |
| 快捷键 | `Alt+S` 一键截屏识图（全局，焦点不在窗口也可用）；`Alt+H` 隐藏 / 显示整个窗口 |
| 录屏隐身 | 控制条「录屏隐身」开关，默认开。`setContentProtection(true)` → Windows `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)`，Win10 2004+ 下窗口从录屏 / 截图 / 屏幕共享画面中完全移除，自己屏幕仍可见；旧版 Windows 显示黑窗口 |

覆盖窗口地址：`desktop/window.conf` 写 `url=https://...`，或设环境变量 `DEFENSE_WINDOW_URL`；优先级为环境变量 > `window.conf` > `proxy.conf` > 默认在线地址。

> 生效时机：隐身开关在下一次桌面合成后生效，因此截屏识图时会强制临时开启并等待约 140 ms。普通浏览器网页不具备排除录屏的能力；不同录屏软件捕获实现不同，正式答辩前建议先试录 5 秒确认。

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
| `生成失败：连接模型服务失败（xxx）` / 旧的 `fetch failed` | 网络或本机代理抖动；系统会在未吐出任何字时自动重试 2 次。持续出现请检查 API 地址、系统代理与「测试连接」 |
| `模型只返回思考过程` / 回答区长时间空白 | 推理型模型（如 `deepseek-v4-pro`）先写长篇思考；系统自动加 `thinking:{type:'disabled'}` 关闭思考链，模型 ID 与提示词不变，首字约 0.7 秒。服务端不支持该参数时会自动去掉参数重试 |
| `浏览器语音识别出错：network` | 在线语音识别依赖外部服务、国内常不可用；切回主用的「扬声器回路 + 本地 Whisper」并启动回环代理 |
| 普通话识别错 / 专业词被识别成同音错字，导致答非所问 | 主识别已默认 `small` + 简体中文先验 + 术语 `hotwords`，并在答题提示词里让大模型按术语表纠偏（实测 CER 0.6%）。确认代理日志出现 `[加载] 主识别模型：...faster-whisper-small` 与 `[术语表] 已载入 ... 个专有词作为 hotwords`；仍在跑旧版则重启 `start-loopback.bat`。低配机器可用 `--model base --beam-size 5` 快速档，或点「AI 校正转写」手动兜底 |
| 语音转文字太慢 / 说完一句话迟迟不出字 | 旧版慢在静音幻觉解码与 `-0.60` 阈值频繁触发 `small`+beam5 二次复核（+2~6 秒）。现在 Silero VAD 跳过静音、解码上限 128 token、默认不二遍复核，5~6 秒提问稳定约 1.8 秒；独立 `base` 草稿 0.5 秒起每 0.65 秒出字，短句 380 ms、长句 1.6 秒后 220 ms 断句。想更快可加 `--silence-ms 180`，或换 `--model base --beam-size 5`（0.76 秒）。若日志没有 `[监听中] 主识别 ...small`，说明还在跑旧版脚本，请重启 `start-loopback.bat` |
| 一直刷「卫生、卫生…」等短语句 / 反复生成短回答 | 这是 Whisper 的重复幻觉循环，不是大模型在生成短句；旧版把它当成老师提问反复触发作答。最新版在代理 / 服务端 `/api/listening/push` / 页面三层按重复单元覆盖率、`compression_ratio`、`no_speech_prob` 丢弃，草稿也会清掉。仍出现说明代理或线上页面是旧版，重启代理并 `Ctrl+F5` 强刷 |
| 生成答案时整个页面抖动 / 文字跳来跳去 | 旧版每个 delta 都整块重写回答区并抢滚动位置。最新版按帧合批追加文本节点、用户上翻后不自动跟随、收尾保留阅读位置；更新线上页面或本地 `public/` 后刷新浏览器（Ctrl+F5 强刷清缓存） |
| 想中断大模型输出 / Esc 没反应 | 回答区右上「停止生成 · Esc」常驻（空闲时灰显）；生成中按 `Esc` 优先中断。中断会同步取消服务端对模型 API 的请求，已输出内容保留、不会写入半截记录；`Esc` 只在无生成任务时用于退出专注模式 |
| 低配机器上实时预览让识别变卡 | 预览默认跑独立 `base` 实例（2 线程），不与 final 抢主模型；可加 `--no-preview` 关掉草稿识别，或 `--preview-model tiny` 换更轻的草稿模型、`--cpu-threads 4` 固定线程数避免争用 |
| 线上页面显示「本地 Whisper 代理：未启动」 | 云端无声卡；在本机按页面生成的命令启动代理（`--url` 必须带 `sharecode`，`--room` 要与页面一致）；Windows 可直接双击项目根目录的 `start-loopback.bat` |
| `Python was not found: run without arguments to install from the Microsoft Store` | CMD 的 `python` 命中商店占位别名。改用 `start-loopback.bat`（自动探测 Python 真实路径、检查依赖、`cd` 到项目根目录），或安装 Python 时勾选「Add python.exe to PATH」 |
| `can't open file 'tools/loopback_whisper.py': No such file or directory` | 当前目录不是项目根目录；先 `cd /d` 到项目目录，或直接用 `start-loopback.bat` |
| `无法将 start-loopback.bat 项识别为 cmdlet` / `CommandNotFoundException` | PowerShell 默认不从当前目录加载命令；写成 `.\start-loopback.bat`（CMD 也兼容） |
| `error: argument --url: expected one argument` | 旧版启动脚本把命名参数误当位置参数；更新 `start-loopback.bat`，或直接双击使用 `proxy.conf` |
| 双击 `start-window.bat` 报 `'npm' 不是内部或外部命令` | 旧版脚本用 `npm start`，而普通 CMD 的 PATH 里没有 Node；更新到最新版脚本，它直接调用 `electron.exe`，不依赖 `npm` 在 PATH 中（仅首次安装 Electron 需要 Node.js ≥ 18） |
| 悬浮窗房间码与页面 / 代理不一致 | 用 `start-window.bat --room <页面显示的房间码>` 启动，或删掉 `desktop/window-state.json` 让窗口重新跟随页面；控制条会显示当前房间码 |
| 脚本能启动但一直卡在下载模型 | 运行目录缺少 `models/`（如发布副本 `Noetix-Orin-Online`）；改到项目根目录运行，或设 `HF_ENDPOINT=https://hf-mirror.com` |
| 两个代理窗口同时采集、回答重复触发 | 同一台机器只保留一个代理进程，切换目标前先关掉旧窗口 |
| 线上代理推送返回 403「链接不完整」 | `--url` 少了 `sharecode`；从页面点「复制启动命令」重新获取，代理会把该凭据附加到每个 API 请求 |
| 多人同时打开互相看到对方的提问 | 使用不同 `?room=` 房间码；右上角「分享链接」会自动带上当前房间码 |
| `模型服务返回 401 / 403` | API Key 无效、过期或余额不足；到服务商控制台核对 |
| `模型服务返回 404` | API 地址或模型 ID 写错；对照第 2.1 节预设检查（注意是否多写 `/v1`） |
| `HTTP 400: response_format` | 服务商不支持 JSON 模式；取消勾选「JSON 输出模式」 |
| `回答生成超时（90 秒）` | 网络慢或本地模型算力不足；降低「最大输出 tokens」，或换更快的模型 |
| `未从 PDF 中提取到文本` | 扫描版图片 PDF；先用 OCR 工具转成可复制文本再上传 |
| `检测到旧版二进制 Office 格式` | `.doc` / `.ppt` 需另存为 `.docx` / `.pptx` |
| 上传中文文件名乱码 | 已做兼容处理；若仍乱码，请重命名后再上传 |
| 端口 3000 被占用 | 启动前设置 `PORT=3001 npm start`（Windows PowerShell：`$env:PORT=3001; npm start`） |
| 点击「开始监听」提示浏览器不支持识别 | 请使用 Chrome / Edge，或切到「API 转写」并配置第 2.4 节参数 |
| 麦克风无反应 / 识别不到声音 | 检查系统默认麦克风与浏览器权限；线下环境建议关闭「麦克风降噪 / 回声消除」过强的设备；用系统录音机先确认麦克风正常 |
| API 转写返回 401 / 404 | 检查 ASR 地址是否含 `/v1`、模型 ID 是否被服务商支持；DeepSeek 不提供 ASR，请用浏览器实时识别 |
| 回环代理报找不到扬声器/设备 | 确认 Windows 默认播放设备正常且有声音输出；在「声音设置」中检查输出设备，不要选「不播放音频」 |
| Whisper 模型下载慢或超时 | 预先把模型放到 `models/faster-whisper-small/`（自动离线加载）；或设置 `HF_ENDPOINT=https://hf-mirror.com` 后重启代理，也可先用 `--model tiny` 验证链路 |
| 播放声音时报 `numpy.fromstring` / `ndarray.tostring` 错误 | `soundcard` 版本过旧与 numpy 2.x 不兼容，执行 `pip install -U "soundcard>=0.4.6"` 升级 |
| 界面一直显示「本地 Whisper 代理：未启动」 | 确认 Web 服务先于代理启动、代理的 `--url` 与 Web 地址一致；若设置了 `DEFENSE_LOOPBACK_TOKEN`，两端需相同 |

---

## 8. 验证安装是否完整

```bash
npm test
```

该命令会在临时目录自动完成：示例 PPTX / DOCX / PDF 上传解析 → 6 种答辩模式 SSE 流式输出 → 历史记录与 Markdown 导出 → 删除校验 → 回环代理 partial 广播、重复幻觉过滤与客户端中断 → 房间码解析 → 流式渲染稳定性 → Node/浏览器双端重复幻觉检测。全部 `[PASS]` 即表示核心链路正常。还可用 `python tests/segmenter-test.py` 单独验证自适应断句、预览节流、幻觉过滤与解码上限（不需要声卡和模型）。
