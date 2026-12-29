# Noetix-Orin（Qianshuo·Wang）· 毕设答辩助手

> 扬声器回路录音 + 本地 Whisper 转写 + 用户 API 流式作答 · 照着念就能答

本项目围绕「**WASAPI 扬声器回路录音 + 本地 Whisper 离线中文转写 + OpenAI 兼容大模型 SSE 流式回答**」核心链路来进行设计，场景围绕**本科毕业设计答辩**来进行使用：

1. **听老师问**：Windows 本地代理采集默认扬声器播放的声音（线上答辩中老师说话，不采集麦克风），沿用参考项目的 16 kHz / 20 ms 端点检测与断句逻辑，由本地 Whisper 离线转写，**音频始终不出本机**。
2. **给模型背景**：你提前上传的 **PPT / PDF / Word** 答辩材料，相当于参考项目中的「简历 + JD」，经页/节级解析与片段检索后注入提示词，让模型清楚你的毕设做了什么、结论依据在哪一页。
3. **照着念**：转写的问题触发**用户配置的大模型 API**，流式生成第一人称口语化回答并标注来源；答辩时只需照着屏幕念即可。界面只保留「实时听辨 + 上传材料 + 回答区」，无多余演练功能。

**详细配置教程见：[docs/CONFIGURATION.md](docs/CONFIGURATION.md)**（含回环代理、服务商 API 地址、模型 ID、API Key 获取、本地 Ollama 部署与排错）。

---

## 核心功能

| 模块 | 说明 |
|---|---|
| 实时听辨：扬声器回路 + 本地 Whisper | 复刻参考项目：WASAPI 回路采集默认扬声器声音（不收麦克风）→ 20 ms 帧 RMS 端点检测 / **自适应静音断句** → 本地 Whisper 离线中文转写 → 自动调用你的模型 API 生成口述回答；默认 `small` 模型 + 简体中文先验 + 术语 `hotwords` + Silero 静音过滤，实测 10 句普通话字错率 **0.6%**（旧 `base` 为 6.4%），5~6 秒提问约 1.8 秒出结果，另备麦克风（线下） |
| 说话中即时预览 + 低延迟断句 | 老师开口约 0.5 秒后，**独立 `base` 实例**每约 0.65 秒把当前音频做一次转写，先显示「正在听：…」草稿（字错率 4.2%，旧 `tiny` 为 7.2%；**不触发作答**，也不与 final 抢模型）；说够 1.6 秒后 220 ms 停顿即断句，短句用 380 ms 避免句中停顿被切碎；转写队列 20 ms 轮询、最长分段 12 秒、final 段优先于预览推理 |
| 重复幻觉防护 + 静音过滤 | Whisper 在静音/背景音上会循环吐「卫生、卫生、卫生…」这类短语句。现在 Silero VAD 直接跳过静音帧（实测 5 秒纯静音 2478 ms → 207 ms），并按重复单元覆盖率、`compression_ratio`、`no_speech_prob` 在代理 / 服务端 / 页面三层硬过滤，循环段落**不再被当成老师提问触发作答、也不做无谓复核**；`max_new_tokens` 给解码设耗时上限 |
| 多格式材料解析 | `.pptx` 按幻灯片与演讲备注抽取；`.docx` 按段落抽取；`.pdf` 按页抽取；另支持 `.txt` / `.md`。解析结果可在线预览 |
| 页码级片段检索 | 文档切片 + 中文 2-gram / 英文词元混合打分，把与问题最相关的片段注入提示词，回答附来源文件与页码 |
| 真实 API 流式作答 | SSE 转发 `delta.content`，边生成边显示；**平稳输出**：吐字阶段按帧合批只追加文本节点、不反复重建 DOM，用户上翻时不抢滚动位置，收尾只做一次版式渲染且保持阅读位置；点「停止生成 · Esc」或按 Esc 可随时中断，服务端同步中止上游模型请求。填入 API Key 后强制走真实大模型（不会被演示模式开关拦住）。**用你填的模型，不换模型、不精简提示词与材料**；遇到推理型模型自动关闭思考链提速，实测 `deepseek-v4-pro` 首字约 0.7 秒 |
| 模型与提示词配置 | 支持 DeepSeek / OpenAI / 通义千问 / 智谱 GLM / 本地 Ollama 及任意 OpenAI 兼容服务；可自定义主模型、识图/备用模型、系统提示词（最长 8000 字），支持 `response_format` 与 `max_completion_tokens` 开关、连接测试 |
| 内置「资深计算机科学与技术专业老师」提示词 | 既依据上传材料（标注来源页码），又运用老师自身的专业判断讲透原理、选型、指标与边界，并预判评委追问；材料没覆盖的问题照常作答、不拒答，但不虚构材料里的实验数据。可在设置里「查看 / 载入内置提示词」后自行改写 |
| 模糊发音三层纠错 | ① 固定简体中文先验保证字形，自动从上传材料抽取专有词表作为轻量 `hotwords`（不污染普通词）；② 主识别已用 `small`，默认不再预载复核模型，只有平均 logprob < -0.95 / no_speech_prob > 0.8 才追加复核，避免正常发言白等 2~6 秒；③ 术语表与复核候选一并交给大模型做语义消歧，顺手纠正「数据极/数据集」这类同音错字。附「AI 校正转写」按钮 |
| 本机 / 局域网 / 公网多人使用 | 服务监听 `0.0.0.0`，支持 `PUBLIC_URL`、可选访问口令 `DEFENSE_ACCESS_TOKEN` 与**房间码隔离**（`?room=`），线上每人只看自己房间的转写与回答；页面按当前地址自动生成回环代理启动命令、自动保留分享凭据 |
| 大字号回答区 + 专注模式 | 主回答区 20px 大字号；点「专注模式」整屏只留回答区（25px），按 Esc 退出，适合答辩现场照念 |
| 一键截屏识图 | `Alt+S` 或点「一键截屏识图」，把屏幕上的**题目 / 代码 / 白板**直接交给多模态模型读图并流式给出参考答案；截图自动压成 ≤1600px JPEG，单次调用出答案，不换模型、不精简材料与提示词；回答区可看本次截屏预览 |
| 桌面悬浮窗 + 录屏隐身 | `start-window.bat` 一键启动 Electron 悬浮窗：无边框拖动、边缘任意缩放、置顶、透明度可调、尺寸位置自动记忆；默认开启「录屏隐身」，窗口从录屏/截图捕获中完全排除 |
| 演示模式 | 仅当未配置 API Key 时生效，使用本地模板生成内容并明确标注「未调用 API」 |

---

## 快速开始

环境要求：Node.js ≥ 18（已在 Node 22 验证）。

```bash
npm install
npm start
```

浏览器打开 <http://localhost:3000>（这只是**本机预览地址**，服务实际监听 `0.0.0.0`，局域网/公网访问见下方「上线与多人使用」）。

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

# 启动本地回环代理（自动加载本地 models/faster-whisper-small 离线模型，准确率优先）
python tools/loopback_whisper.py
```

然后：左侧上传答辩材料 → 界面显示「本地 Whisper 代理：已连接」→ 点「开始听辨」→ 播放老师提问 → 话音停顿后转写并自动调用你配置的大模型 API 流式生成回答 → **照着念即可**。开始监听后会出现「暂停听辨」按钮：暂停期间不接收提问、不生成回答，点「继续听辨」立即恢复。可按需勾选「朗读参考回答」；识别有误差时直接改转写框后点「用这段文字生成回答」。

> **准确率 / 速度档位**：默认 `small`（5~6 秒普通话约 1.8 秒，实测 10 句字错率 0.6%），预览用独立 `base`（草稿字错率 4.2%）。低配机器追求更快可用 `--model base --beam-size 5`（约 0.76 秒、字错率 3.4%）或 `--model tiny`（约 0.34 秒）；高精度可用 `--model medium`。主识别已是 `small`，默认不加载二次复核模型以免白等 2~6 秒，可用 `--precise-model small` 手动打开。其余模型国内下载慢可设 `HF_ENDPOINT=https://hf-mirror.com`；GPU 机器可加 `--device cuda`。线下答辩无系统播放声音时，可切到「麦克风（线下备用）」。

### Windows 一键启动（推荐，解决「Python was not found」）

很多 Windows 电脑在 CMD 里敲 `python` 会跳到 Microsoft Store 的占位快捷方式，报 `Python was not found`；另外在 `C:\Users\...` 下运行也会找不到 `tools\loopback_whisper.py`。项目自带的 `start-loopback.bat` 会自动处理这三件事：**找到真正可用的 Python → 检查/安装依赖 → 切到项目根目录**。

1. 打开项目根目录，**双击 `start-loopback.bat`**，保持出现的黑窗口不要关。
2. 首次会显示 `[1/3] Python`、`[2/3] Dependencies`、`[3/3] URL / ROOM`，最后出现 `[监听中]` 即成功；回到网页应显示「本地 Whisper 代理：已连接」。
3. 要让代理指向线上或指定房间，在项目根目录建一个 `proxy.conf`（已被 `.gitignore` 排除）：

```
url=https://thesis-defense-listen.app.workbuddy.host/?sharecode=5XDZZRLWKC
room=abc123
```

也可用命名参数覆盖（**CMD 和 PowerShell 都写 `.\` 前缀**，PowerShell 默认不从当前目录加载命令）：

```bat
.\start-loopback.bat --url "https://thesis-defense-listen.app.workbuddy.host/?sharecode=5XDZZRLWKC" --room abc123
```

参数会原样传给 Python 脚本（如 `--beam-size 5`），配置文件的值只是默认值。非 Windows 或喜欢手动时，在**项目根目录**打开终端运行 `python -u tools/loopback_whisper.py --url "..." --room abc123`。

> 注意：同一台机器只跑**一个**代理进程，否则两路采集会重复触发回答；切换目标前先关掉旧窗口。

---

## 一键截屏识图

答辩时老师可能直接把题目、代码片段、算法白板或结果表格投到屏幕上，来不及转述给麦克风。这时按 **`Alt+S`**（或点右上角「一键截屏识图」/ 回答区「截屏识图」），系统抓当前屏幕一帧，交给多模态模型读图，**一次调用直接流式给出可照念的参考答案**，并写入演练记录。

配置（只多一步）：

1. 打开「模型设置」，在 **识图模型 ID** 填一个支持图片的模型，如 `qwen-vl-max` / `qwen-vl-plus`、`gpt-4o` / `gpt-4o-mini`、`glm-4v`、或本地 Ollama 的视觉模型；留空则回落到主模型（纯文本模型会返回「不支持图片」类错误）。
2. API 地址需与识图模型同属一家、且兼容 OpenAI `image_url` 多模态消息；API Key 沿用同一个。
3. 老师若有口头补充（如「看第二问」），可写进转写框，会作为补充说明一并发出。

实现要点：前端把截图压成最长边 1600px 的 JPEG（通常 < 500 KB），服务端 `/api/vision` 复用内置「资深计科老师」提示词 + 截屏专项要求 + 页/节级材料摘录，用 `image_url` data URL 发给识图模型；多模态请求自动去掉 `response_format`，其余用户设置（temperature、tokens、提示词）完全沿用。桌面壳走 `desktopCapturer` 无弹窗直接取屏，普通浏览器走 `getDisplayMedia`（首次需选择「整个屏幕」并允许一次）。

## 桌面悬浮窗（拖动 / 缩放 / 置顶 / 透明度 / 录屏隐身）

**双击项目根目录的 `start-window.bat`** 即可（Electron 已装好时直接启动，**不要求 PATH 里有 `npm`**；仅首次安装 Electron 需要 Node.js ≥ 18）。窗口加载的就是线上分享地址。

> **每个用户各自一个房间码，功能对所有人一致**：房间码由窗口自己决定，优先级为 `--room` 启动参数 > 窗口记忆的房间（`desktop/window-state.json` 的 `room`）> 链接自带的 `?room=` > 本机 `proxy.conf` 的 `room` > 页面随机生成。房间码显示在控制条「房间 xxxxx」标签上，页面给出的「回环代理启动命令」自动带上同一个房间码，所以**任何人、任何房间都能使用悬浮窗、录屏隐身与截屏识图**，不会串台。`proxy.conf` 不随仓库分发，不会把某台机器的房间码强加给其他用户。
> 加入某个房间：`start-window.bat --room abc123`；换地址：`--url "https://...?sharecode=..."`（CMD / PowerShell 均可）。

| 能力 | 操作 |
|---|---|
| 拖动 | 按住窗口顶部「Noetix-Orin 悬浮窗」控制条拖动 |
| 任意缩放 | 拖动窗口四边 / 四角，最小 420×360 |
| 置顶 | 控制条「置顶」开关（默认开，压在全屏 PPT 之上） |
| 透明度 | 控制条透明度滑块 30%–100%（默认 96%），文字仍清晰可读 |
| 尺寸自动记忆 | 位置、宽高、透明度、置顶、隐身状态与房间码写入 `desktop/window-state.json`，下次启动自动恢复；换分辨率时自动收敛回可见区域 |
| 房间码 | 控制条「房间 xxxxx」显示当前房间；`start-window.bat --room abc123` 可指定加入的房间 |
| 一键截屏 | `Alt+S` 全局快捷键，焦点不在窗口上也能用 |
| 临时隐藏 / 显示 | `Alt+H`，录屏前可整窗藏起来 |
| 录屏隐身 | 控制条「录屏隐身」开关（默认开）：Windows 10 2004+ 下窗口从录屏、截图、共享屏幕的画面中**完全移除**，自己屏幕上看得见、别人录到的画面里没有 |

隐身原理是 Electron 的 `setContentProtection(true)` → Windows `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)`；旧版 Windows 表现为一块黑窗口。截屏识图时会强制临时开启，保证截到的题目图里不含工具自己。**注意**：普通浏览器打开的网页做不到排除录屏，只有桌面悬浮窗有这个能力；不同录屏软件实现不同，正式答辩前建议先试录 5 秒确认。

可选配置：`desktop/window.conf` 写 `url=https://...` 可覆盖窗口打开的页面；也可用环境变量 `DEFENSE_WINDOW_URL`。相关排错见 [docs/CONFIGURATION.md](docs/CONFIGURATION.md)。

---

## 上线与多人使用

`localhost` 只是开发预览地址。服务本身监听 `0.0.0.0`，因此有三种使用范围：

| 方式 | 地址 | 谁能用 |
|---|---|---|
| 本机预览 | `http://localhost:3000` | 只有运行服务的这台电脑 |
| 同一局域网 | `http://<运行服务的内网IP>:3000` | 同一 Wi-Fi / 局域网内所有人（启动日志会打印该地址） |
| 公网在线 | 已发布的 HTTPS 分享链接 | 拿到链接的所有人，不限网络 |

### 本次已发布的在线地址

**https://thesis-defense-listen.app.workbuddy.host/?sharecode=5XDZZRLWKC**

链接中的 `sharecode` 是访问凭据，**不能删掉**；点页面右上角「**分享链接**」按钮复制时会自动带上它和你的房间码。可在 **设置—数据管理—应用** 中管理这个已发布的应用。

### 云端架构与「为什么还要本机跑一个代理」

云端服务只有一个 HTTP 端口，**没有声卡，也读不到答辩现场扬声器播放的老师声音**。所以完整链路是：

```
任何人的浏览器（打开分享链接）
   ↑ SSE 房间广播            ↓ 上传材料 / 配置自己的 API Key
线上 Web 服务 ── 调用大模型 API 流式生成回答
   ↑ POST /api/listening/push（带 --room 与 sharecode）
答辩者本机的 tools/loopback_whisper.py（采集扬声器回路 + 本地 Whisper）
```

即：**页面人人可打开，听辨代理只在答辩者本机跑一次**。音频始终不出本机，推给线上服务的只有转写后的文字。

线上页面的「本地 Whisper 代理」区域会按当前访问地址**自动生成启动命令**，形如：

```bat
.\start-loopback.bat --url "https://thesis-defense-listen.app.workbuddy.host/?sharecode=5XDZZRLWKC" --room abc123
```

在项目根目录打开 CMD 粘贴，或直接双击 `start-loopback.bat`（详细见上文「Windows 一键启动」）。非 Windows 用页面提示的 `python tools/loopback_whisper.py ...` 版本。命令里的 `sharecode` 会被自动附加到代理的每一个 API 请求，否则会被网关拒绝；前提是本机的 `soundcard` / `faster-whisper` 与本地模型已就绪（一键脚本会自动安装依赖）。

### 房间码：多人互不串台

公网链接带 `?room=abc123` 时，SSE 转写与代理心跳只广播给**同一房间**的浏览器，同学、评委各用各的房间码即可。房间码由页面自动生成（存在浏览器本地）并显示在监听面板，也可在链接里手动指定。本机 `localhost` 默认不启用房间码，兼容旧版不带参数的代理。

桌面悬浮窗同样遵守这套规则：窗口记住自己的房间码并显示在控制条，页面生成的 `--room` 代理命令与窗口一致；用 `start-window.bat --room <房间码>` 可以让窗口加入别人的房间。录屏隐身、截屏识图属于本机窗口能力，**与房间码无关**，对任意房间的用户都生效。

> 兼容兜底：答辩者本机代理指定了 `--room` 时，服务端会把心跳与转写**额外镜像给不带 `?room=` 的默认房间**，所以直接打开主链接（或浏览器记住的旧房间码与代理不一致）也能看到「代理已连接」和提问；其它带房间码的链接仍然互相隔离。

### 可选：访问口令

自建部署时设置环境变量 `DEFENSE_ACCESS_TOKEN=<自定义口令>`，则所有 `/api/*` 请求都要带该口令：浏览器首次访问会弹窗询问（存在本地），回环代理启动命令会自动追加 `--token <口令>`。另可用 `PUBLIC_URL` 指定对外地址、`PORT` / `HOST` 覆盖监听端口与网卡、`DEFENSE_LOOPBACK_TOKEN` 单独限制代理推送。

> 线上是**单实例共享**配置：材料与「模型设置」里的 API Key 对该实例的所有访问者可见可改。若要完全隔离，按上面的「快速开始」各自部署一份，或用房间码 + 约定使用时间。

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
│  ├─ vocabulary.js              # 从答辩材料抽取专有词表（Whisper 先验 + 语义纠错）
│  ├─ vision.js                  # 截屏识图：多模态 image_url 消息构造与截图校验
│  ├─ repetition.js              # 重复幻觉检测（与 public/quality.js 同一份规则，服务端/浏览器双用）
│  ├─ room-url.js                # 桌面窗房间码解析与用户隔离
│  └─ store.js                   # 设置、文档与历史记录的本地 JSON 持久化
├─ public/                       # 零构建前端（index.html / styles.css / app.js / listening.js / quality.js）
├─ desktop/                      # Electron 悬浮窗（main.js / preload.js / window-state.json 运行时生成）
├─ start-window.bat              # Windows 一键启动桌面悬浮窗（首次自动装 Electron）
├─ tools/loopback_whisper.py     # Windows WASAPI 扬声器回路采集 + 本地 Whisper 转写代理
├─ docs/CONFIGURATION.md         # 详细配置指南（回环代理、服务商、密钥、Ollama、排错）
├─ samples/                      # 可直接上传测试的 PPTX / DOCX / PDF 示例材料
├─ scripts/                      # 示例材料生成脚本
├─ tests/                        # 冒烟测试、房间码、流式渲染、重复幻觉、分段器测试
└─ data/                         # 运行时自动生成（已 gitignore，含 API Key）
```

## 运行测试

```bash
npm test
```

测试使用独立临时数据目录，自动完成示例文件上传解析、6 种答辩模式 SSE 流、历史导出与删除、回环代理 partial 广播、客户端中断流式生成、房间码解析，以及流式渲染稳定性（合批追加 / 不重建 DOM / 保持滚动位置）的端到端校验。另有不依赖声卡与模型的分段器测试：

```bash
python tests/segmenter-test.py
```

覆盖自适应断句、实时预览节流、噪声/重复幻觉过滤、模糊发音复核阈值与解码上限。

## 速度与常见问题

- **响应速度**：模型侧不做任何降级。对 `deepseek-v4-pro` / `deepseek-reasoner` 等推理型模型，系统自动附带 `thinking: {type: 'disabled'}` 关掉思考链（模型 ID 与提示词完全不变），实测从「10.7 秒且只返回思考过程」降到「首字约 0.7 秒、正文正常输出」；若服务商不认该参数，会自动去掉参数重试。网络抖动导致的 `fetch failed` 在未吐出任何字时自动重试 2 次，并把底层错误码翻译成中文提示。
- **生成失败：fetch failed / 连接模型服务失败**：多为网络或本机代理抖动，一般自动重试即可恢复；持续出现时检查「模型设置」里的 API 地址、系统代理与「测试连接」结果。
- **模型只返回思考过程、没有正文**：系统已自动以低延迟模式重试；若仍失败，说明该服务端不支持关闭思考链，可换用同一服务商的非推理模型或联系服务商。
- **浏览器语音识别出错：network**：浏览器在线语音识别依赖外部服务，国内网络常不可用。主用方案是「扬声器回路 + 本地 Whisper」，麦克风只是线下备用。
- **语音转文字太慢 / 说话了却迟迟没出字**：慢的主要来源是静音幻觉解码（一次 2~6 秒）和「`base` 置信度稍低就再跑一次 `small` + beam5 复核」。现在 Silero VAD 跳过静音帧、最长分段 12 秒、单段解码上限 128 token、**默认不再二遍复核**（正常发言稳定约 1.8 秒出结果，不再突然卡 5 秒）；草稿用独立 `base` 实例，开口 0.5 秒起每 0.65 秒出字；短句 380 ms 安全阈值，说够 1.6 秒后 220 ms 停顿即断句，队列 20 ms 轮询。可用 `--silence-ms 180` 进一步加快收尾，`--no-preview` 在低配机器上关预览省 CPU。
- **普通话识别错 / 专业词错成同音字**：旧版 `base` + 贪婪解码 + 把整份术语表塞进 `initial_prompt`，容易把「权限/全线」「缓存/换存」「基线/击线」听错，术语强先验还会带偏普通词。已把主识别升级为 `small` + 固定简体中文先验 + 术语 `hotwords`，并把术语表交给大模型在答题时兜底纠偏；实测 10 句答辩普通话字错率从 6.4% 降到 0.6%。也可用 `--beam-size 5` 搭配 `--model base` 走快速档（约 0.76 秒）。
- **一直刷「卫生、卫生…」这类短语句**：这是 Whisper 的重复幻觉循环，不是大模型在生成短句。最新版会在本地代理、服务端 `/api/listening/push`、页面三层识别并丢弃循环文本，草稿清掉、不触发作答；若仍出现，说明跑的是旧版 `start-loopback.bat`，请重启代理并强刷页面。
- **生成答案时页面抖动 / 抽搐**：旧版每个 delta 都整块重写 `innerHTML` 并强制滚到底、结束又跳回顶部。现在吐字阶段按帧合批追加文本节点，用户手动上翻后不再抢滚动位置，收尾只做一次 Markdown 渲染且保留当前位置。
- **想中途停掉大模型**：点回答区右上「停止生成 · Esc」或直接按 Esc（`Esc` 在生成中优先用于中断，空闲时才退出专注模式）。前端取消请求后服务端会同步中止对模型 API 的连接，已输出的内容保留在页面上，不会写入半截演练记录，也不再触发朗读。
- **`Python was not found: run without arguments to install...` / `can't open file 'tools/loopback_whisper.py'`**：CMD 里的 `python` 命中了 Microsoft Store 别名，且当前目录不是项目根目录。双击项目根目录的 `start-loopback.bat` 即可（见「Windows 一键启动」），不要直接粘贴旧的 `python tools/...` 命令。
- **`无法将 start-loopback.bat 项识别为 cmdlet...` / `CommandNotFoundException`**：在 PowerShell 里运行需写成 `.\start-loopback.bat`（PowerShell 不从当前目录加载命令）；`.\` 前缀在 CMD 里同样可用。
- **`error: argument --url: expected one argument`**：旧版脚本把 `--url` 误当成位置参数。更新到最新版的 `start-loopback.bat`，参数会原样透传；也可直接双击用 `proxy.conf` 默认值。
- **在没有 `models/` 的目录（如发布副本 `Noetix-Orin-Online`）运行**：脚本能启动但 Whisper 会联网下载模型。请到**项目根目录**（含 `models/` 与 `proxy.conf`）双击运行。
- **截屏识图提示「截屏识图需要真实多模态 API」**：当前未填 API Key；先在「模型设置」填 Key，并把「识图模型 ID」设为支持图片的模型。
- **识图返回 400 / 模型不支持图片**：主模型（如 `deepseek-v4-pro`）是纯文本模型，留空识图 ID 时会回落到它。请填 `qwen-vl-max` / `gpt-4o` / `glm-4v` 等，且 API 地址要与识图模型同服务商。
- **普通浏览器按 Alt+S 每次都要选共享内容**：浏览器安全限制，改用桌面悬浮窗 `start-window.bat`，由 `desktopCapturer` 无弹窗直接取屏。
- **`'npm' 不是内部或外部命令`**：旧版 `start-window.bat` 用 `npm start` 启动，而普通 CMD 窗口的 PATH 里没有 Node。最新版脚本**直接调用 `desktop/node_modules/electron/dist/electron.exe`**，不依赖 PATH 中的 `npm`；仅首次安装 Electron 时会探测常见 Node 安装位置。更新到最新版后再双击即可。
- **`start-window.bat` 首次启动较慢**：只在第一次自动安装 Electron（走国内镜像）；之后秒开。若安装失败，先确认已装 Node.js ≥ 18。

## 识别准确率（模糊发音三层纠错）

| 层 | 机制 | 触发条件 | 额外耗时 |
|---|---|---|---|
| 1 | 主识别默认 `small` + 固定简体中文先验；从已上传材料抽取专有词表（SSM、Spring、MySQL、ArkTS、RAG……）作为轻量 `hotwords`，材料更新后 60 秒内自动刷新 | 始终生效 | 0 |
| 2 | 读取每段的 `avg_logprob` / `no_speech_prob` / `compression_ratio`，仅在明显模糊时追加一次复核；判定为纯噪声则直接丢弃 | 平均 logprob < -0.95、no_speech_prob > 0.8、重复乱码 | 仅异常时（默认不预载复核模型） |
| 3 | 术语表与复核候选一起放进同一次答题请求，让大模型按专业常识纠正剩余同音错字（如「数据极」→「数据集」）再回答；也可点「**AI 校正转写**」手动校正后重新作答 | 每条回环转写 | 0（复用同一次请求） |

相关参数：`--model`（主识别，默认 `small`）、`--preview-model`（预览，默认独立 `base`）、`--precise-model`（复核模型，默认空 = 关闭）、`--confidence-threshold`（默认 -0.95）、`--vocabulary`（追加自定义术语合并进 hotwords）、`--beam-size`（默认 1；换用 `base` 时可设 5 提准确率）。低置信度时转写区会显示「识别不确定 · 已高精度复核」提示。

低延迟相关参数：`--silence-ms`（长句快速断句阈值，默认 220 ms；短句 380 ms）、`--min-preview-sec`（开口多久开始预览，默认 0.5 s）、`--no-preview`（关闭说话中的实时预览转写）、`--no-vad`（关闭 Silero 静音过滤，默认开启）、`--max-new-tokens`（单段解码上限，默认 128）。预览跑独立 `base` 实例，只推 `partial` 草稿给页面显示，不触发大模型作答；final 段会先清掉草稿再覆盖，且 final 推理优先级高于预览，不会互相拖慢。重复幻觉 / 高 `no_speech_prob` 段落直接丢弃，不再进入复核流程。

## 隐私与限制

- 上传文件、解析文本、API Key 与演练记录仅保存在本机 `data/` 目录（自建线上部署时则在云端实例的 `data/`），`.gitignore` 已排除该目录，不会随代码提交。
- 只有在关闭演示模式发起问答时，与问题相关的材料摘录才会发送到你自己填写的模型服务。
- 扬声器回路采集与 Whisper 转写全部在**本机完成**，音频不会离开本机，也不写入磁盘；只有转写后的文字与相关材料摘录会在你关闭演示模式发起回答时发送到你配置的模型 API。
- 若切到麦克风 / 标签页音频的「API 转写」模式，音频片段会发送到你配置的 OpenAI 兼容转写接口；浏览器实时识别则使用 Chrome / Edge 内置识别。
- 按 `Alt+S` 截屏时，**当前屏幕画面**会压成 JPEG 随请求发送到你配置的多模态模型服务；截图只在内存里流转、不落盘，回答区显示的是临时预览。请勿在屏幕上有敏感信息时截屏。
- 「录屏隐身」只在 Windows 10 2004+ 的桌面悬浮窗生效；普通浏览器网页、部分使用特殊捕获方式的录屏软件或远程桌面场景不受此保证，正式使用前请自行试录确认。
- 旧版二进制 `.doc` / `.ppt` 请先另存为 `.docx` / `.pptx`；扫描版图片 PDF 需先做 OCR，否则无法提取文字。
- 系统提示词继承参考项目的答题规范：第一人称「我」、数字优先、不虚构经历/数据、引用标注来源；实际答辩前仍建议人工核对所有关键结论。

## License

MIT
