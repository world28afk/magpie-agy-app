# @world28afk/agy-app

`@world28afk/agy-app` 是 [Magpie](https://github.com/yetone/magpie) 的模型提供方插件。它直接启动并复用 **Antigravity App 官方的 language server**（`resources/bin/language_server.exe`），在本机提供 OpenAI / Anthropic / Gemini 三面 HTTP 网关，将请求转换为 Connect RPC 发往 Google，并从 App 自己的 RPC 读取实时模型目录与账号额度。

- **包名**：`@world28afk/agy-app`（Provider ID 保持为 `agy-app`）
- **仓库**：`github:world28afk/magpie-agy-app`
- **前置条件**：本机已安装 [Antigravity App](https://antigravity.google/download/)（已验证 `2.40.0`）并在 App 内完成一次 Google 登录
- **不需要**：`agy` CLI、ACP、终端自动化或额外 OAuth 登录流程
- **插件定位**：独立 Magpie provider 插件，不注册网关中间件

```text
客户端
  │  OpenAI /v1/chat/completions | Anthropic /v1/messages | Gemini /v1beta/...
  ▼
Magpie 网关 (127.0.0.1:3425)
  ▼
agy-app 本地网关 (127.0.0.1:<ephemeral>)
  │  Connect RPC + Connect-Protocol-Version: 1 + x-antigravity-csrf-token
  ▼
Antigravity language_server (App 官方二进制)
  │  复用 App 的 OAuth 凭据、UA、installation_id 与重试逻辑
  ▼
daily-cloudcode-pa.googleapis.com
```

---

## 一、适用平台

插件本身是纯 ES Module（零第三方运行时依赖），跨平台差异集中在 **Antigravity 安装路径查找** 和 **只读账号邮箱获取（`signin.mjs`）** 两处。

| 平台 | `language_server` 查找路径 | 账号邮箱读取方式 | 状态 |
| --- | --- | --- | --- |
| **Windows** | `%LOCALAPPDATA%\Programs\antigravity`、`%LOCALAPPDATA%\Programs\Antigravity`、`%ProgramFiles%\Antigravity` 下的 `resources\bin\language_server.exe` | PowerShell 调用 `advapi32.dll` `CredReadW` 只读读取凭据管理器中的 `gemini:antigravity` | **已完整验证** |
| **macOS** | `/Applications/Antigravity.app/Contents/resources/bin/language_server` | `/usr/bin/security find-generic-password -s gemini -a antigravity -w` | 已实现，未在本机实测 |
| **Linux** | `/opt/Antigravity/resources/bin/language_server`、`/usr/share/antigravity/resources/bin/language_server` | 读取 `~/.gemini/antigravity-cli/antigravity-oauth-token` | 已实现，未在本机实测 |

说明：

- 任意平台均可通过 `AGY_APP_LS_PATH` 显式指定可执行文件路径，绕过默认目录扫描。
- `signin.mjs` **只读** `id_token_email` 与过期时间用于在 Magpie Providers 页展示账号名；插件不保存、不写入、不刷新、不转发 Google OAuth 令牌，实际鉴权与续期完全由 `language_server` 自身完成。
- 进程回收在 Windows 上通过 `taskkill /T /F /PID <pid>` 清理子进程树；macOS / Linux 使用 `SIGKILL`。
- 宿主环境要求：`magpie >= 0.1.4246`（见 `package.json` 的 `engines.magpie`）。

---

## 二、使用方法

### 1. 安装并登录 Antigravity App

下载并安装 [Antigravity App](https://antigravity.google/download/)，打开后用 Google 账号登录一次。登录后可关闭 App 窗口，插件会按需自行拉起它的 `language_server`。

Windows 检查二进制是否存在：

```powershell
Test-Path "$env:LOCALAPPDATA\Programs\antigravity\resources\bin\language_server.exe"
```

### 2. 安装插件

```powershell
# 从 GitHub 安装
magpie plugin add github:world28afk/magpie-agy-app

# 或在本地源码目录安装
magpie plugin add .
```

确认加载成功：

```powershell
magpie plugin list
```

列表中出现 `agy-app (Antigravity App (local), … models)` 即表示生效。模型数量随账号权限与服务端发布实时变化。

### 3. 绑定登录态

```powershell
# 交互式：选择「Use this computer's Antigravity sign-in」
magpie plugin login agy-app

# 或非交互式
"y`n1`n" | magpie plugin login agy-app --no-open
```

该步骤不创建新授权，只执行两件事：

1. 调用 `GetAuthStatus` 确认 `hasValidAuth === true` 或 `hasAuthToken === true`。
2. 只读读取系统凭据中的 `id_token_email`，作为 Magpie Providers 页的账号标识（`accountId` / `metadata.email`）。

### 4. 调用模型与思考等级

在 Magpie Providers 页选中或写入路由组：

```text
agy-app/gemini-4-hydrogen
agy-app/gemini-4-neon
agy-app/claude-opus-5-5
```

服务端按思考等级返回多个 ID（如 `-low` / `-medium` / `-high` / `-xhigh`），插件启动后会按基础 ID 合并为单个模型 + `variants`：

```text
agy-app/gemini-4-hydrogen   variants: low / medium / high / xhigh
agy-app/claude-opus-5-5     variants: low / medium / high
```

思考等级解析优先级：

| 优先级 | 来源 | 映射规则 |
| --- | --- | --- |
| 1 | `x-magpie-effort` 请求头 | Magpie 路由 / 会话传入的等级 |
| 2 | `reasoning_effort` / `reasoning.effort` / `thinking_level` / `thinkingLevel` | OpenAI 及通用请求体字段 |
| 3 | `thinking.budget_tokens` | Anthropic 风格：`<=2048`→`low`，`<=8192`→`medium`，`<=24576`→`high`，其余→`xhigh` |
| 4 | 模型 ID 后缀 | 兼容旧写法，例如 `agy-app/gemini-4-hydrogen-xhigh` |
| 5 | 默认值 | 若模型有 `high` 选 `high`，否则取最高可用档位 |

### 5. 查看与刷新额度

```powershell
magpie quota agy-app --json
magpie quota refresh agy-app --json
```

- 额度数据来自 App 用量面板同款 RPC：`RetrieveUserQuotaSummary`（窗口）+ `GetUserStatus`（套餐名与邮箱）。
- 按池输出两类窗口（`Gemini` 与 `Claude & GPT`），每个池包含 `5 hours` 与 `7 days`；`until` 取所有 `weekly` 窗口中最晚的 `resetTime`。
- 池级窗口只带 `pool`、不带 `family`，Magpie 会将它们绘制在模型行之上并替代模型行显示；带 `pool` + `family` 的模型级窗口仍同步上报，用于路由对齐。
- 插件声明 `usageCmdOnly: true`：Magpie 每 10 分钟的自动读取在 LS 未运行时直接返回 `{ notRead: true }`，不会为了查额度额外拉起进程；只有手动刷新或执行 `magpie quota refresh` 才会启动 LS。

### 6. 直接访问本地 HTTP 网关

本地网关默认监听随机端口（`127.0.0.1:0`，可在 Magpie 日志的 `agy-app: gateway on http://127.0.0.1:<port>` 中查看），也可通过 `AGY_APP_PORT` 固定。

```powershell
# 状态与模型列表
curl http://127.0.0.1:<port>/health
curl http://127.0.0.1:<port>/v1/models

# OpenAI 流式
curl http://127.0.0.1:<port>/v1/chat/completions `
  -H "Content-Type: application/json" `
  -d '{"model":"gemini-4-hydrogen","stream":true,"messages":[{"role":"user","content":"hi"}]}'

# Anthropic 一次性（含真实 usage）
curl http://127.0.0.1:<port>/v1/messages `
  -H "Content-Type: application/json" `
  -d '{"model":"gemini-4-hydrogen","max_tokens":64,"messages":[{"role":"user","content":"hi"}]}'
```

| 路由 | 兼容方言 | 说明 |
| --- | --- | --- |
| `GET /`、`GET /health` | — | 返回 `languageServer`、`port`、`ideVersion`、模型数 |
| `GET /v1/models`、`GET /models` | OpenAI | 返回实时合并后的模型表与 `reasoning_levels` |
| `POST /v1/chat/completions`、`POST /chat/completions` | OpenAI | 支持 `stream`、`tools`、`reasoning_effort`、图片 |
| `POST /v1/messages`、`POST /messages` | Anthropic | 支持 `stream`、`tools`、`system`、图片 |
| `POST /v1/messages/count_tokens` | Anthropic | 本地字符估算（LS 无 tokenizer 端点） |
| `POST /v1beta/models/{model}:generateContent` | Gemini | 一次性生成（含 `usageMetadata`） |
| `POST /v1beta/models/{model}:streamGenerateContent` | Gemini | 流式生成 |
| `POST /v1beta/models/generateContent:countTokens` | Gemini | 本地字符估算 |

### 7. 环境变量

以下为代码实际读取的全部环境变量：

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `AGY_APP_LS_PATH` | 自动探测安装目录 | 显式指定 `language_server` 可执行文件路径 |
| `AGY_APP_IDE_VERSION` | 从 `resources/app.asar` 读取（兜底 `2.40.0`） | 覆盖 `--override_ide_version` |
| `AGY_APP_DATA_DIR` | `antigravity` | 覆盖 `--app_data_dir`（**必须为相对目录名**） |
| `AGY_APP_PORT` | `0`（随机端口） | 固定本地 HTTP 网关端口 |
| `AGY_APP_STATE_DIR` | `~/.cache/magpie-agy-app` | 单实例锁文件 `language-server.json` 目录 |

### 8. 自检与回归脚本

```powershell
node tools\filter.mjs      # 工具协议分块、裸 JSON、漏开标签、超大参数与防误判断言
node tools\tool-calls.mjs  # 假 LS 回放漏标签长写入，校验 OpenAI / Anthropic / Gemini 三面
node tools\history-limit.mjs # 长历史折叠（>256 条）、边界 256 条与超限错误映射为 400
node tools\effort.mjs      # 14 项断言：等级映射、默认 high、旧后缀兼容、无等级模型
node tools\fences.mjs      # 真实 LS：普通 Markdown 代码块不被过滤器吞掉
node tools\translate.mjs   # 真实 LS：三面转译、工具调用、无协议泄漏、历史回放、usage
node tools\quota.mjs       # 真实 LS：预览账号名、额度窗口与重置时间
node tools\smoke.mjs       # 真实 LS 端到端冒烟（全部通过输出 SMOKE OK）
```

前三个脚本离线运行，后四个会启动或附着到本机 `language_server`。

---

## 三、项目原理

### 1. 上游身份复用：直接驱动官方二进制与启动参数

插件不重新实现 Google 上游协议，而是按照 Antigravity App `resources/app.asar` 中 `dist/lsDefaults.js` 与 `dist/languageServer.js` 的原始参数拉起官方 `language_server`：

```text
--standalone
--override_ide_name        antigravity
--subclient_type           hub
--override_ide_version     <运行时读取 app.asar 的 package.json，兜底 2.40.0>
--override_user_agent_name antigravity
--https_server_port        0
--http_server_port         0
--csrf_token               <32 hex>      （同时写入 ANTIGRAVITY_SERVER_CSRF_TOKEN）
--app_data_dir             antigravity   （相对名；传绝对路径会直接退出）
--api_server_url           https://generativelanguage.googleapis.com
--cloud_code_endpoint      https://daily-cloudcode-pa.googleapis.com
--enable_sidecars
```

上游看到的 User-Agent、IDE 版本、`subclient_type`、`installation_id`（与 App 共享 `~/.gemini/antigravity/installation_id`）、OAuth 令牌续期以及内部退避策略均由 App 二进制自身产生。

> 注意：`--app_data_dir` 传入绝对路径时，`language_server` 会报错 `main.go:374 Language server failed - must not be absolute` 并直接退出。

### 2. 本地传输协议：Connect RPC

所有调用统一走 `exa.language_server_pb.LanguageServerService/<Method>`，携带请求头 `Connect-Protocol-Version: 1` 与 `x-antigravity-csrf-token`（二进制 `interceptor.extractCSRFToken` 同时接受 `x-codeium-csrf-token`）。

| RPC 方法 | Content-Type | 用途 |
| --- | --- | --- |
| `StreamModelResponse` | `application/connect+json`（5 字节 envelope） | 流式生成，推送 `deltaText` / `deltaThinking` / `stopReason` |
| `GetModelResponse` | `application/json` | 一次性生成，**唯一返回真实 `usage` 的接口** |
| `GetAvailableModels` | `application/json` | 实时获取账号模型表、`thinkingLevel`、上下文/输出上限与 `apiProvider` |
| `RetrieveUserQuotaSummary` | `application/json` | 额度池与窗口（`5h` / `weekly`、`remainingFraction`、`resetTime`） |
| `GetUserStatus` | `application/json` | 套餐信息 `userTier` 与账号 `email` |
| `GetAuthStatus` | `application/json` | 登录态校验与健康探活 |

核心请求字段：

- `model`：`MODEL_PLACEHOLDER_*`（或 `MODEL_GOOGLE_GEMINI_*`）
- `thinkingLevel`：`1`（low）、`2`（medium）、`3`（high）、`5`（xhigh / max）；服务端广告值 `100` 实际发送会被拒绝，`models.mjs` 会自动映射为 `5`
- `prompt` / `messages[]` / `media[]`：`media` 与 `messages` 互斥；带图请求自动降级为单条 `prompt` + `media` 并在文本中标注 `User:` / `Assistant:` 角色
- `messages[]` 条数上限：`language_server` 的 `sanitizeGetModelResponseMessages` 会在入口检查 `len(messages) > 256`，超过即返回 `resource_exhausted: messages exceeds maximum of 256 items`。Antigravity App 自身的长对话由 cascade 的上下文压缩（compaction）处理，不会把无限增长的原始轮次直接送进这个数组；`agy-app` 因此在本地对超长历史做折叠（见下文）
- `conversationId`：用于 Google 隐式前缀缓存作用域
- `tools` / `tool_choice`：`StreamModelResponse` 明确拒绝（`tools and tool_choice are not supported by StreamModelResponse`）；`GetModelResponse` 的协议描述符虽然包含原生 `tools` / `tool_calls` / `tool_call_id` 字段，但流式路径仍统一使用文本工具协议

### 3. 三面转译与统一 IR

参考 [QuantumNous/new-api](https://github.com/QuantumNous/new-api) 的分层结构，不维护协议两两互转矩阵，而是统一经过 `translate.mjs` 的中间表示：

```text
OpenAI /v1/chat/completions          ─┐
Anthropic /v1/messages               ─┼─► IR { system, messages[parts], tools, toolChoice } ─► LS 请求
Gemini /v1beta/...:generateContent   ─┘                  ▲                                      │
                                                         └──── { text, calls, thinking, usage } ◄┘
```

- IR 的 `part` 仅四种：`text`、`image`、`tool_call`、`tool_result`，相邻同角色消息自动合并。
- 历史回放时，`tool_call` 渲染为 `<tool_call>{"name":…,"arguments":…}</tool_call>`，`tool_result` 渲染为 `<tool_result id="…">…</tool_result>`，与系统提示词中声明的协议完全一致。

### 4. 工具调用协议与流式过滤（含漏标签长写入修复）

因为 `StreamModelResponse` 不支持原生 `tools` 字段，请求声明了工具时，插件会在 `systemPrompt` 中注入 `<tool_call>{...}</tool_call>` 文本协议，并在响应侧用 `createStreamFilter()` / `parseAssistantText()` 把协议文本还原为原生 `tool_calls` / `tool_use` / `functionCall`：

1. **多种形态兼容**：识别标准 `<tool_call>…</tool_call>`、```` ```tool_call … ``` ```` 围栏，以及模型漏写开标签时位于回复开头的裸 JSON 对象/数组（包括连续多个调用与夹杂的 `</tool_call>` 闭合标签和空白）。
2. **声明名白名单防误判**：传入本次请求声明的 `toolNames`，裸 JSON 只有工具名命中白名单时才作为调用消费；普通 JSON 回答、未知工具名和普通 Markdown 代码块原样透传。
3. **字符串感知的增量括号扫描**：逐字符追踪引号与转义符，文件内容里的 `{`、`}`、`"` 不会提前闭合 JSON；只有整段对象/数组闭合且解析通过才会提交调用，否则原样放回正文。
4. **大文件参数缓冲**：流式调用缓冲上限为 `8 * 1024 * 1024` 字符（`MAX_CALL_CHARS`），移除了旧版 16 KB 提前放行逻辑，避免长文件 `write` 调用在半途泄漏成正文。
5. **纯工具轮空白抑制**：仅包含空白的文本块会暂存到 `pendingSpace`，若整轮最终只产生工具调用则丢弃，避免在客户端记录里产生多余空行。
6. **不做未声明的过滤**：未声明 `tools` 时过滤器直接透传；历史 `<reasoning>` 文本协议已移除，思考内容仅透传上游原生 `deltaThinking` / `thinking`。

### 5. 模型发现、合并与重名消歧

- 首次请求或 `provider.models` 调用 `GetAvailableModels` 获取实时目录；失败时回退到内置快照 `FALLBACK_RAW`（基于 Antigravity `2.40.0` 采集，28 条原始项合并为 16 个模型）。
- 实时目录按 `-low|-medium|-high|-xhigh|-max` 合并为同一模型的 `variants`。
- 单 ID 模型（如 `gemini-3-flash`）若带有效 `thinkingLevel`，则固定 placeholder 并通过请求体 `thinkingLevel` 切换档位。
- 多个不同 ID 共享相同显示名时（如 `gemini-4-hydrogen` 与 `gemini-4-hydrogen-tiered`），按 ID 公共前缀提取差异段追加括注，避免 UI 重名。

### 6. 长历史折叠（256 条消息 RPC 上限）

`translate.mjs` 导出 `MAX_LS_MESSAGE_ITEMS = 256` 与 `compactLinesForRequest()`：

- `renderForLs()` 先把 IR 渲染成 `User:` / `Assistant:` 行，再在无媒体路径映射为 `messages[]`。
- 行数 `<= 256` 时原样发送，不做任何改动。
- 行数 `> 256` 时保留最近 `255` 行原样，将更早的行按 `who: text` 拼成一份 transcript；若保留段首行是 `user`，直接并入该条 `user` 消息；若首行是 `assistant`，则在前面补一条 `user` 摘要消息，总数正好为 `256`。
- 折叠保留完整旧内容（包括 `<tool_call>`、`<tool_result>` 标记与文件路径），只减少消息项数，不静默截断早期上下文；因此 OpenCode 这类包含大量工具轮次的长会话仍能继续工作。

### 7. 前缀缓存与思考透传

- `conversationId` 优先取客户端请求头 `x-conversation-id` / `x-magpie-session` / `x-client-request-id`，否则计算 `sha256(system + "\0" + 首个 user 文本)` 前 24 位 hex，保证同一对话前缀稳定、跨宿主重启不变。
- 上游接口不回传 `cached_tokens`，因此响应里的 `cache_read_input_tokens` / `cached_tokens` 固定为 `0`——这表示上游未上报计数，而非未命中缓存。
- 思考链仅做透传：上游给 `deltaThinking` / `thinking` 就输出 `reasoning_content` / `thinking`；不伪造或补写思考内容。实测官方 App 客户端的 `StreamAgentStateUpdates` 在本机也只下发不透明的 `thinkingSignature`，无明文 `rawThinking`。

### 8. 为什么不走 Agent (cascade) 通道

插件曾实测驱动 `StartCascade` → `SendUserCascadeMessage` → `StreamAgentStateUpdates`，但确认该通道无法承载外部客户端的工具循环：

- `items[]` 仅接受 `text` 字段，其余 17 个工具结果候选字段均被 protojson 忽略。
- `SendActionToChatPanel` 返回 `deprecated and unimplemented`。
- `HandleCascadeUserInteraction` 只用于审批/问答回执（返回 `input not registered for step 0`）。
- 服务中不存在将外部工具结果写回指定步骤的 RPC。

因此 provider 工具轮继续走 `StreamModelResponse` / `GetModelResponse` + 文本协议过滤，保证工具始终由调用方在本地权限边界内执行。

### 9. 逆向与字段确认方式（可复现）

1. 解析 `resources/app.asar`（16 字节头，偏移 `12` 为 JSON 头长度），提取 `dist/lsDefaults.js`、`dist/languageServer.js`、`package.json`。
2. 在 `language_server.exe` 中扫描 `exa.language_server_pb.LanguageServerService/<Method>` 获取方法清单。
3. 从 LS 内置前端 `/main.js` 的 `Bd("<base64>")` 解出 `FileDescriptorProto`（`cortex.proto`）。
4. 通过二进制字符串确认 `x-antigravity-csrf-token` / `x-codeium-csrf-token`。
5. 向本地 RPC 发送探测 JSON，利用 protojson 的字段类型报错逐项验证请求/响应字段。

---

## 四、反代稳定性

本节记录插件在实际反代（Magpie → `agy-app` → `language_server`）下的容错机制、错误映射与已知边界。

### 1. 已实现的稳定性机制

- **单实例共享与自动重连**：`language_server` 状态写入 `~/.cache/magpie-agy-app/language-server.json`（`{ pid, port, csrf, ideVersion }`）。Magpie 重启插件宿主时，新宿主先发 `GetAuthStatus`（8 秒超时）验证存活并直接附着，避免双进程争抢同一份 SQLite / 登录态；每次请求前 `ensure()` 再做一次健康检查（6 秒超时），无响应时自动 `reload()` 拉起新实例。
- **长历史自动折叠**：超过 `language_server` 的 `256` 条消息硬上限时，`compactLinesForRequest()` 将较早轮次折叠为一条完整 transcript 消息并保留最近 `255` 条原始轮次，保证发往 LS 的请求始终 `<= 256` 项，避免因会话变长触发超限错误和整条重试链。
- **首字节前延后发送 SSE 头**：流式请求在拿到第一段实际正文、思考或工具调用之前不调用 `openSse(res)`。若整轮为空或被过滤，客户端收到的是明确 HTTP 错误状态码（`422`）而非看似成功却无内容的 `200 text/event-stream`。
- **空响应返回 422 而非 5xx**：被内容策略丢弃或异常终止且零输出的回合统一返回 `status: 422, code: "content_filtered"`，防止 Magpie 把它当作临时故障（5xx）陷入无止境重试。
- **Connect 错误状态精准映射（`connect.mjs`）**：
  - `unauthenticated` → `401`
  - `permission_denied` → `403`
  - `resource_exhausted` → `429`
  - `unavailable` → `503`
  - `deadline_exceeded` → `504`
  - `unimplemented` → `501`
  - `invalid_argument` → `400`
  - 针对 Google 将真实原因包在 `invalid_argument` 内的情况，再按消息匹配 `RESOURCE_EXHAUSTED` / `code 429` / `quota` / `rate limit` → `429`，`code 503` / `no capacity` / `UNAVAILABLE` → `503`，`not signed in` / `unauthenticated` / `has_auth_token` → `401`。
  - `language_server` 的本地请求校验错误也会用 `resource_exhausted` 返回；`messages` / `media` / `tools exceeds maximum of N items`、`messages cannot be combined with prompt or media` 这类确定性输入错误改判为 `invalid_request`（`400`），不返回 `429`，避免上层把永远无法成功的请求当成限流反复重试。
- **分段超时控制**：
  - `language_server` 启动端口探测：`90s`
  - 存活探测：`8s`（附着）/ `6s`（请求前检查）
  - `GetAuthStatus` 登录校验：`30s`
  - `GetAvailableModels` / `RetrieveUserQuotaSummary` / `GetUserStatus`：`60s`
  - `unary` 默认：`180s`
  - `GetModelResponse` / `StreamModelResponse`：`900s`（15 分钟）
- **并发与动态端口**：`package.json` 声明 `magpie.maxConcurrency: 8`；本地网关默认监听 `127.0.0.1:0`，多宿主重启切换时不会因固定端口冲突导致插件加载失败。
- **目录失败兜底**：`GetAvailableModels` 失败时不中断请求，自动回退到内置 `FALLBACK_RAW` 模型表；图标使用 `assets/antigravity.svg` 的 `data:image/svg+xml;base64,...` URI（避免 Magpie 的 `iconOf()` 丢弃裸图标名）。

### 2. 实测异常模式与已知限制

| 现象 / 边界 | 实际原因 | 当前处理与影响 |
| --- | --- | --- |
| 历史消息超过 256 条 | `language_server` 的 `sanitizeGetModelResponseMessages` 在入口按数组长度硬校验 `> 256`，本地直接返回 `resource_exhausted`；Antigravity 官方 App 通过 cascade compaction 避免该输入形态 | 插件在 `renderForLs()` 中折叠较早轮次，发往 LS 的 `messages[]` 始终 `<= 256`；实测 281 条 OpenAI 历史折叠为 255 条并收到正常回复。若上游仍返回同类本地校验错误，映射为 `400 invalid_request`，不产生 `429` 重试风暴 |
| 长上下文偶发空回复（日志见 `stop=STOP_REASON_IMPROPER_FORMAT sawText=0`） | 实测在 140+ 消息、`MODEL_PLACEHOLDER_M532`（`gemini-4-neon`）上可连续出现，单次耗时约 `19–31s` | 插件记录详细日志并返回 `422`；**流式路径当前不会自动重试**（单次直透），避免在被过滤请求上重复等待 40–90s |
| `stop=STOP_REASON_CONTENT_FILTER` | Antigravity 服务端内容策略直接丢弃整轮；实测同一请求在该账号多模型上表现一致 | 立即返回 `422`（`code: "content_filtered"`），不重试 |
| 流已发出首字节后出错 | HTTP 响应头已锁定为 `200 text/event-stream` | OpenAI / Anthropic / Gemini 分别下发协议内 `error` 事件并结束流（OpenAI 追加 `[DONE]`），日志记录 `agy-app: stream failed` |
| 流式响应无真实 `usage` | `StreamModelResponse` 上游不返回 token 统计 | 用字符权重 `estimateTokens()` 估算（中文 1、ASCII 0.27）；需要精确 `usage` 须走非流式 |
| `cache_read_input_tokens` 恒为 `0` | 上游 RPC 不回传 `cached_tokens` | 只能通过首字延迟观察前缀缓存效果 |
| 夹在自然语言中间的裸工具 JSON | 流式解析只识别开头处的裸 JSON 与显式 `<tool_call>` / ```` ```tool_call ```` 块 | 避免把正文中的代码或示例 JSON 误吃掉；正文中间缺少标签的伪调用按普通文本透传 |
| 客户端断开取消 | `server.mjs` 当前传给 `turn()` 的 `signal` 为 `undefined` | 尚未把 `req`/`res` `close` 事件透传至上游 `AbortController`，客户端提前断开时上游流可能继续跑完直到超时 |
| 本插件自身无 SSE 注释保活 | `agy-app` 在拿到首字节前不发响应头 | 若上游长推理期间前层代理/客户端有短首字超时，需要由外层网关（如 Magpie 本身的 `: keepalive` 注释保活）维持连接 |
| 单 LS 进程共享 | 整机只有一个 `language_server` 承载全部并发请求 | 若该进程崩溃或卡死，在途请求会失败；下一次请求通过健康检查自动重建并恢复 |
| 宿主重启触发重附着 | Magpie 修改本地插件目录文件会重启插件宿主 | 旧的附加进程不会被 `stop()` 误杀；新宿主通过锁文件直接复用现有 `language_server` |
| 带图多轮对话退化 | 上游 `media` 与 `messages` 互斥 | 多轮含图请求会拍平为单条 `prompt` + `media`，缓存命中与多轮角色边界弱于纯文本对话 |
| 订阅到期日缺失 | App RPC 未暴露订阅结束日期 | `until` 使用 7 天额度窗口的 `resetTime` 替代 |

### 3. 故障排查速查

- **日志位置**（Windows）：`%LOCALAPPDATA%\magpie\logs\app.log`，筛选 `agy-app:` 关键词查看模型映射、空回复 `stopReason`、LS 重启与报错状态码。
- **锁文件状态**：检查 `~/.cache/magpie-agy-app/language-server.json`；若进程异常残留导致状态异常，删除该文件后重新发起一次请求即可触发重起。
- **工具调用泄漏回退**：确认 `node tools\filter.mjs` 与 `node tools\tool-calls.mjs` 均通过，并检查 Magpie 是否加载了最新目录（`magpie plugin list`）。

---

## 五、参考项目

| 项目 | 借鉴内容 | 未采用内容 | 原因 |
| --- | --- | --- | --- |
| [magpie-community/plugins › agy-cli](https://github.com/magpie-community/plugins/tree/main/packages/agy-cli) | Magpie provider 钩子骨架（`auth` / `provider` / `usage`）、额度窗口字段语义、`metadata.email` 账号命名、`usageCmdOnly` 约定、Windows 凭据管理器读取思路、429/503 错误归类 | ACP 通道（`agy acp`）、多进程池、工具 MCP 桥接 | ACP 携带第三方 `clientInfo`，且需要额外维护 CLI 与 MCP 桥 |
| [magpie-community/plugins › agy-tui](https://github.com/magpie-community/plugins/tree/main/packages/agy-tui) | 单实例 + 附着进程模型、会话级作用域思路、多进程共享 home 的避坑经验 | ConPTY 终端驱动 | 存在丢字符、并发受限（4）与错误不可观测问题 |
| [yetone/magpie](https://github.com/yetone/magpie) | 插件宿主契约：`auth.usage` 的 `plan` / `until` / `windows[].pool\|family\|span` 规则、`iconOf()` 仅接收 `https://` 或 `data:image` 的约束 | 内置 Antigravity Go 实现 | 本插件改为复用本机官方 `language_server` 进程 |
| [QuantumNous/new-api](https://github.com/QuantumNous/new-api) | 统一中间表示（IR）+ 各方言入/出适配器的分层架构 | 完整服务端管理与计费体系 | 插件只负责单机协议转换 |
| [magpie-community/plugins › registry.json](https://github.com/magpie-community/plugins/blob/main/registry.json) | 插件市场元数据格式 | — | — |
| Antigravity App `2.40.0`（本机） | `app.asar` 启动参数、`language_server` Connect RPC、CSRF 头、字段结构、额度与套餐 RPC | — | 作为本机官方上游通道直接调用 |

---

## 六、目录结构

```text
agy-app/
├─ index.mjs           Magpie provider 入口：auth / usage / icon / provider.models / config
├─ server.mjs          三面本地 HTTP 网关（OpenAI / Anthropic / Gemini）与 SSE 延迟开流
├─ translate.mjs       统一 IR、三方言转换、工具协议注入、裸 JSON 感知流式过滤器
├─ connect.mjs         Connect RPC 客户端（unary / server-stream）与错误状态码映射
├─ ls.mjs              language_server 生命周期、asar 版本提取、单实例锁与健康检查
├─ models.mjs          实时模型拉取、快照兜底、等级合并、重名消歧与 effortOf
├─ signin.mjs          跨平台只读读取 id_token_email（Win / macOS / Linux）
├─ package.json        包元数据（@world28afk/agy-app、maxConcurrency: 8）
├─ assets/
│  └─ antigravity.svg  Providers 页 data URI 图标
└─ tools/
   ├─ filter.mjs       离线单测：工具分块、裸 JSON、漏开标签、超大参数与防误判
   ├─ tool-calls.mjs   离线集成测试：假 LS 回放漏标签长写入，校验三面输出
   ├─ history-limit.mjs 离线测试：超 256 条历史折叠、边界与 400 错误映射
   ├─ effort.mjs       离线单测：思考等级解析、映射与兜底
   ├─ fences.mjs       在线测试：Markdown 代码块不被过滤器误吞
   ├─ translate.mjs    在线测试：三面转译、工具调用、历史回放与 usage
   ├─ quota.mjs        在线测试：额度窗口与账号信息预览
   └─ smoke.mjs        在线端到端冒烟测试
```

---

## 七、许可

MIT。协议细节来自本机 Antigravity App 的静态分析与运行时探测，仓库不包含其任何代码、资源或凭据数据。
