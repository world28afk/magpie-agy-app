// The model catalog, as the Antigravity App's own language server reports it
// (LanguageServerService/GetAvailableModels), grouped the way the App's model
// picker shows it: one model with a thinking-level selector, not one model per
// level.
//
// The server answers with an id per level (`gemini-4-hydrogen-low`,
// `-medium`, `-high`, `-xhigh`), each with its own MODEL_PLACEHOLDER id. Those
// are four levels of one model, so they are merged into one entry that carries
// the levels as variants; a request's level picks which placeholder goes on
// the wire, and for a model with a single placeholder the level is sent as
// thinkingLevel instead.

const LEVELS = ["low", "medium", "high", "xhigh", "max"]
const SUFFIX = /-(low|medium|high|xhigh|max)$/i
const LEVEL_OF_THINKING = { 1: "low", 2: "medium", 3: "high", 5: "xhigh", 100: "xhigh" }
const THINKING_OF_LEVEL = { low: 1, medium: 2, high: 3, xhigh: 5, max: 5 }

// FALLBACK_MODELS is a capture of GetAvailableModels on Antigravity 2.40.0 with
// a Google AI Pro account: [id, display name, placeholder, thinkingLevel, context, output].
export const FALLBACK_RAW = [
  ["gemini-4-neon-low", "Gemini 4 Neon (Low)", "MODEL_PLACEHOLDER_M534", 1, 1048576, 262144],
  ["gemini-4-neon-medium", "Gemini 4 Neon (Medium)", "MODEL_PLACEHOLDER_M533", 2, 1048576, 262144],
  ["gemini-4-neon-high", "Gemini 4 Neon (High)", "MODEL_PLACEHOLDER_M532", 3, 1048576, 262144],
  ["gemini-4-neon-xhigh", "Gemini 4 Neon (XHigh)", "MODEL_PLACEHOLDER_M535", 100, 1048576, 262144],
  ["gemini-4-carbon-low", "Gemini 4 Carbon (Low)", "MODEL_PLACEHOLDER_M438", 1, 1048576, 262144],
  ["gemini-4-carbon-medium", "Gemini 4 Carbon (Medium)", "MODEL_PLACEHOLDER_M437", 2, 1048576, 262144],
  ["gemini-4-carbon-high", "Gemini 4 Carbon (High)", "MODEL_PLACEHOLDER_M427", 3, 1048576, 262144],
  ["gemini-4-hydrogen-low", "Gemini 4 Hydrogen (Low)", "MODEL_PLACEHOLDER_M527", 1, 1048576, 262144],
  ["gemini-4-hydrogen-medium", "Gemini 4 Hydrogen (Medium)", "MODEL_PLACEHOLDER_M526", 2, 1048576, 262144],
  ["gemini-4-hydrogen-high", "Gemini 4 Hydrogen (High)", "MODEL_PLACEHOLDER_M525", 3, 1048576, 262144],
  ["gemini-4-hydrogen-xhigh", "Gemini 4 Hydrogen (XHigh)", "MODEL_PLACEHOLDER_M528", 100, 1048576, 262144],
  ["gemini-pro-orchestrator", "Orchestrator (Carbon)", "MODEL_PLACEHOLDER_M667", 3, 1048576, 262144],
  ["gemini-pro-orchestrator-neon", "Orchestrator (Neon)", "MODEL_PLACEHOLDER_M537", 100, 1048576, 262144],
  ["gemini-pro-orchestrator-argon", "Orchestrator (Argon)", "MODEL_PLACEHOLDER_M681", 3, 1048576, 65536],
  ["claude-opus-5-5-low", "Claude Opus 5.5 (Low)", "MODEL_PLACEHOLDER_M400", 1, 1000000, 128000],
  ["claude-opus-5-5-medium", "Claude Opus 5.5 (Medium)", "MODEL_PLACEHOLDER_M401", 2, 1000000, 128000],
  ["claude-opus-5-5-high", "Claude Opus 5.5 (High)", "MODEL_PLACEHOLDER_M402", 3, 1000000, 128000],
  ["claude-sonnet-5-5-low", "Claude Sonnet 5.5 (Low)", "MODEL_PLACEHOLDER_M403", 1, 1000000, 128000],
  ["claude-sonnet-5-5-medium", "Claude Sonnet 5.5 (Medium)", "MODEL_PLACEHOLDER_M404", 2, 1000000, 128000],
  ["claude-sonnet-5-5-high", "Claude Sonnet 5.5 (High)", "MODEL_PLACEHOLDER_M405", 3, 1000000, 128000],
  ["gemini-3-flash", "Gemini 3 Flash", "MODEL_PLACEHOLDER_M18", 3, 1048576, 65536],
  ["gemini-3.5-flash-lite", "Gemini 3.5 Flash Lite", "MODEL_PLACEHOLDER_M198", 1, 1048576, 65535],
  ["gemini-3.8-flash-tiered", "Gemini 3.8 Flash (Tiered)", "MODEL_PLACEHOLDER_M322", 3, 1048576, 65536],
  ["gemini-3.1-flash-lite", "Gemini 3.1 Flash Lite", "MODEL_PLACEHOLDER_M50", 1, 1048576, 65535],
  ["gemini-3.1-flash-image", "Gemini 3.1 Flash Image", "MODEL_PLACEHOLDER_M21", 0, 65536, 65536],
  ["gemini-2.5-flash", "Gemini 2.5 Flash", "MODEL_GOOGLE_GEMINI_2_5_FLASH", 1, 1048576, 65535],
  ["gemini-2.5-flash-thinking", "Gemini 2.5 Flash Thinking", "MODEL_GOOGLE_GEMINI_2_5_FLASH_THINKING", 1, 1048576, 65535],
  ["gemini-2.5-flash-lite", "Gemini 2.5 Flash Lite", "MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE", 1, 1048576, 65535],
]

function rawFromTable() {
  return FALLBACK_RAW.map(([id, name, model, thinkingLevel, context, output]) => ({
    id,
    name,
    model,
    thinkingLevel,
    limit: { context, output },
  }))
}

// mergeEfforts folds ids that differ only by their thinking level into one
// model. `raw` is whatever the server (or FALLBACK_RAW) gave.
export function mergeEfforts(raw) {
  const groups = new Map()
  for (const m of raw) {
    if (!m?.id || !m?.model) continue
    const suf = SUFFIX.exec(m.id)
    const base = suf ? m.id.slice(0, -suf[0].length) : m.id
    if (!groups.has(base)) groups.set(base, { base, levels: new Map(), bare: null })
    const g = groups.get(base)
    if (suf) g.levels.set(suf[1].toLowerCase(), m)
    else g.bare = m
  }
  const out = []
  for (const g of groups.values()) {
    const levels = [...g.levels.keys()].sort((a, b) => LEVELS.indexOf(a) - LEVELS.indexOf(b))
    const representative = g.bare || g.levels.get(levels[levels.length - 1]) || g.levels.get(levels[0])
    // one id per level on the wire
    const efforts = {}
    if (levels.length > 1) {
      for (const level of levels) {
        const m = g.levels.get(level)
        // the advertised level is what the model's own id carries; 100 stands
        // for xhigh on this server and is refused if actually sent, so the
        // nearest accepted number goes instead (5, the top one it takes)
        const advertised = Number(m.thinkingLevel) || 0
        const thinkingLevel = advertised === 100 || advertised === 0 ? THINKING_OF_LEVEL[level] || 3 : advertised
        efforts[level] = { model: m.model, thinkingLevel }
      }
    } else if (g.bare) {
      // a single id whose level is a request field
      const level = LEVEL_OF_THINKING[Number(g.bare.thinkingLevel) || 0] || ""
      if (level) {
        for (const e of ["low", "medium", "high", "xhigh"]) {
          efforts[e] = { model: g.bare.model, thinkingLevel: THINKING_OF_LEVEL[e] }
        }
      } else {
        efforts[""] = { model: g.bare.model, thinkingLevel: Number(g.bare.thinkingLevel) || 0 }
      }
    } else {
      const m = g.levels.get(levels[0])
      efforts[levels[0]] = { model: m.model, thinkingLevel: Number(m.thinkingLevel) || 3 }
    }
    const variants = Object.keys(efforts).filter(Boolean)
    out.push({
      id: g.base,
      name: String(representative.name || g.base).replace(/\s*\((?:low|medium|high|xhigh|max)\)$/i, "").trim(),
      efforts,
      variants: variants.length > 1 ? variants : [],
      limit: representative.limit || { context: 1048576, output: 65536 },
      apiProvider: representative.apiProvider || "",
      supportsImages: representative.supportsImages !== false,
    })
  }
  out.sort((a, b) => a.id.localeCompare(b.id))
  return disambiguate(out)
}

// disambiguate keeps display names unique. The server gives several ids the
// same display name (`gemini-4-hydrogen` and `gemini-4-hydrogen-tiered` are
// both "Gemini 4 Hydrogen"; older ids carry a newer model's name), so a
// collision gets the part of its id that tells it apart:
//   Gemini 4 Hydrogen (Tiered)
//   Gemini 3.5 Flash Lite (2.5 Flash)
function disambiguate(list) {
  const byName = new Map()
  for (const m of list) {
    if (!byName.has(m.name)) byName.set(m.name, [])
    byName.get(m.name).push(m)
  }
  for (const [name, group] of byName) {
    if (group.length < 2) continue
    const parts = group.map((m) => m.id.split(/[-_/]/).filter(Boolean))
    const shared = []
    for (let i = 0; ; i++) {
      const at = parts[0][i]
      if (!at || !parts.every((p) => p[i] === at)) break
      shared.push(at)
    }
    for (let i = 0; i < group.length; i++) {
      const rest = parts[i].slice(shared.length)
      // the one whose id *is* the shared prefix keeps the plain name; that is
      // the model the tiered/variant ids are named after
      if (!rest.length) continue
      group[i].name = `${name} (${titleCase(rest.join(" "))})`
    }
  }
  return list
}

function titleCase(text) {
  return String(text)
    .replace(/[-_]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b([a-z])/g, (m) => m.toUpperCase())
}

export const FALLBACK_MODELS = mergeEfforts(rawFromTable())

// catalog asks the running language server for the account's own list and
// returns it merged; null when the server refused.
export async function fetchCatalog(ls, { signal, unary } = {}) {
  const call = unary ?? (await import("./connect.mjs")).unary
  const res = await call(ls.base, ls.csrf, "GetAvailableModels", {}, { signal, timeoutMs: 60_000 })
  const models = res?.models || res?.response?.models || {}
  const raw = []
  for (const [id, m] of Object.entries(models)) {
    if (!m?.model) continue
    raw.push({
      id,
      name: m.displayName || id,
      model: m.model,
      thinkingLevel: Number(m.thinkingLevel) || 0,
      apiProvider: m.apiProvider || "",
      supportsImages: m.supportsImages !== false,
      limit: { context: Number(m.maxTokens) || 1048576, output: Number(m.maxOutputTokens) || 65536 },
    })
  }
  if (!raw.length) return null
  return mergeEfforts(raw)
}

// resolveModel maps a requested id (with or without a level suffix) plus an
// effort name to the placeholder and thinking level to send.
export function resolveModel(catalog, requested, effort) {
  const list = catalog?.length ? catalog : FALLBACK_MODELS
  const want = String(requested || "")
  const suffix = SUFFIX.exec(want)?.[1]?.toLowerCase()
  const bare = suffix ? want.slice(0, -(suffix.length + 1)) : want
  const entry = list.find((m) => m.id === bare) || list.find((m) => m.id === want) || list[0]
  const levels = Object.keys(entry.efforts)
  const asked = String(effort || suffix || "").toLowerCase()
  let level = asked && entry.efforts[asked] ? asked : ""
  if (!level) {
    // Antigravity's own default is high; fall back to the highest level it has
    if (entry.efforts.high) level = "high"
    else level = levels[levels.length - 1] || levels[0]
  }
  const pick = entry.efforts[level] || entry.efforts[levels[0]]
  return { entry, level, model: pick.model, thinkingLevel: pick.thinkingLevel }
}

// effortOf reads the thinking level a client asked for.
export function effortOf(body, headers = {}) {
  const direct = headers["x-magpie-effort"] || body?.reasoning_effort || body?.reasoning?.effort || body?.thinking_level || body?.thinkingLevel
  if (typeof direct === "string" && direct.trim()) return direct.trim().toLowerCase()
  // Anthropic's thinking budget says how much room to think in, not a level
  const budget = Number(body?.thinking?.budget_tokens)
  if (Number.isFinite(budget) && budget > 0) {
    if (budget <= 2048) return "low"
    if (budget <= 8192) return "medium"
    if (budget <= 24576) return "high"
    return "xhigh"
  }
  return ""
}

