# agy-app

把 **Antigravity App 自己的 language server** 接成 Magpie / OpenCode 的模型 provider。

请求不是这个插件发给 Google 的，而是由 `resources/bin/language_server.exe`——也就是 App 自己
运行的那个二进制——用 App 自己的 flag、自己的 OAuth 凭据、自己的 UA 发出的。插件只负责
「把对话翻成它的 Connect RPC」和「把回答翻回 OpenAI / Anthropic 的流」。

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
# 从本地目录装（开发中）
magpie plugin add D:\magpie\plugins-src\agy-app

# 或从 GitHub 装
magpie plugin add github:world28afk/magpie-agy-app
```

装好后 `magpie plugin list` 应显示：

```
agy-app (Antigravity App (local), 22 models)  not signed in
```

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

Magpie 的 Providers 页里选中 `agy-app/<model>`，或写进路由组；OpenCode 里模型串是：

```
magpie/agy-app/gemini-4-hydrogen
magpie/agy-app/claude-opus-5-5
```

思考等级**不是单独的模型**，而是同一个模型的 variants（跟 App 的模型选择器一致）：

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

### 5. 思考过程（reasoning）

两面都有，流式和非流式都有：

| 面 | 非流式 | 流式 |
| --- | --- | --- |
| OpenAI | `message.reasoning_content` + `usage.completion_tokens_details.reasoning_tokens` | `choices[0].delta.reasoning_content` 的增量，先于 `content` |
| Anthropic | `content[]` 里第一个 `{type:"thinking", thinking, signature}` 块，再是 `text` | `content_block_start{type:"thinking"}` → `thinking_delta` → `signature` → `text` 块（index 依次递增） |

数据来自 language server 的 `StreamModelResponse.deltaThinking` 与
`GetModelResponse.thinking` / `thinkingSignature`。

**注意**：服务端只在模型真的写下思考时才把它交出来。同一个问题有时返回几百字思路、有时
`thinkingTokens` 有值但文本为空（模型这次没写摘要）。实测：

```
try1 thinking=302  thinkTok=314
try2 thinking=0    thinkTok=247   ← 有思考但没摘要
try3 thinking=282  thinkTok=327
```

所以「看不到思考」先确认两件事：是不是问了个不用想的问题；以及模型这次的 `thinkingTokens`
是否为 0。

**带工具的那一轮**：服务端几乎不写思考摘要（12 次采样里只有 2 次有），因为这一轮它只回了
一个工具调用。这不是转译层丢数据——Antigravity 自己的客户端不会遇到，它读的是 Agent 流里的原始思考
（见下一节），而那条通道不在本插件用的 RPC 上。插件不伪造思考：`StreamModelResponse` 给什么就转什么。

### App 怎么处理思考链（逆向）

Antigravity 客户端有完整思考链的**显示位置**，只是那条数据在我们能驱动的 RPC 上并不产生。

| 证据 | 位置 |
| --- | --- |
| 界面渲染 `plannerResponse.thinking` / `rawThinking` / `thinkingDuration`，标题写作 “Thought for Ns” | `resources/app.asar` 解出的 `ui_main.js` |
| `CortexStepPlannerResponse` 有 `raw_thinking = 16`、`thinking_duration = 11`、`tool_calls = 7` | UI bundle 里的 `cortex.proto` 描述符 |
| `supports_raw_thinking` 是模型能力位 | `language_server.exe` 字符串 |
| `exa.api_server_pb.ApiServerService/GetChatMessage` 带 `DeltaRawThinking` | 同上，但**不在本地端口上**：请求落到 UI 的 index.html，属于 Google 侧 api_server |

#### 本插件用的 RPC

`GetModelResponse` / `StreamModelResponse` 只有 `thinking`（摘要）+ `thinkingSignature`，没有 rawThinking。
试过 8 种可能的开关字段（`includeRawThinking`、`include_thoughts` 等），返回的 envelope 键始终只有
`deltaThinking / deltaText / stopReason`。

#### Agent 流：已经打通，但没有更多思考

把 App 那条 Agent 通道跑起来了（`re/` 下有全部探测脚本）：

```
StartCascade { source: "CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT" }   → { cascadeId: <uuid> }
SendUserCascadeMessage {
  cascadeId,
  items: [{ text: "…" }],                                            ← 用户输入在这里
  cascadeConfig: { plannerConfig: { requestedModel: { model: "MODEL_PLACEHOLDER_M525" } } },
}                                                                     → {}  （不带 model 会报 "plan model not specified"）
StreamAgentStateUpdates { conversationId }                            → update{mainTrajectoryUpdate{stepsUpdate{steps[]}}}
```

步骤流是 `USER_INPUT` → `PLANNER_RESPONSE`（`GENERATING` 若干次后 `DONE`）。plannerResponse 的实际字段：

```
response, modifiedResponse, thinkingSignature, messageId, providerAssignedMessageId, stopReason
```

**没有 `thinking`，没有 `rawThinking`，也没有 `thinkingDuration`。** 逐条 update 打印过整段序列：
`thinkingSignature`（644 字节，不透明）在第 7 条 update 出现，`thinking` 一次都没出现。
换 `MODEL_PLACEHOLDER_M528`（xhigh）、`M402`（Claude Opus 5.5 High）、加 `thinkingLevel: 5`，结果一致。

对比：同一个模型走 `StreamModelResponse` 时，普通回答**是有** `deltaThinking` 的（300～500 字），
只有「只输出工具调用」的那一轮没有。

#### 结论

- App 的 “Thought for Ns” 读的是 `plannerResponse.thinking/rawThinking/thinkingDuration`；在这台机器、
  这个账号、这个 LS 版本上，Agent 通道**不产生**这些字段，所以 App 那边同样没有内容可画。
- 能拿到的思考只有 `StreamModelResponse` 的 `deltaThinking`（模型写摘要时才有），插件已原样转发。
- 没有「官方还没用上的 rawThinking」可捡。之前那个 `<reasoning>` 强制思考是伪造的，已彻底删除；
  插件现在给什么转什么，不补写。
### 思考等级的真实取值### 思考等级的真实取值

`thinkingLevel` 只接受 1/2/3/5（4 会被 `Thinking… InvalidArgument` 拒，**100 会被
`thinking_level 100 is unsupported` 直接拒**），所以映射是：

```
low=1  medium=2  high=3  xhigh=5  max=5
```

模型表里 `-xhigh` 那个 id 自带 `thinkingLevel: 100`，现在会被折算成 5 再发；
之前直接透传 100 会让选 xhigh 的请求 400。

### 6. 直接用本地网关

插件同时是一个独立 HTTP 服务（OpenAI + Anthropic 双面），不属于 Magpie 的客户端也能用：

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
node tools\thinking.mjs # 17 项断言：思考在两面 × 流式/非流式 都到达，且顺序正确
node tools\translate.mjs # 16 项断言：三面转译、工具调用、协议文本不泄漏、历史回放
node tools\fences.mjs   # 普通 Markdown 代码块不被工具过滤器吃掉
node tools\filter.mjs   # 16 项断言：reasoning / tool_call / 正文的分流与逐字符流
node tools\thinking-probe.mjs # 打表：各 thinkingLevel 与工具轮下的思考摘要情况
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

### 5. 思考过程的来源

```
StreamModelResponse → {deltaThinking:"…"} 连续若干条，再 {deltaText:"…"}
GetModelResponse    → {thinking:"…", thinkingSignature:"…", response:"…", usage:{thinkingOutputTokens}}
```

`thinkingSignature` 是加密过的思考凭据，App 自己的界面对话里会带回去。
插件把它原样放进 Anthropic 的 `thinking` 块（客户端需要原样回传时就有），OpenAI 面按惯例不给它。
时序与顺序由 language server 决定，插件不重排、不合并。

### 6. 转译层（参考 new-api 的结构）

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

### 7. 工具调用：协议文本必须挡在流里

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
* 解不出来（不是合法 JSON）就**原样放回去**，而不是让它消失；
* 一次请求多工具 → 多个块，逐个转成 tool_calls（OpenAI 带 `index`）。

一次性回复走 `parseAssistantText()`：标签块、Markdown `\`\`\`tool_call` 围栏、整段就是一个 JSON 对象，
三种都认，同样从正文里扣掉。

`tools/translate.mjs` 有 16 项断言覆盖三面：协议文本不出现在正文、tool_calls/tool_use/functionCall 正确、
参数是合法 JSON、`finish_reason`/`stop_reason` 正确、历史回放不回声协议、Gemini 面 usage 正常。
`tools/fences.mjs` 断言普通代码块不被过滤器吃掉（有声不声明工具、声明了工具两种）。

### 8. 进程模型

整机只跑一个 language server（App 自己另有一个），由
`~/.cache/magpie-agy-app/language-server.json` 公告 `{pid, port, csrf, ideVersion}`：

* Magpie 每次改动都会重启插件宿主；新宿主读锁文件并用该 token 打一次 `GetAuthStatus`
  证明存活，然后**附着**上去，不再起第二个进程；
* 端口被外部杀掉时，下一次请求检测到不应答，清锁重启；
* `stop()` 只关自己起的那个，附着来的一概不动。

### 9. 模型合并与重名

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

### 10. 图标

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
   ├─ thinking.mjs  思考过程断言（两面 × 流式/非流式）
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
* `tools` 靠文本协议模拟：模型偶尔不按格式写（直接回散文），也偶尔忘记标签 —— 一次性回复还能认出裸 JSON，流式只能靠标签与围栏，认不出就按正文放过。
* App 不暴露订阅到期日，`until` 用的是 7 天额度窗口的 reset。
* 与 Google 账号相关的一切风险与 App 直连相同：账号看到的请求就是 App 的请求。

## 许可

MIT。协议细节来自本机 Antigravity App 的静态分析与运行时探测，未包含其任何代码或数据。

