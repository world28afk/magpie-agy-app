// The force_thinking switch, end to end:
//   node tools/force-thinking.mjs
// Two gateways over the same language server — one with the switch off (the
// default), one on — and the same tool-requiring turn through each. Prints what
// a client would see: reasoning length, answer text, calls.

import { LanguageServer } from "../ls.mjs"
import { createGateway } from "../server.mjs"

const log = (l) => console.error(l)
const ls = new LanguageServer({ log })
await ls.start()

const TOOLS = [
  { type: "function", function: { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } } },
]
const ASK = "Read C:\\tmp\\a.txt with the read tool, then stop."

async function turn(forceThinking) {
  const server = createGateway({ ls, log, forceThinking: () => forceThinking })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  const base = `http://127.0.0.1:${server.address().port}`
  let thinking = ""
  let text = ""
  const calls = []
  for (let attempt = 1; attempt <= 3; attempt++) {
    thinking = ""
    text = ""
    calls.length = 0
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gemini-4-hydrogen", stream: true, tools: TOOLS, messages: [{ role: "user", content: ASK }] }),
    })
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    let buf = ""
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += dec.decode(value)
      const parts = buf.split("\n\n")
      buf = parts.pop() ?? ""
      for (const p of parts) {
        const line = p.split("\n").find((l) => l.startsWith("data: "))
        if (!line) continue
        const data = line.slice(6)
        if (data === "[DONE]") continue
        try {
          const j = JSON.parse(data)
          const d = j.choices?.[0]?.delta || {}
          if (d.reasoning_content) thinking += d.reasoning_content
          if (d.content) text += d.content
          if (d.tool_calls) calls.push(...d.tool_calls)
        } catch {}
      }
    }
    if (calls.length && thinking.trim()) break
  }
  server.close()
  return { thinking, text, calls }
}

const off = await turn(false)
const on = await turn(true)

console.log(`switch off : reasoning=${off.thinking.length} text=${JSON.stringify(off.text.slice(0, 30))} calls=${off.calls.length}`)
console.log(`switch on  : reasoning=${on.thinking.length} text=${JSON.stringify(on.text.slice(0, 30))} calls=${on.calls.length}`)
if (on.thinking) console.log(`on reasoning: ${JSON.stringify(on.thinking.slice(0, 120))}`)

let failed = 0
function check(label, ok, detail) {
  if (!ok) failed++
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`)
}
check("both variants still call the tool", off.calls.length > 0 && on.calls.length > 0, `${off.calls.length}/${on.calls.length}`)
check("forced thinking produces reasoning", on.thinking.trim().length > 20, `${on.thinking.length} chars`)
check("forced reasoning never leaks into text", !/<reasoning>|<\/reasoning>/.test(on.text), JSON.stringify(on.text.slice(0, 40)))
check("off leaves the transcript clean", !/<reasoning>|<tool_call>/.test(off.text), JSON.stringify(off.text.slice(0, 40)))

await ls.stop()
console.log(failed ? `${failed} check(s) failed` : "FORCE-THINKING OK")
process.exitCode = failed ? 1 : 0
