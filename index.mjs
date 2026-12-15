// agy-app — a model provider for Magpie and OpenCode that answers through the
// Antigravity *App's own* language server.
//
// What makes it not look like a third-party program:
//   the upstream protocol is not re-implemented here. The requests to Google
//   are made by resources/bin/language_server.exe, the same binary the App
//   runs, started with the App's own flags (--override_ide_name antigravity,
//   --subclient_type hub, --override_user_agent_name antigravity,
//   --override_ide_version <App version>, --app_data_dir antigravity,
//   --cloud_code_endpoint daily-cloudcode-pa.googleapis.com). Its OAuth token,
//   installation UUID, project id, prompt-cache scope and retry behaviour are
//   the App's, because they are produced by the App's code, not ours.
//
// The quota card is the App's own card too: LanguageServerService/
// RetrieveUserQuotaSummary, the RPC behind the App's usage panel.

import { LanguageServer, findLanguageServer, appVersion } from "./ls.mjs"
import { readFileSync } from "node:fs"
import { createGateway } from "./server.mjs"
import { FALLBACK_MODELS, fetchCatalog } from "./models.mjs"
import { storedSignIn } from "./signin.mjs"
import { unary } from "./connect.mjs"

export const PROVIDER_ID = "agy-app"

// FORCE_THINKING_OPTION asks the model to say what it is about to do before each
// tool call, and splits that out as the turn's thinking. The language server
// itself sends a thought summary for normal turns, but a turn that only emits a
// tool call almost never has one: the App's own client reads raw thinking from
// the agent stream (cortex plannerResponse.rawThinking), which
// GetModelResponse/StreamModelResponse don't carry. Off by default: it is extra
// tokens on every tool call.
export const FORCE_THINKING_OPTION = "force_thinking"
const NPM = "@ai-sdk/openai-compatible"

// The Antigravity mark, as a data URI Magpie's icon field carries: it takes an
// https URL or a data:image URI, not one of its own icon names.
const ICON = (() => {
  try {
    const file = new URL("./assets/antigravity.svg", import.meta.url)
    const svg = readFileSync(file, "utf8")
    return `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`
  } catch {
    return ""
  }
})()

let gateway = null
let ls = null
let catalog = null

function log(line) {
  try {
    process.stderr.write(line + "\n")
  } catch {}
}

async function startGateway(pluginOptions = {}, forceThinking = () => false) {
  if (gateway) return gateway
  ls = new LanguageServer({ env: process.env, log })
  const server = createGateway({
    ls,
    log,
    getCatalog: () => catalog,
    onCatalog: (list) => {
      catalog = list
    },
    forceThinking,
  })
  const want = Number(process.env.AGY_APP_PORT || pluginOptions.port || 0)
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    // 0 = an ephemeral port: the plugin host runs once per magpie process, and
    // a fixed port made the second host fail to load the plugin at all.
    server.listen(want, "127.0.0.1", resolve)
  })
  const port = server.address().port
  gateway = { server, port, url: `http://127.0.0.1:${port}` }
  log(`agy-app: gateway on ${gateway.url}`)
  ls.start().catch((err) => log(`agy-app: language server not up yet: ${err.message}`))
  process.once("exit", () => {
    try {
      server.close()
    } catch {}
    ls.stop().catch(() => {})
  })
  return gateway
}

// ---- quota ---------------------------------------------------------------

// poolOf names the quota pool a model's requests are drawn from. The App's own
// groups are "Gemini Models" and "Claude and GPT models"; the App's model list
// tells us which is which by its apiProvider.
export function poolOf(model) {
  const provider = String(model?.apiProvider || "")
  const id = String(model?.id || "")
  if (/ANTHROPIC/i.test(provider) || /^claude/i.test(id)) return "Claude & GPT"
  return "Gemini"
}

// quotaToWindows turns RetrieveUserQuotaSummary into the shape Magpie's
// Providers page draws (the same shape agy-cli's usage hook returns).
//
// Two rows, one per pool, are what the page shows: windows that carry `pool`
// and no `family` are the pool's own windows, and magpie draws them in place of
// the models' rows (the same way its built-in Antigravity provider does). Each
// pool gets both of its windows — the 5-hour and the 7-day one — and the
// numbers sit behind the row's own hover, not in the row's title.
// The per-model windows are still sent, with `pool` and `family`, so routing
// and the model list agree with the card.
export function quotaToWindows(summary, models = []) {
  const groups = summary?.response?.groups || summary?.groups || []
  const windows = []
  const worst = new Map()
  for (const group of groups) {
    const pool = /claude|gpt/i.test(group.displayName || "") ? "Claude & GPT" : "Gemini"
    for (const bucket of group.buckets || []) {
      const remaining = Number(bucket.remainingFraction ?? bucket.remaining_fraction ?? 1)
      const used = Math.max(0, Math.min(100, (1 - (Number.isFinite(remaining) ? remaining : 1)) * 100))
      const resetsAt = bucket.resetTime || bucket.reset_time || ""
      const weekly = bucket.window === "weekly"
      const name = weekly ? "7 days" : bucket.window === "5h" ? "5 hours" : bucket.displayName || ""
      windows.push({ name, used, resetsAt, pool, span: weekly ? 7 * 86400 : 5 * 3600 })
      const seen = worst.get(pool)
      if (!seen || used > seen.used) worst.set(pool, { used, resetsAt })
    }
  }
  const list = models?.length ? models : FALLBACK_MODELS
  const taken = new Set()
  for (const model of list) {
    const pool = poolOf(model)
    const stat = worst.get(pool)
    if (!stat) continue
    let label = model.name || model.id
    if (taken.has(label)) label = `${label} (${model.id})`
    if (taken.has(label)) continue
    taken.add(label)
    windows.push({
      name: label,
      used: stat.used,
      resetsAt: stat.resetsAt,
      pool,
      family: pool === "Gemini" ? "Gemini" : "Claude",
    })
  }
  return windows
}

// planNameOf is the plan the App's own account page names
// (GetUserStatus → userStatus.userTier).
export function planNameOf(status) {
  const tier = status?.userStatus?.userTier
  if (tier?.name) return String(tier.name)
  const info = status?.userStatus?.planStatus?.planInfo
  if (!info) return ""
  if (info.planName) {
    if (/^pro$/i.test(info.planName)) return "Google AI Pro"
    if (/^ultra$/i.test(info.planName)) return "Google AI Ultra"
    return String(info.planName)
  }
  const id = String(tier?.id || info.teamsTier || "")
  if (/ultra/i.test(id)) return "Google AI Ultra"
  if (/pro/i.test(id)) return "Google AI Pro"
  return ""
}

// periodEnd is when the current plan period's quota runs out: the latest of
// the 7-day windows. The App exposes no subscription end date — this is the
// weekly allowance's reset, the furthest point every current window covers.
export function periodEnd(summary) {
  const groups = summary?.response?.groups || summary?.groups || []
  let last = ""
  for (const group of groups) {
    for (const bucket of group.buckets || []) {
      if (bucket.window !== "weekly") continue
      const at = bucket.resetTime || bucket.reset_time || ""
      if (at && at > last) last = at
    }
  }
  return last
}

async function readQuota({ allowStart = true } = {}) {
  if (!ls) return { windows: [], error: "agy-app: the plugin is not up yet" }
  // Magpie's own ten-minute read must not spawn a process of its own; only a
  // read the user asked for may start the language server.
  if (!ls.port) {
    if (!allowStart) return { notRead: true }
    await ls.start()
  } else if (!(await ls.healthy())) {
    if (!allowStart) return { notRead: true }
    await ls.reload()
  }
  const [summary, status] = await Promise.all([
    unary(ls.base, ls.csrf, "RetrieveUserQuotaSummary", {}, { timeoutMs: 60_000 }),
    unary(ls.base, ls.csrf, "GetUserStatus", {}, { timeoutMs: 60_000 }).catch(() => null),
  ])
  const models = catalog?.length ? catalog : await fetchCatalog(ls).catch(() => null)
  if (models?.length) catalog = models
  const windows = quotaToWindows(summary, models || [])
  if (!windows.length) {
    return { windows: [], error: "The Antigravity App reported no quota windows for this account (is it signed in?)." }
  }
  const who = await storedSignIn().catch(() => ({}))
  const email = status?.userStatus?.email || who.email || ""
  // plan stays the plan's name only ("Google AI Pro"): magpie shows it beside the
  // provider's title. The date belongs to the quota page alone, so it goes in
  // `until`, the field the page reads for it.
  const plan = planNameOf(status)
  const until = periodEnd(summary)
  return {
    windows,
    ...(email ? { accountId: email, user: email } : {}),
    ...(plan ? { plan } : {}),
    ...(until ? { until } : {}),
  }
}

export const AgyAppPlugin = async (input = {}, pluginOptions = {}) => {
  const installed = findLanguageServer()
  const version = installed ? appVersion(installed) : ""
  void version
  // read on every turn: flipping the switch in magpie holds from the next turn
  let saidForce = null
  const forceThinking = () => {
    const fromMagpie = input?.magpie?.option?.(PROVIDER_ID, FORCE_THINKING_OPTION)
    const value = fromMagpie ?? pluginOptions?.[FORCE_THINKING_OPTION] ?? process.env.AGY_APP_FORCE_THINKING
    const on = value === true || value === "1" || value === "true" || value === "on"
    if (saidForce !== on) {
      saidForce = on
      const why =
        fromMagpie !== undefined ? "magpie option" : pluginOptions?.[FORCE_THINKING_OPTION] !== undefined ? "plugin options" : process.env.AGY_APP_FORCE_THINKING !== undefined ? "env" : "default"
      log(`agy-app: force_thinking ${on ? "on" : "off"} (${why})`)
    }
    return on
  }
  await startGateway(pluginOptions, forceThinking)

  return {
    auth: {
      provider: PROVIDER_ID,
      ...(ICON ? { icon: ICON } : {}),
      methods: [
        {
          type: "api",
          label: "Use this computer's Antigravity sign-in",
          // Nothing to type: the sign-in is the one the App already has, in the
          // OS keychain ("gemini:antigravity"). The value saved here is the
          // local gateway's URL, and the loader re-checks the App's sign-in on
          // every request.
          prompts: [],
          async authorize() {
            const status = await unary(ls.base || "http://127.0.0.1:1", ls.csrf, "GetAuthStatus", {}, { timeoutMs: 30_000 }).catch((err) => ({ error: err.message }))
            const signedIn = status?.authResult?.hasValidAuth === true || status?.hasAuthToken === true
            const who = await storedSignIn().catch(() => ({}))
            if (status?.error || !signedIn) {
              return {
                type: "failed",
                error: `The Antigravity App is not signed in on this computer. Open Antigravity, sign in with Google, then try again.${status?.error ? ` (${status.error})` : ""}`,
                ...(who.email ? { accountId: who.email, metadata: { email: who.email } } : {}),
              }
            }
            // metadata.email is what names the account in Magpie's Providers
            // page (the same field agy-cli stores); the key is stable across
            // restarts even though the gateway's port is not.
            return {
              type: "success",
              key: "agy-app",
              provider: PROVIDER_ID,
              ...(who.email ? { accountId: who.email, metadata: { email: who.email } } : {}),
            }
          },
        },
      ],
      options: [
        {
          key: FORCE_THINKING_OPTION,
          label: "Force a thought before each tool call",
          description:
            "Ask the model to say what it is about to do before every tool call, and show that as the turn's thinking. Antigravity's language server writes a thought summary for normal turns, but a turn that only calls a tool almost never has one, so a tool loop can look thoughtless. This costs extra tokens on every step (quota is used faster).",
          default: false,
          labels: { zh: "强制每次工具调用前先思考", "zh-TW": "強制每次工具呼叫前先思考" },
          descriptions: {
            zh: "要求模型在每次工具调用前先说明这一步要做什么、为什么，并把这段内容作为本轮思考显示出来。Antigravity 的 language server 对普通回答会给思考摘要，但只输出工具调用时几乎没有；开启后每步都会多花 token（额度消耗更快）。",
            "zh-TW": "要求模型在每次工具呼叫前先說明這一步要做什麼、為什麼，並把這段內容作為本輪思考顯示。Antigravity 的 language server 對一般回答會給思考摘要，但只輸出工具呼叫時幾乎沒有；開啟後每步都會多花 token（額度消耗更快）。",
          },
        },
      ],
      // Magpie's usage hook (OpenCode ignores it). The App owns the sign-in and
      // the quota; this only asks its language server, the same RPC its own
      // usage panel calls.
      //   printOnly   the user pressed Refresh / ran `magpie quota`
      //   asked       the user started the read (may start the server)
      //   usageCmdOnly magpie's own ten-minute auto-read: never start a process
      usageCmdOnly: true,
      usage: async (_getAuth, _provider, { asked = false, usageCmdOnly = false } = {}) => {
        try {
          return await readQuota({ allowStart: usageCmdOnly !== true || asked === true })
        } catch (err) {
          return { windows: [], error: `agy-app: ${err.message}` }
        }
      },
      async loader() {
        await startGateway(pluginOptions)
        return { apiKey: gateway.url, baseURL: `${gateway.url}/v1` }
      },
    },

    config: async (cfg) => {
      cfg.provider = cfg.provider || {}
      const known = cfg.provider[PROVIDER_ID] || {}
      cfg.provider[PROVIDER_ID] = {
        ...known,
        name: "Antigravity App (local)",
        npm: NPM,
        api: `${gateway.url}/v1`,
        options: { baseURL: `${gateway.url}/v1`, apiKey: gateway.url },
        models: known.models || {},
      }
    },

    provider: {
      id: PROVIDER_ID,
      npm: NPM,
      models: async (_given, ctx) => {
        try {
          await ls.start()
          const list = (await fetchCatalog(ls, { signal: ctx?.signal })) || catalog || FALLBACK_MODELS
          catalog = list
          const out = {}
          for (const m of list) {
            out[m.id] = {
              id: m.id,
              name: m.name,
              npm: NPM,
              limit: m.limit,
              api: { id: m.id, url: `${gateway.url}/v1`, npm: NPM },
              capabilities: {
                attachment: true,
                input: { text: true, image: m.supportsImages !== false, video: false, audio: false, pdf: false },
                output: { text: true },
              },
              // thinking levels are variants of one model, not separate models
              ...(m.variants?.length
                ? { reasoning: true, variants: Object.fromEntries(m.variants.map((level) => [level, {}])) }
                : {}),
            }
          }
          return out
        } catch (err) {
          log(`agy-app: model list failed: ${err.message}`)
          const out = {}
          for (const m of FALLBACK_MODELS) {
            out[m.id] = {
              id: m.id,
              name: m.name,
              npm: NPM,
              limit: m.limit,
              api: { id: m.id, url: `${gateway.url}/v1`, npm: NPM },
              ...(m.variants?.length ? { reasoning: true, variants: Object.fromEntries(m.variants.map((level) => [level, {}])) } : {}),
            }
          }
          return out
        }
      },
    },
  }
}

export default { id: PROVIDER_ID, server: AgyAppPlugin }
