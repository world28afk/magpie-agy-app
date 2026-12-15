// A Markdown code fence in a normal answer must survive the stream filter:
//   node tools/fences.mjs
// The filter only looks for the tool protocol when the request declared tools,
// and even then a ``` that isn't ```tool_call is passed straight through.

import { LanguageServer } from "../ls.mjs"
import { createGateway } from "../server.mjs"

const log = (l) => console.error(l)
const ls = new LanguageServer({ log })
const server = createGateway({ ls, log })
await new Promise((r) => server.listen(0, "127.0.0.1", r))
const base = `http://127.0.0.1:${server.address().port}`

let failed = 0
function check(label, ok, detail) {
  if (!ok) failed++
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`)
}

async function streamText(body) {
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, stream: true }),
  })
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ""
  let text = ""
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
        text += j.choices?.[0]?.delta?.content || ""
      } catch {}
    }
  }
  return text
}

const ASK = "Show me a Python hello world in a fenced code block, then one sentence about it. No tools."

// no tools declared at all
{
  const text = await streamText({ model: "gemini-4-hydrogen", messages: [{ role: "user", content: ASK }] })
  check("fence without tools survives", /```/.test(text), JSON.stringify(text.slice(0, 80)))
  check("fence body survives", /print\s*\(/.test(text), (text.match(/print\s*\([^)]*\)/) || ["(none)"])[0])
}

// tools declared, but the answer is prose + a fence, not a call
{
  const tools = [{ type: "function", function: { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } } }]
  const text = await streamText({ model: "gemini-4-hydrogen", tools, messages: [{ role: "user", content: ASK }] })
  check("fence survives with tools declared", /```/.test(text), JSON.stringify(text.slice(0, 80)))
  check("fence body survives with tools declared", /print\s*\(/.test(text), (text.match(/print\s*\([^)]*\)/) || ["(none)"])[0])
  check("no call invented", !/"name"\s*:\s*"read"/.test(text), JSON.stringify(text.slice(0, 120)))
}

server.close()
await ls.stop()
console.log(failed ? `${failed} check(s) failed` : "FENCES OK")
process.exitCode = failed ? 1 : 0
