// Why a tool turn has no thought summary, and what a thinking level does:
//   node tools/thinking-probe.mjs
// Every variant is printed with the summary length, the LS's own
// thinkingOutputTokens, and whether it answered with a tool_call block.

import { LanguageServer } from "../ls.mjs"
import { unary } from "../connect.mjs"

const log = (l) => console.error(l)
const ls = new LanguageServer({ log })
await ls.start()

const M_HIGH = "MODEL_PLACEHOLDER_M525" // gemini-4-hydrogen-high
const M_XHIGH = "MODEL_PLACEHOLDER_M528" // gemini-4-hydrogen-xhigh
const ASK =
  "There are three files: a.txt, b.txt and c.txt. Exactly one contains the word ZEPHYR. Read them with the read tool until you find it, then say which file it was."

const TOOLS = [
  "# Tools",
  "You can call the tools below. To call one, answer with one block per call and nothing else:",
  "<tool_call>",
  '{"name":"<tool name>","arguments":{<arguments as JSON>}}',
  "</tool_call>",
  "- read: Read a file",
  "",
].join("\n")
const SOFT = TOOLS.replace("answer with one block per call and nothing else:", "you may think first, then answer with one block per call:")

async function run(label, body) {
  try {
    const out = await unary(ls.base, ls.csrf, "GetModelResponse", body)
    const thought = String(out.thinking || "").length
    const text = String(out.response || "")
    console.log(
      `${label.padEnd(34)} thinking=${String(thought).padStart(5)} thinkTok=${String(out.usage?.thinkingOutputTokens || 0).padStart(5)} call=${/<tool_call>|"arguments"/.test(text) ? "yes" : "no "} text=${JSON.stringify(text.slice(0, 22))}`,
    )
  } catch (err) {
    console.log(`${label.padEnd(34)} ERROR ${err.message.replace(/^agy-app: /, "").slice(0, 80)}`)
  }
}

const base = { model: M_HIGH, prompt: ASK }

console.log("--- no tools")
await run("M525 level 3", { ...base, thinkingLevel: 3 })
await run("M525 no level", { ...base })
await run("M528 level 100", { model: M_XHIGH, prompt: ASK, thinkingLevel: 100 })
await run("M528 level 3", { model: M_XHIGH, prompt: ASK, thinkingLevel: 3 })
await run("M528 no level", { model: M_XHIGH, prompt: ASK })

console.log("\n--- tools declared, strict protocol")
await run("M525 level 3", { ...base, thinkingLevel: 3, systemPrompt: TOOLS })
await run("M525 no level", { ...base, systemPrompt: TOOLS })
await run("M528 level 100", { model: M_XHIGH, prompt: ASK, thinkingLevel: 100, systemPrompt: TOOLS })
await run("M528 no level", { model: M_XHIGH, prompt: ASK, systemPrompt: TOOLS })

console.log("\n--- tools declared, thought allowed before the block")
await run("M525 level 3", { ...base, thinkingLevel: 3, systemPrompt: SOFT })
await run("M528 no level", { model: M_XHIGH, prompt: ASK, systemPrompt: SOFT })

console.log("\n--- include-thoughts guesses (unknown fields are ignored, so a change here is real)")
await run("includeThoughts", { ...base, thinkingLevel: 3, systemPrompt: TOOLS, includeThoughts: true })
await run("thinkingConfig.include", { ...base, thinkingLevel: 3, systemPrompt: TOOLS, thinkingConfig: { includeThoughts: true } })
await run("generationConfig", { ...base, thinkingLevel: 3, systemPrompt: TOOLS, generationConfig: { thinkingConfig: { includeThoughts: true } } })

await ls.stop()
