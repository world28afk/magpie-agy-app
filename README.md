# @world28afk/agy-app

`@world28afk/agy-app` 是 Magpie 的模型提供方插件。它通过 **Antigravity App 的语言服务器** 获取模型、发送对话、转发工具调用并显示账号额度。Magpie 中的提供方 ID 保持为 `agy-app`，已有路由和模型选择可以继续使用。

`resources/bin/language_server.exe` 使用 App 的登录状态向 Google 发送请求。插件在本机将 OpenAI、Anthropic 和 Gemini 格式与 Connect RPC 相互转换。

```
客户端 ──► magpie 网关(127.0.0.1:3425) ──► 本插件本地网关(ephemeral)
                                              │  Connect RPC + x-antigravity-csrf-token
                                              ▼
                                   resources/bin/language_server.exe   ← App 自己的二进制
                                              │
                                              ▼
                              daily-cloudcode-pa.googleapis.com      ← App 自己的端点
```

* provider id：`agy-app`
* 模型名：`agy-app/<model>`，例如 `agy-app/gemini-4-hydrogen`、`agy-app/claude-opus-5-5`
* **必须先装 Antigravity App**：<https://antigravity.google/download/>（验证过 2.40.0），
  并在 App 里用 Google 登录一次。本插件跑的就是它装出来的 `resources/bin/language_server.exe`，
  没装 App 就没有可用的通道（不回退到任何别的通道）
* 不需要：`agy` CLI、ACP、终端自动化

---

## 一、使用方式

### 1. 安装 Antigravity App

<https://antigravity.google/download/> — 装完打开一次、用 Google 登录，然后关掉都行（本插件会自己
起它的 language server，不需要 App 窗口开着）。

```powershell
# 装好后应存在这个文件，插件就是跑它
Test-Path "$env:LOCALAPPDATA\Programs\antigravity\resources\bin\language_server.exe"
```

### 2. 装插件

```powershell
# 从 GitHub 安装
magpie plugin add github:world28afk/magpie-agy-app

# 或在本地源码目录中安装
magpie plugin add .
```

运行 `magpie plugin list`，确认列表中有 `agy-app (Antigravity App (local), …)`。模型数量随账号和服务端发布情况变化。

### 3. 登录

```powershell
magpie plugin login agy-app
# 选「Use this computer's Antigravity sign-in」——没有任何要输入的东西
```

这一步不产生新的 Google 授权：它只是确认 App 的登录可用（`GetAuthStatus` → `hasValidAuth`），
并把系统凭据管理器里 `gemini:antigravity` 的 `id_token_email` 读出来当账号名。
**插件不保存、不转发、不刷新 Google 令牌**，令牌始终由 language server 自己读写。

App 没登录时 authorize 会失败并提示先去 App 里用 Google 登录。

也可以直接敲：

```powershell
"y`n1`n" | magpie plugin login agy-app --no-open
```

### 4. 用模型

在 Magpie 的 Providers 页选择 `agy-app/<model>`，也可以将以下模型 ID 写入路由组。

```
agy-app/gemini-4-hydrogen
agy-app/claude-opus-5-5
```

同一模型的思考等级合并为 variants，与 App 的模型选择器一致。

```
agy-app/gemini-4-hydrogen      variants: low / medium / high / xhigh
agy-app/claude-opus-5-5        variants: low / medium / high
```

等级的来源按优先级：

| 来源 | 说明 |
| --- | --- |
| `x-magpie-effort` 请求头 | Magpie 路由/会话里的 effort |
| `reasoning_effort` | OpenAI 风格 |
| `thinking.budget_tokens` | Anthropic 风格，<2k low、<8k medium、<24k high，再多 xhigh |
| id 后缀 | `agy-app/gemini-4-hydrogen-xhigh` 这类旧写法仍然可用 |

都没说时用 `high`（Antigravity 自己的默认）；模型没有这一档时取最接近的。

### 5. 思考（只在服务端给的时候转发）

不做任何思考链的模拟：`StreamModelResponse` 的 `deltaThinking`、`GetModelResponse` 的 `thinking`
有就原样转成 `reasoning_content` / `thinking` 块，没有就不给。

实测（含逆向，证据在「原理」一节）：Antigravity 官方客户端在这台机器上同样看不到思考内容 ——
Agent 流的 `plannerResponse` 只给 `thinkingSignature`，没有 `thinking` / `rawThinking` /
`thinkingDuration`，看起来是官方的防蒸馏处理。所以本插件不追求“补出”思考。
### 6. 直接用本地网关

插件启动后也可以直接访问其本地 HTTP 网关。

```powershell
# 端口：AGY_APP_PORT，默认 0（随机），启动日志里有
curl http://127.0.0.1:<port>/v1/models
curl http://127.0.0.1:<port>/v1/chat/completions -H "Content-Type: application/json" `
  -d '{"model":"gemini-4-hydrogen","stream":true,"messages":[{"role":"user","content":"hi"}]}'
curl http://127.0.0.1:<port>/v1/messages -H "Content-Type: application/json" `
  -d '{"model":"gemini-4-hydrogen","max_tokens":64,"messages":[{"role":"user","content":"hi"}]}'
```

| 路由 | 说明 |
| --- | --- |
| `GET /` `GET /health` | 状态：LS 是否在跑、端口、ideVersion、模型数 |
| `GET /v1/models` | 合并后的模型表（含 variants） |
| `POST /v1/chat/completions` | OpenAI 兼容，支持 `stream`、`tools`、`reasoning_effort` |
| `POST /v1/messages` | Anthropic 兼容，支持 `stream`、`tools`、`system`、图片 |
| `POST /v1/messages/count_tokens` | 估算（LS 无 tokenizer 端点） |
| `POST /v1beta/models/{model}:generateContent` | Gemini 兼容，含 `streamGenerateContent` |

### 7. 额度

Providers 页直接读 App 用量面板所用的那个 RPC：

```
plan  = "Google AI Pro"                              ← 标题只显示套餐名
until = "2026-12-21T03:12:34Z"                       ← 额度页的有效期字段
windows:
  Gemini         · 5 hours  / 7 days                  ← 一个池一行，两个窗口都在行内
  Claude & GPT   · 5 hours  / 7 days
```

* 池级窗口带 `pool`、不带 `family`，magpie 就把它们画在模型行之上、替掉模型行
  （它内置 Antigravity provider 的做法）；模型行仍然发（带 `pool`+`family`），供路由对齐。
* `plan` 只放套餐名；日期走 `until`，只出现在额度页。
* `until` 取所有 7 天窗口里最晚的 `resetTime` —— App 不暴露订阅到期日。
* `usageCmdOnly: true`：magpie 自己每 10 分钟那次自动读，LS 没在跑时直接 `{ notRead: true }`，
  不会为读额度去拉进程；手点 Refresh / `magpie quota refresh agy-app` 才会启动。

```powershell
magpie quota agy-app --json
magpie quota refresh agy-app --json
```

### 8. 环境变量

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `AGY_APP_LS_PATH` | App 安装目录 | 指定 `language_server` 可执行文件 |
| `AGY_APP_IDE_VERSION` | 读 asar | 覆盖 `--override_ide_version` |
| `AGY_APP_DATA_DIR` | `antigravity` | `--app_data_dir`（**必须是相对名**） |
| `AGY_APP_PORT` | `0`（随机） | 本地网关端口 |
| `AGY_APP_GEMINI_DIR` | `~/.gemini` | 传 `--gemini_dir` |
| `AGY_APP_STATE_DIR` | `~/.cache/magpie-agy-app` | 单实例锁文件目录 |

### 9. 自检

```powershell
node tools\smoke.mjs    # 起 LS → 列模型 → OpenAI 流 → Anthropic 流 → 一次性(带 usage) → 工具 → 额度
node tools\translate.mjs # 16 项断言：三面转译、工具调用、协议文本不泄漏、历史回放
node tools\fences.mjs   # 普通 Markdown 代码块不被工具过滤器吃掉
node tools\filter.mjs   # 工具协议分块、裸 JSON、漏开标签与超大参数
node tools\tool-calls.mjs # 假 LS 回放截图里的漏标签长写入，校验三面工具调用
node tools\effort.mjs   # 14 项断言：等级映射、默认 high、旧 id 后缀、无等级模型
node tools\quota.mjs    # 带上 magpie 之前，先看窗口摊出来是什么样
```

`smoke.mjs` 全绿时输出 `SMOKE OK`。

---

## 二、原理

### 1. 身份：直接跑 App 的二进制，用 App 的 flag

`resources/app.asar` 解出来的 `dist/lsDefaults.js` + `dist/languageServer.js` 给出 App 启动
language server 的完整命令行，插件逐字照搬：

```
--standalone
--override_ide_name        antigravity
--subclient_type           hub
--override_ide_version     2.40.0          ← 运行时从 app.asar 的 package.json 读
--override_user_agent_name antigravity
--https_server_port        <free>
--http_server_port         <free>
--csrf_token               <32 hex>        ← 同时经 ANTIGRAVITY_SERVER_CSRF_TOKEN 交付
--app_data_dir             antigravity     ← 相对名，落在 ~/.gemini/antigravity
--api_server_url           https://generativelanguage.googleapis.com
--cloud_code_endpoint      https://daily-cloudcode-pa.googleapis.com
--enable_sidecars
```

由此上游看到的每一项都是 App 自己的：User-Agent、ide_name/subclient_type、版本、
installation UUID（`~/.gemini/antigravity/installation_id`，与 App 同一个）、project id、
OAuth 令牌与其续期、429/503 的重试退避。插件不碰这些。

> 坑：`--app_data_dir` 传绝对路径会直接
> `main.go:374 Language server failed - must not be absolute` 退出。

### 2. 协议：Connect RPC，不是 REST

方法都在 `exa.language_server_pb.LanguageServerService/*` 下，两种形态：

| 调用 | Content-Type | 用途 |
| --- | --- | --- |
| `POST .../StreamModelResponse` | `application/connect+json` | 流式生成（5 字节 envelope） |
| `POST .../GetModelResponse` | `application/json` | 一次性生成，**只有它返回 usage** |
| `POST .../GetAvailableModels` | json | 账号的模型表（含 thinkingLevel、quotaInfo） |
| `POST .../RetrieveUserQuotaSummary` | json | 额度池与窗口（App 用量面板同款） |
| `POST .../GetUserStatus` | json | `userTier`（套餐）、email |
| `POST .../GetAuthStatus` | json | 登录是否有效 |

每个请求都必须带 `Connect-Protocol-Version: 1` 和 CSRF 头 `x-antigravity-csrf-token`
（二进制里 `interceptor.extractCSRFToken` 也接受 `x-codeium-csrf-token`）。

### 3. 请求字段（靠 protojson 的报错 oracle 逐个确认）

```
model            MODEL_PLACEHOLDER_*          prompt          单轮，与 messages/media 互斥
messages[]       {role: GET_MODEL_RESPONSE_MESSAGE_ROLE_USER|_MODEL, text}
media[]          {mimeType, inlineData}       systemPrompt    conversationId
thinkingLevel    1=low 2=medium 3=high 100=xhigh
tools            → 明确拒绝："tools and tool_choice are not supported by StreamModelResponse"
```

响应：流式推 `{deltaText}` / `{deltaThinking}` / `{stopReason}`；一次性返回
`{response, thinkingSignature, stopReason, usage, servedModel}`。

### 4. 缓存

Google 的隐式缓存按**前缀**命中，所以插件保证前缀逐字节稳定：

* 每轮把整段对话按原样带上，只追加；不重排、不改写、不折叠、不压缩；
* `conversationId = sha256(system + 首条 user)`，同一段对话永远同一个值，换进程也不变
  （客户端给了 `x-conversation-id` / `x-magpie-session` 时优先用它）；
* 工具结果按 `TOOL RESULT (<id>)` 原位回填。

这个接口不回传 `cached_tokens`，所以命中没有计数器可读，只能看首字延迟；`cache_read_input_tokens`
恒为 0 是**上游不报**，不是没命中。

### 5. 思考链：官方本身不给

| 通道 | 是否带思考文本 |
| --- | --- |
| `StreamModelResponse` / `GetModelResponse`（本插件用） | 只有摘要 `thinking` / `deltaThinking`；`rawThinking` 试过 8 个开关字段都不存在 |
| Agent 流 `StreamAgentStateUpdates`（App 用） | `plannerResponse` 只有 `thinkingSignature`（不透明），没有 `thinking` / `rawThinking` / `thinkingDuration` |
| `exa.api_server_pb.ApiServerService/GetChatMessage` | 有 `DeltaRawThinking`，但不在本地端口上（属于 Google 侧 api_server） |

`cortex.proto` 里 `CortexStepPlannerResponse` 定义了 `raw_thinking = 16` / `thinking_duration = 11`，
客户端 UI 也确实按 `plannerResponse.rawThinking` 渲染，但实测该字段始终为空 —— 换成 M528(xhigh)、
Claude Opus 5.5 High、加 `thinkingLevel: 5` 都一样。官方客户端因此同样只显示空白思考区，
看起来是防蒸馏处理。插件只做透传，不补写。
### 6. Agent 通道：能跑，但结构上接不了客户端的工具

App 的 Agent 通道（cascade）已经完整驱动过：

```
StartCascade { source: "CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT" }   → { cascadeId }
SendUserCascadeMessage {
  cascadeId,
  items: [{ text: "…" }],
  cascadeConfig: { plannerConfig: { requestedModel: { model: "MODEL_PLACEHOLDER_M525" } } },
}
StreamAgentStateUpdates { conversationId }   → update{mainTrajectoryUpdate{stepsUpdate{steps[]}}}
```

步骤流是 `USER_INPUT` → `PLANNER_RESPONSE`；`plannerResponse.toolCalls` 里就是 Agent **自己**的工具调用。

#### 为什么不能拿它做客户端的工具轮

| 尝试 | 结果 |
| --- | --- |
| 在 `items` 里塞工具结果（`toolResult` / `toolCall` / `functionResponse` / `step` / `content` / `args` / `id` … 共 17 个候选，用 protojson 类型报错逐个验） | **只有 `text` 是有效字段**，其余全被静默忽略 |
| `SendActionToChatPanel` | `deprecated and unimplemented` |
| `HandleCascadeUserInteraction { cascadeId, interaction }` | 只对**某个 step 上挂着的输入**生效：`input not registered for step 0`；它是问答/审批回执，不是工具结果 |
| 整个服务里找 `SubmitToolResult` / `AppendStep` / `ResolveToolCall` 之类 | 没有；只有 `DeleteQueuedUserInputStep`、`RevertToCascadeStep`、`CallMcpAppTool` |
| `StreamCascadeReactiveUpdates` | `reactive state is deprecated` |

结构上的原因：Agent 的工具由它自己执行（actuator、它自己的 MCP 配置），协议里**没有**「把工具结果写回某一步」
的入口。也就是说 Agent 是“自己干活的助手”，不是“把工具调用交出去、等结果回来”的执行器 ——
这跟 provider 的契约正好相反（客户端要在自己的权限和文件系统上执行工具）。

#### 结论

工具轮继续走文本协议：`<tool_call>` 块 → 真正的 `tool_calls`，客户端执行后以 `<tool_result id=…>` 回填，
协议文本被流式过滤器挡在客户端之外（`tools/translate.mjs` 覆盖）。
Agent 通道留给另一种产品形态：工具由 Agent 自己执行（需要把客户端的工具注册成 MCP 给它），
那是另一套语义，不伪装成 provider 的工具调用。
### 7. 转译层（参考 new-api 的结构）

各式一端，中间一份 IR —— 跟 [QuantumNous/new-api](https://github.com/QuantumNous/new-api) 的做法一样，
不做「每两种格式两两互转」：

```
OpenAI /v1/chat/completions  ─┐
Anthropic /v1/messages       ─┼─►  IR { system, messages[parts], tools, toolChoice }  ─►  LS 请求
Gemini /v1beta/…:generateContent ─┘        ▲                                          │
                                          └──── 回复 { text, calls, thinking, usage } ◄─┘
```

`translate.mjs` 里的适配器：

| | 入 | 出 |
| --- | --- | --- |
| OpenAI | `fromOpenAI`：text / image_url / tool_calls / role:tool | `openAIMessage` + `/v1/chat/completions` 流式 delta |
| Anthropic | `fromAnthropic`：text / image / tool_use / tool_result / system | `anthropicContent` + `thinking`→`text`→`tool_use` 块 |
| Gemini | `fromGemini`：text / inlineData / functionCall / functionResponse | `geminiParts`：text / functionCall |

IR 的 part 只有 `text` / `image` / `tool_call` / `tool_result` 四种。历史回放时，
`tool_call` 渲染成 `<tool_call>{"name":…,"arguments":…}</tool_call>`，`tool_result` 渲染成
`<tool_result id="…">…</tool_result>`，和系统提示里声明的格式完全一致 —— 模型看到的是它自己写过的格式，
不会再出现 `[earlier tool call]` 那种把历史摊平成正文的写法。

### 8. 工具调用：协议文本必须挡在流里

LS 没有原生工具（`StreamModelResponse` 明确回 `tools and tool_choice are not supported`），
所以调用走一段文本协议，系统提示里声明：

```
<tool_call>{"name":"read","arguments":{"path":"…"}}</tool_call>
```

关键在 `createStreamFilter()`：模型是**边生成边把这些标签写出来**的，如果直接转发，
客户端就会看到原始 JSON（这正是之前的 bug —— 截图里那些 `{"name":"read",…}` 气泡）。
现在按字符流过滤：

* 只在一个请求**声明了工具**时才启用；普通回答里的 `\`\`\`` 代码块原样通过；
* 尾部若可能是开头（`<tool`、`\`\`\`tool_call` 的前缀）就暂留几字节，确定不是再放行；
* `<reasoning>…</reasoning>` 里的内容走**思考流**（`reasoning_content` / `thinking` 块），不进正文；
* 命中 `<tool_call>` 就吞到结尾，解出 `{name, arguments}` 变成 `tool_calls`；
* 模型漏写开头的 `<tool_call>`、只输出 `{"name":"write",…}</tool_call>` 时，开头处的裸 JSON 也会被识别；声明了工具时只接受目录里的工具名，普通 JSON 问答和未知名字原样通过；
* 裸 JSON 可以连续多个，中间的 `</tool_call>` 与空白会一并吞掉；JSON 字符串内部的括号和转义不会截断大段文件内容，显式标签内的调用也不再在 16 KB 处提前放行；
* 解不出来（不是合法 JSON 或不是声明的工具）就**原样放回去**，而不是让它消失；
* 一次请求多工具 → 多个块，逐个转成 tool_calls（OpenAI 带 `index`）。

一次性回复走 `parseAssistantText()`：标签块、Markdown `\`\`\`tool_call` 围栏、开头处的裸 JSON 对象或数组
（包括连续多个和漏开标签留下的 `</tool_call>`），都同样从正文里扣掉。

`tools/translate.mjs` 有 16 项断言覆盖三面：协议文本不出现在正文、tool_calls/tool_use/functionCall 正确、
参数是合法 JSON、`finish_reason`/`stop_reason` 正确、历史回放不回声协议、Gemini 面 usage 正常。
`tools/fences.mjs` 断言普通代码块不被过滤器吃掉（有声不声明工具、声明了工具两种）。

### 9. 进程模型

整机只跑一个 language server（App 自己另有一个），由
`~/.cache/magpie-agy-app/language-server.json` 公告 `{pid, port, csrf, ideVersion}`：

* Magpie 每次改动都会重启插件宿主；新宿主读锁文件并用该 token 打一次 `GetAuthStatus`
  证明存活，然后**附着**上去，不再起第二个进程；
* 端口被外部杀掉时，下一次请求检测到不应答，清锁重启；
* `stop()` 只关自己起的那个，附着来的一概不动。

### 10. 模型合并与重名

服务端按等级给不同 id，插件按 `-low|-medium|-high|-xhigh|-max` 合并成一个模型 + variants。
等级→占位符的映射来自 `GetAvailableModels`：

```
low → MODEL_PLACEHOLDER_M527 (1)   medium → …_M526 (2)
high → …_M525 (3)                  xhigh → …_M528 (100)
```

只有单个 id 的模型（`gemini-3-flash` 这类）把等级作为 `thinkingLevel` 字段发，不换 id。

服务端还会给不同 id 同一个显示名（`gemini-4-hydrogen` 与 `gemini-4-hydrogen-tiered` 都叫
"Gemini 4 Hydrogen"；几个旧 id 也都叫 "Gemini 3.5 Flash Lite"）。合并后按「组内 id 公共前缀」
切开，剩余段做括注：

```
Gemini 4 Hydrogen                       gemini-4-hydrogen
Gemini 4 Hydrogen (Tiered)              gemini-4-hydrogen-tiered
Gemini 3.5 Flash Lite (2.5 Flash)       gemini-2.5-flash
```

### 11. 图标

magpie 的 icon 字段只收 `https://` 或 `data:image`，写 `"antigravity-color"` 这种名字会被
`iconOf()` 丢弃。所以 `auth.icon` 给的是 `assets/antigravity.svg` 的 data URI。

---

## 三、逆向依据（可复现）

```powershell
# 1) 解 asar：8 字节头 + 头 JSON 长度（offset 12）+ 文件体
#    resources/app.asar → dist/lsDefaults.js / dist/languageServer.js / dist/paths.js / dist/authBootstrap.js

# 2) 服务端 RPC 方法名：从 language_server.exe 里扫
#    exa.language_server_pb.LanguageServerService/<Method>

# 3) protobuf 描述符：LS 自己 serve 的 /main.js（14 MB UI bundle）里
#    Bd("<base64>") 内嵌 FileDescriptorProto（含 522 个 message 的 cortex.proto）

# 4) CSRF 头名：二进制字符串 x-antigravity-csrf-token / x-codeium-csrf-token

# 5) 请求字段：发非法 JSON，读路 server 的 unmarshal 报错（protojson 会点名未知/类型错的字段）
```

抓到的关键事实：

```
language_server.exe  219 MB  Go  ELF/PE  CL 1042482837  2026-12-12
--help               没有 tools 相关开关；app_data_dir 必须相对
GetAvailableModels   35 个 id（含 thinkingLevel / quotaInfo / maxOutputTokens）
StreamModelResponse  拒绝 tools；media 只能配 prompt
GetModelResponse     usage: inputTokens/outputTokens/thinkingOutputTokens/responseOutputTokens
RetrieveUserQuotaSummary   groups[].buckets[]{window: 5h|weekly, remainingFraction, resetTime}
GetUserStatus        userStatus.userTier{id:"g1-pro-tier",name:"Google AI Pro"} + email
```

---

## 四、参考项目

| 项目 | 借了什么 | 没借什么 |
| --- | --- | --- |
| [magpie-community/plugins › agy-cli](https://github.com/magpie-community/plugins/tree/main/packages/agy-cli) | Magpie provider 骨架（auth/provider/usage 钩子的形状）、额度窗口的字段语义、账号命名走 `metadata.email`、`usageCmdOnly` 的语义、Windows 上读凭据管理器的做法、429/503 的处理思路 | ACP 通道（`agy acp`，`clientInfo` 是第三方标识）、进程池、工具 MCP 桥接 |
| [magpie-community/plugins › agy-tui](https://github.com/magpie-community/plugins/tree/main/packages/agy-tui) | 「单实例 + 附着」的进程思路、`--conversation` 式会话作用域的启发、账号 home 隔离的教训 | 终端驱动（ConPTY 丢字符、并发 4、错误不可观测） |
| [magpie](https://github.com/yetone/magpie) | 插件契约本身：`auth.usage` 的完整字段（`plan` / `until` / `windows[].pool|family|span|aside` …）、`iconOf()` 只收 https/data URI、`pool` 窗口替掉模型行的规则 | 内置 Antigravity provider 的 Go 实现 |
| [magpie-community/plugins › registry.json](https://github.com/magpie-community/plugins/blob/main/registry.json) | 插件在市场里的元数据格式 | — |
| Antigravity App 2.40.0（本机安装） | 全部协议细节：asar、language server flag、Connect RPC、CSRF、请求/响应字段、额度与套餐 RPC | — |

---

## 五、目录结构

```
agy-app/
├─ index.mjs        Magpie provider：auth（含 usage 钩子、icon）、provider.models、config
├─ server.mjs       三面网关：OpenAI /v1/chat/completions + Anthropic /v1/messages + Gemini /v1beta
├─ translate.mjs    IR + 三种方言的入/出适配器、工具协议、流式过滤器
├─ connect.mjs      Connect 客户端：unary / server-stream / 错误→HTTP 状态
├─ ls.mjs           language server 生命周期：App 的 flag、asar 取版本、单实例锁、健康检查与重启
├─ models.mjs       模型表拉取、等级合并、等级→占位符、重名消歧、effortOf
├─ signin.mjs       只读系统凭据拿 id_token_email（Win CredReadW / macOS security / Linux token 文件）
├─ assets/antigravity.svg
└─ tools/
   ├─ smoke.mjs     端到端自检
   ├─ effort.mjs    等级路由断言
   ├─ filter.mjs    工具协议分块、裸 JSON 与超大参数测试
   ├─ tool-calls.mjs 假 LS 回放漏标签写入，校验三面工具调用
   ├─ translate.mjs 三面转译与工具调用断言
   ├─ fences.mjs    Markdown 代码块不被过滤器吃掉
   └─ quota.mjs     额度窗口预览
```

---

## 六、限制

* 只有 App 已安装且已登录时可用，没有回退到别的通道。
* `media` 不能与 `messages` 同发：带图的一轮降级为单条 `prompt` + `media`（角色写在文本里）。
* 流式不给 usage；只有一次性调用（`GetModelResponse`）有真实 token 数。
* 思考过程是否出现由模型决定：`thinkingTokens` 有值而文本为空是正常情况，插件不补写。
* `tools` 靠文本协议模拟：模型偶尔不按格式写（直接回散文），也偶尔漏掉开标签、只写裸 JSON 与 `</tool_call>`。以工具调用 JSON 开头的回复现在在流式和一次性两条路径都会按声明的工具名识别；夹在散文中间、需要从自然语言里猜意图的调用仍然无法可靠还原。
* App 不暴露订阅到期日，`until` 用的是 7 天额度窗口的 reset。
* 与 Google 账号相关的一切风险与 App 直连相同：账号看到的请求就是 App 的请求。
* **被内容策略静默丢弃的回合**：某些内容会被 Antigravity 服务端丢掉 —— 实测同一请求在该账号的
  每个模型上都返回空（无正文、无工具调用，耗时 40–90 秒）。这不是插件故障，也不是模型选择问题；
  在尚未开始输出时，插件通过 HTTP 422 返回错误。流式响应已经开始时，错误会随流返回。

## 许可

MIT。协议细节来自本机 Antigravity App 的静态分析与运行时探测，未包含其任何代码或数据。

