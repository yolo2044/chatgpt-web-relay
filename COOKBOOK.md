# ChatGPT Web Relay Cookbook

> 把 ChatGPT 网页版当作本地旁路工具用的实操手册：普通提问、Deep Research、生图，以及接进 DSH（DeepSeek Harness）的两种接法。
>
> - 上游项目：[ShanedevPro/chatgpt-web-relay](https://github.com/ShanedevPro/chatgpt-web-relay)（MIT）
> - 我的 fork：[yolo2044/chatgpt-web-relay](https://github.com/yolo2044/chatgpt-web-relay)
> - 本手册基于上游 commit `6ef6b139e2eed995691e056a74ee51cd8ed0c94b`（2026-12-18 快照）编写，命令与接口均对照源码与官方 docs 核对。
> - 配套文件：`examples/relay_client.py`（Python 客户端）、`examples/openai_adapter_skeleton.mjs`（OpenAI 兼容适配层骨架），均为本手册新增，未在真实 ChatGPT 网页上实测，首次使用请先跑通第 3 节的 smoke test 再往上叠。

---

## 0. 先说清边界（决定值不值得折腾）

这个项目做的事情很小、很明确：

```text
你的应用 -> 本地 relay server (127.0.0.1:8787) -> 浏览器扩展 -> 真实 ChatGPT 网页 -> relay -> 你的应用
```

它**不是** OpenAI 兼容 API：

| 事项 | 真实情况 |
| --- | --- |
| 接口形态 | 自有任务接口：`POST /jobs` 提交 prompt，轮询 `GET /jobs/<id>`，取 `GET /jobs/<id>/result`（文本）或 `/result.json`（结构化）。没有 `/v1/chat/completions` |
| 并发 | v1 同一时间只跑一个浏览器任务，其余排队 |
| 流式输出 | 无。只能等全文回来（适配层可做「假流式」分段吐出） |
| Tool Calling | 无。进不了 agent 的工具循环，只能当纯聊天 / 研究 / 生图旁路 |
| 上下文 | 默认每任务开新会话；`conversation: "current"` 可续当前网页会话，但与多轮 `messages` 不是一回事 |
| 额度 | 免费账号限额照常生效，不存在「不限量」；延迟以秒到分钟计，Deep Research 更久 |
| 登录方式 | 专用浏览器 profile 里人工登录，不注入 Cookie / Token，这点设计是干净的 |
| 风险 | 自动化操作 ChatGPT 网页有账号风控与条款风险；建议用专用 profile、非主力账号先试，不要把 relay 暴露到公网 |

**推荐定位**：低频旁路——偶尔借 GPT 做第二意见、Deep Research、生图，结果落盘给 DSH 读。想当 DSH 日常主力模型，成本（写适配层 + 常开浏览器 + 排队延迟）大概率超过省下的 token。

---

## 1. 源码地图

```text
chatgpt-web-relay/
├── src/
│ ├── cli.js # 命令行入口：relay:start / relay:doctor / relay:prompt / relay:shortcut
│ ├── config.js # 配置与环境变量解析（端口、profile、浏览器路径等）
│ ├── server.js # 本地 HTTP server：/jobs、/jobs/:id、/jobs/:id/result(.json)
│ ├── jobStore.js # 任务存储（.local/jobs、.local/results）
│ ├── extensionBroker.js # 与浏览器扩展之间的任务分发
│ └── extensionLauncher.js # 寻找 Edge/Chrome、加载 unpacked extension、拉起专用 profile
├── extension/ # 浏览器扩展（在真实 ChatGPT 页面里提交 prompt、抓取结果）
│ ├── manifest.json
│ ├── content.js / injected.js / shared.js
│ └── reportFrame.js / reportFrameShared.js # Deep Research 报告抓取
├── docs/
│ ├── consumer-integration-guide.md # 官方集成指南（API 细节以它为准）
│ ├── setup-windows.md
│ └── troubleshooting.md
├── skills/chatgpt-web-relay/SKILL.md # 给 AI agent 用的现成 skill
├── test/ # Node 内置 test runner，离线测试
├──.env.example # 环境变量模板
└── package.json # 零运行时依赖；engines: node >= 22
```

运行时文件（被 git 忽略，不要提交）：`.local/jobs`、`.local/results`、`.local/logs`；Windows 浏览器 profile 与扩展副本在 `%LOCALAPPDATA%\chatgpt-web-relay\`。

---

## 2. 安装（Windows / WSL）

环境要求：Node.js 22+、Windows 版 Edge 或 Chrome、一个能用目标功能的 ChatGPT 账号。项目主要按「WSL 里跑 relay、控制 Windows 浏览器」测试，原生 Windows 也可。

```bash
# 用 fork 克隆（后续可同步上游，见第 9 节）
git clone https://github.com/yolo2044/chatgpt-web-relay.git
cd chatgpt-web-relay
npm ci # 没有可用 lockfile 时用 npm install
```

启动 relay（默认 Edge、默认 profile、端口 8787）：

```bash
npm run relay:start -- --port 8787
```

它会：启动本地 server → 自动寻找 Edge/Chrome → 复制并加载 unpacked extension → 打开专用浏览器 profile → 进入 `https://chatgpt.com/`。页面显示未登录时，在打开的窗口里人工登录，并**保持 ChatGPT 标签页打开**。

常用启动变体：

```bash
npm run relay:start -- --browser chrome --port 8787 # 用 Chrome
npm run relay:start -- --profile account-a --port 8787 # 命名 profile（一个账号一个 profile）
npm run relay:shortcut # 生成桌面快捷方式（Windows/WSL）
```

Profile 名只能包含字母、数字、连字符、下划线。不要把 relay 指向你日常用的个人浏览器 profile。

检查健康状态：

```bash
npm run relay:doctor -- --port 8787
# 健康输出：worker_ready
```

Smoke test（先跑通这条再谈集成）：

```bash
npm run relay:prompt -- "Reply with exactly: relay smoke ok"
```

---

## 3. CLI Recipes

```bash
# 普通提问（默认新会话）
npm run relay:prompt -- "用三句话解释什么是 smoke test"

# Deep Research（要求 ChatGPT 的 + 菜单里能看到 Deep research；Web search 不是替代）
npm run relay:prompt -- --deep "Use Deep Research to briefly explain what a software smoke test is."

# 生成图片（图片会保存到.local/results/<job-id>/）
npm run relay:prompt -- --image "Create a simple blue robot icon on a white background."

# 续当前打开的会话（追问上一条回答）
npm run relay:prompt -- --conversation current "把上一条回答压缩成一句话"

# 显式指定 mode / 超时
npm run relay:prompt -- --mode deep_research --timeout-ms 2100000 "……"
```

CLI 参数速查（对照 `src/cli.js`）：`--port`、`--browser`、`--profile`、`--cdp-port`（start/doctor）；`--deep`、`--image`、`--mode`、`--conversation`、`--timeout-ms`（prompt）。

---

## 4. HTTP API Recipes

所有模式同一条流水线：建任务 → 轮询到终态 → 取结果。

终态：`completed`（结果就绪）、`failed`（试过但没成）、`needs_user_input`（浏览器需要登录/真人验证/人工处理）。非终态：`pending`、`running`。

### 4.1 curl

```bash
# 建任务（mode: normal | deep_research | create_image；conversation: new | current）
curl -sS -X POST http://127.0.0.1:8787/jobs \
-H 'content-type: application/json' \
-d '{"prompt":"Reply with exactly: hello from relay","mode":"normal","conversation":"new"}'

# 轮询
curl -sS http://127.0.0.1:8787/jobs/<job-id>

# 取文本结果 / 结构化 JSON（Deep Research 含 sources；生图含 images 元数据与本地路径）
curl -sS http://127.0.0.1:8787/jobs/<job-id>/result
curl -sS http://127.0.0.1:8787/jobs/<job-id>/result.json
```

### 4.2 Python 客户端（本手册配套 `examples/relay_client.py`）

```python
from relay_client import ask_relay

# 普通提问
print(ask_relay("用三句话解释什么是 smoke test")["report"])

# Deep Research（默认超时 35 分钟）
res = ask_relay("调研：本地优先的 AI agent 记忆方案有哪些", mode="deep_research")
print(res["report"], res.get("sourceCount"))

# 生图
res = ask_relay("Create a simple blue robot icon on a white background.", mode="create_image")
print(res["images"][0]["path"])
```

要点：`needs_user_input` 是浏览器状态问题不是 API 故障——提示操作者去 relay 浏览器窗口完成登录/验证；轮询间隔 1.5s 足够，别打太密。

### 4.3 JavaScript 客户端

官方 `docs/consumer-integration-guide.md` 里有现成的 `createRelayJob / waitForRelayJob / fetchRelayResultJson` 实现，直接抄那份即可，本手册不重复贴。

---

## 5. 接进 DSH 的两种接法

### 方案 A：低频旁路（推荐，先做这个）

不接进 DSH 的模型循环，而是让 DSH（或你自己）把「需要 GPT 的一问」发给 relay，结果落盘，DSH 读文件继续工作。这正是你设想的「dpsk 可以直接读 GPT 的对话，不用自己手动转移」——靠文件交接实现，稳定且零适配层。

流程：

1. DSH 把问题写成一个 prompt 文件（或直接调 `relay_client.py`）。
2. 调 relay：普通问答用 `normal`，要报告用 `deep_research`，要图用 `create_image`。
3. 把 `result.json` 的 `report`（及 `sources`）保存为 Markdown，例如 `gpt-notes/2026-12-18-<主题>.md`，注明来源会话链接 `conversationUrl`。
4. DSH 读取该文件，作为第二意见 / 研究材料继续任务；分歧点由你或 DSH 标注，不自动采信。

给 DSH 的操作提示词模板：

```text
你有一个本地旁路工具 ChatGPT Web Relay（http://127.0.0.1:8787）。
使用规则：
1. 只在以下情况调用：需要第二意见复核、需要 Deep Research 报告、需要生成图片。
2. 调用前先 GET 检查 relay 是否可用；不可用时报告并停止，不要重试超过 2 次。
3. 用 POST /jobs 建任务，轮询至 completed 后取 /result.json。
4. 把 report 保存到 gpt-notes/ 下并在回复中引用文件路径；GPT 的结论只作参考，与你的判断冲突时并列呈现，不要默默覆盖。
5. 不要通过 relay 发送任何密钥、令牌、密码或私人文件内容。
```

### 方案 B：OpenAI 兼容适配层（想把 GPT 塞进 DSH 模型列表时才做）

DSH 里填 Base URL + 模型名是接不上的，因为 relay 没有 `/v1/chat/completions`。中间必须自己写一层适配器（骨架见 `examples/openai_adapter_skeleton.mjs`），做三件事：

1. **拼 prompt**：把 `messages` 数组拼成一整段文本（system 置顶、历史轮次用角色标记分隔），作为单个 `prompt` 提交。长上下文靠整段重塞，越聊越慢、越容易撞免费额度——这是结构性代价，无法绕过。
2. **等结果**：建任务后轮询到终态（普通问答超时建议 10 分钟，Deep Research 35 分钟）；单任务排队意味着并发请求只能串行，适配层要自己做队列或直接拒绝并发。
3. **伪装响应**：把文本包装成 OpenAI 风格的 `chat.completion` JSON 返回；要「流式」只能等全文回来后分段吐 SSE（假流式）。`tools` / `tool_choice` 无法可靠实现——收到带 tools 的请求应直接报错说明不支持，而不是假装能调。

适配层硬性约束：

- 只绑 `127.0.0.1`，不暴露公网；relay 本身也只绑本地。
- 不把 DSH 侧的 API Key 等凭据转发进 prompt。
- 明确标注这条链路的模型名（如 `gpt-web-relay`），避免和真实 API 模型混淆。
- 预期管理：它进不了 DSH 的 agent 工具循环，只能当纯聊天模型；日常主力仍建议用 DeepSeek API。

先跑通方案 A 再考虑 B。B 的维护成本（ChatGPT 改版导致 selector 失效、会话漂移、限额）是持续性的。

---

## 6. 常用 Prompt 模板

**第二意见复核**（把 DSH 的结论贴给 GPT 挑刺）：

```text
下面是一个结论和它的依据。请你只做复核：指出其中事实错误、逻辑跳跃和遗漏的反例，按严重程度排序；没有问题就明确说没有。不要改写结论。


……

……
```

**Deep Research**（mode 用 `deep_research`）：

```text
Use Deep Research to investigate: <主题>。
要求：给出结论先行的一页摘要、关键事实及来源、以及仍不确定的部分。用中文回答。
```

**生图**（mode 用 `create_image`）：

```text
Create <主体>，风格：<风格>，背景：<背景>，构图：<构图>。不要出现文字。
```

**续问当前会话**（`--conversation current`）：适合「把刚才的报告改成表格」「再举两个例子」这类依赖网页当前上下文的追问；独立任务一律用新会话，避免上下文串扰。

---

## 7. 配置速查

复制 `.env.example` 为 `.env` 后可调（常用项）：

| 变量 | 作用 | 默认 |
| --- | --- | --- |
| `CHATGPT_RELAY_PORT` | 本地端口 | `8787` |
| `CHATGPT_RELAY_PROFILE` | 默认 profile | `default` |
| `CHATGPT_RELAY_EXTENSION_BROWSER` | `edge` / `chrome` | `edge` |
| `CHATGPT_RELAY_WINDOWS_EDGE` | Edge 路径兜底（WSL 用 `/mnt/c/...`，原生 Windows 用 `C:\...`） | 自动发现 |
| `CHATGPT_RELAY_WINDOWS_CHROME` | Chrome 路径兜底 | 自动发现 |
| `CHATGPT_RELAY_WINDOWS_BROWSER_PROFILES` | profile 根目录 | `%LOCALAPPDATA%\chatgpt-web-relay\browser-profiles` |
| `CHATGPT_RELAY_WINDOWS_EXTENSION_DIR` | 扩展副本目录 | `%LOCALAPPDATA%\chatgpt-web-relay\extension` |
| `CHATGPT_RELAY_RESPONSE_TIMEOUT_MS` | 单任务响应超时 | `180000` |
| `CHATGPT_RELAY_URL` | ChatGPT 入口 URL | `https://chatgpt.com/` |

---

## 8. 排障速查

先跑 `npm run relay:doctor -- --port 8787`，按状态处理：

| 状态 | 含义与处理 |
| --- | --- |
| `worker_ready` | 健康：标签页开着、扩展已加载、worker 已连接 |
| `browser_not_found` | 装 Edge/Chrome，或设 `CHATGPT_RELAY_WINDOWS_EDGE` / `_CHROME` |
| `chatgpt_logged_out` | 在 relay 打开的浏览器窗口里登录 ChatGPT |
| `chatgpt_verification_required` | 在窗口里完成真人验证（relay 不绕过验证） |
| `extension_not_loaded` | 重跑 `npm run relay:start -- --port 8787`（启动器用 `--load-extension`，无需手动装扩展） |
| `extension_outdated` | 关闭 relay profile 里的旧 ChatGPT 标签页后重启 |
| `server_down` | 先 `relay:start` |
| Deep Research 不启动 | 确认账号在真实网页能用 Deep Research，且 `+` 菜单里有 `Deep research`；`Web search` 不是替代 |
| 生图任务失败 | 抓取依赖当前页面 DOM 与图片 URL 可达性；失败时任务直接报错，不返回残缺元数据 |
| 任务 `needs_user_input` | 去浏览器窗口处理登录/验证，再重新提交 |
| 控件找不到类失败 | ChatGPT 改版导致 selector 失效的概率高；重启 relay 复查，仍不行看 `extension/` 里的选择器并对照上游更新 |

---

## 9. 维护你的 fork

```bash
# 首次：加上游远程
git remote add upstream https://github.com/ShanedevPro/chatgpt-web-relay.git

# 同步上游更新
git fetch upstream
git merge upstream/main # 或 rebase；有冲突先看 extension/ 的 selector 变化
git push origin main

# 跑离线测试（Node 内置 runner，不联网）
npm test
```

项目成熟度提示：上游目前提交数少、star 少（2026-12 核查时 4 star、2 个 commit，2026 年 5 月建仓），属于很新的小项目。ChatGPT 网页一改版，`extension/` 里的抓取逻辑就可能失效——这是这类工具的固有维护面，fork 的价值正在于你能自己修。

---

## 10. 安全清单

- [] relay 与适配层都只绑 `127.0.0.1`，不做端口转发、不暴露公网
- [] 专用浏览器 profile，不用日常个人 profile；一个账号一个 profile
- [] 不通过 jobs 发送密码、Cookie、Token、API Key 或私人文件
- [] 先用非主力 ChatGPT 账号试跑，确认风控与限额表现再决定是否长期用
- [] 不提交 `.local/`、浏览器 profile、日志、生成结果到任何仓库
- [] 免费额度与条款风险心里有数：这条链路适合低频旁路，不适合当生产主力

---

## 附录：版本与来源

- 上游：ShanedevPro/chatgpt-web-relay，MIT，版本 `0.1.0`（package.json），快照 commit `6ef6b139e2eed995691e056a74ee51cd8ed0c94b`
- 官方文档：`docs/consumer-integration-guide.md`、`docs/setup-windows.md`、`docs/troubleshooting.md`、`SECURITY.md`、`PRIVACY.md`
- 本手册与 `examples/` 为 fork 侧新增内容（2026-12-18），与上游源码一并打包存档；接口细节如与上游新版本冲突，以上游 docs 为准
