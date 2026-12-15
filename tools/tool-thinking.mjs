// Does a turn that declares tools still reason?
//   node tools/tool-thinking.mjs
// The protocol asks for the call and nothing else, so this checks whether the
// model still writes a thought (deltaThinking) and whether the LS reports
// thinkingOutputTokens for it.

import { LanguageServer } from "../ls.mjs"
import { createGateway } from "../server.mjs"
import { unary } from "../connect.mjs"
import { fromOpenAI, renderForLs, conversationOf } from "../translate.mjs"

const log = (l) => console.error(l)
const ls = new LanguageServer({ log })
const server = createGateway({ ls, log })
await new Promise((r) => server.listen(0, "127.0.0.1", r))
const base = `http://127.0.0.1:${server.address().port}`

const TOOLS = [
  { type: "function", function: { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
]
const ASK =
  "There are three files: a.txt, b.txt and c.txt. Exactly one contains the word ZEPHYR. Read them with the tool until you find it, then say which file it was."

async function streamReasoning(body) {
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, stream: true }),
  })
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ""
  let thinking = ""
  let text = ""
  const calls = []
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
  return { thinking, text, calls }
}

// 1) streaming, with tools
{
  const r = await streamReasoning({ model: "gemini-4-hydrogen", tools: TOOLS, messages: [{ role: "user", content: ASK }] })
  console.log(`stream+tools : thinking=${r.thinking.length} text=${JSON.stringify(r.text.slice(0, 40))} calls=${r.calls.map((c) => c.function.name).join(",") || "-"}`)
}

// 2) streaming, without tools, same question
{
  const r = await streamReasoning({ model: "gemini-4-hydrogen", messages: [{ role: "user", content: ASK }] })
  console.log(`stream-only  : thinking=${r.thinking.length} text=${JSON.stringify(r.text.slice(0, 40))}`)
}

// 3) what the LS itself reports for a tools-shaped request (one shot, usage)
{
  const ir = fromOpenAI({ model: "gemini-4-hydrogen", tools: TOOLS, messages: [{ role: "user", content: ASK }] })
  const { request } = renderForLs(ir, { model: "MODEL_PLACEHOLDER_M525", thinkingLevel: 3, conversationId: conversationOf({}, ir) })
  for (let i = 1; i <= 3; i++) {
    const out = await unary(ls.base, ls.csrf, "GetModelResponse", request)
    console.log(
      `unary try${i}   : thinking=${String(out.thinking || "").length} thinkTok=${out.usage?.thinkingOutputTokens} calls=${/tool_call/.test(out.response || "") ? "yes" : "no"} text=${JSON.stringify(String(out.response || "").slice(0, 30))}`,
    )
  }
}

server.close()
await ls.stop()
