// Unit checks for effort routing and the merged catalog (no network).
//   node tools/effort.mjs

import { effortOf, resolveModel, mergeEfforts, FALLBACK_MODELS, FALLBACK_RAW } from "../models.mjs"

const raw = FALLBACK_RAW.map(([id, name, model, thinkingLevel, context, output]) => ({
  id,
  name,
  model,
  thinkingLevel,
  limit: { context, output },
}))
const merged = mergeEfforts(raw)

let failed = 0
function check(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  if (!ok) failed++
  console.log(`${ok ? "ok  " : "FAIL"} ${label}: ${JSON.stringify(got)}${ok ? "" : ` (want ${JSON.stringify(want)})`}`)
}

console.log(`raw ids ${raw.length} → merged ${merged.length} (fallback ${FALLBACK_MODELS.length})`)

const hydrogen = merged.find((m) => m.id === "gemini-4-hydrogen")
check("gemini-4-hydrogen variants", hydrogen.variants, ["low", "medium", "high", "xhigh"])
check("low placeholder", hydrogen.efforts.low.model, "MODEL_PLACEHOLDER_M527")
check("high placeholder", hydrogen.efforts.high.model, "MODEL_PLACEHOLDER_M525")
check("xhigh placeholder", hydrogen.efforts.xhigh.model, "MODEL_PLACEHOLDER_M528")
check("display name has no level", hydrogen.name, "Gemini 4 Hydrogen")

check("effort from reasoning_effort", effortOf({ reasoning_effort: "low" }, {}), "low")
check("effort from x-magpie-effort", effortOf({}, { "x-magpie-effort": "xhigh" }), "xhigh")
check("effort from thinking budget", effortOf({ thinking: { budget_tokens: 4000 } }, {}), "medium")
check("effort absent", effortOf({}, {}), "")

const byDefault = resolveModel(merged, "gemini-4-hydrogen", "")
check("default level is high", [byDefault.level, byDefault.model], ["high", "MODEL_PLACEHOLDER_M525"])
const low = resolveModel(merged, "gemini-4-hydrogen", "low")
check("low level", [low.level, low.model, low.thinkingLevel], ["low", "MODEL_PLACEHOLDER_M527", 1])
const legacy = resolveModel(merged, "gemini-4-hydrogen-xhigh", "")
check("legacy id suffix", [legacy.level, legacy.model], ["xhigh", "MODEL_PLACEHOLDER_M528"])
const single = resolveModel(merged, "gemini-3.1-flash-image", "")
check("no-level model stays one", [single.level, single.model], ["", "MODEL_PLACEHOLDER_M21"])
const fl = resolveModel(merged, "gemini-3-flash", "medium")
check("single id, level as thinkingLevel", [fl.model, fl.thinkingLevel], ["MODEL_PLACEHOLDER_M18", 2])

console.log(failed ? `${failed} check(s) failed` : "EFFORT OK")
process.exitCode = failed ? 1 : 0
