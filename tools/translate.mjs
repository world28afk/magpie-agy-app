// End-to-end checks for the translation layer, on all three faces:
//   node tools/translate.mjs
// What matters here:
//   1. the tool protocol never reaches a client as text (that was the bug: raw
//      JSON showed up in the transcript)
//   2. tool calls arrive as tool_calls / tool_use / functionCall instead
//   3. a history with tool calls and results replays without the model echoing
//      the protocol, and thinking still arrives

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

const TOOLS = [
  { type: "function", function: { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
  { type: "function", function: { name: "glob", description: "List files matching a pattern", parameters: { type: "object", properties: { pattern: { type: "string" } } } } },
]
const ASK = "Read C:\\tmp\\a.txt and C:\\tmp\\b.txt, then list *.md in C:\\tmp. Use the tools."

// the protocol must never show up in text a client sees
const LEAK = [/<tool_call>/i, /<\/tool_call>/i, /```tool_call/i, /"arguments"\s*:/i, /"name"\s*:\s*"(read|glob)"/i]

async function sse(path, body) {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
  const events = []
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
        events.push(JSON.parse(data))
      } catch {}
    }
  }
  return { status: res.status, events }
}

// ---- OpenAI streaming with tools (retried: the model may answer without calling)
{
  let events = []
  let status = 0
  for (let attempt = 1; attempt <= 3; attempt++) {
    ;({ status, events } = await sse("/v1/chat/completions", { model: "gemini-4-hydrogen", stream: true, tools: TOOLS, messages: [{ role: "user", content: ASK }] }))
    if (events.some((e) => e.choices?.[0]?.delta?.tool_calls)) break
  }
  let text = ""
  const calls = []
  let finish = ""
  for (const e of events) {
    const d = e.choices?.[0]?.delta || {}
    if (d.content) text += d.content
    if (d.tool_calls) calls.push(...d.tool_calls)
    if (e.choices?.[0]?.finish_reason) finish = e.choices[0].finish_reason
  }
  check("openai stream status", status === 200, String(status))
  check("openai stream no protocol text", !LEAK.some((re) => re.test(text)), JSON.stringify(text.slice(0, 120)))
  check("openai stream tool_calls", calls.length > 0, calls.map((c) => c.function.name).join(","))
  check("openai stream finish_reason", finish === "tool_calls", finish)
  check("openai stream args are JSON", calls.every((c) => { try { JSON.parse(c.function.arguments); return true } catch { return false } }))
}

// ---- Anthropic streaming with tools (retried for the same reason)
{
  let events = []
  let status = 0
  for (let attempt = 1; attempt <= 3; attempt++) {
    ;({ status, events } = await sse("/v1/messages", {
    model: "gemini-4-hydrogen",
    max_tokens: 1024,
    stream: true,
    tools: [
      { name: "read", description: "Read a file", input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
      { name: "glob", description: "List files", input_schema: { type: "object", properties: { pattern: { type: "string" } } } },
    ],
    messages: [{ role: "user", content: ASK }],
  }))
    if (events.some((e) => e.content_block_start?.content_block?.type === "tool_use")) break
  }
  let text = ""
  const toolBlocks = []
  let open = null
  for (const e of events) {
    if (e.type === "content_block_start" && e.content_block?.type === "tool_use") open = { name: e.content_block.name, json: "" }
    if (e.type === "content_block_delta" && e.delta?.type === "text_delta") text += e.delta.text
    if (e.type === "content_block_delta" && e.delta?.type === "input_json_delta" && open) open.json += e.delta.partial_json
    if (e.type === "content_block_stop" && open) {
      toolBlocks.push(open)
      open = null
    }
  }
  const stop = events.find((e) => e.type === "message_delta")?.delta?.stop_reason
  check("anthropic stream status", status === 200, String(status))
  check("anthropic stream no protocol text", !LEAK.some((re) => re.test(text)), JSON.stringify(text.slice(0, 120)))
  check("anthropic stream tool_use blocks", toolBlocks.length > 0, toolBlocks.map((t) => t.name).join(","))
  check("anthropic stream input_json valid", toolBlocks.every((t) => { try { JSON.parse(t.json || "{}"); return true } catch { return false } }))
  check("anthropic stream stop_reason", stop === "tool_use", String(stop))
}

// ---- a history that already has calls and results
{
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "gemini-4-hydrogen",
      tools: TOOLS,
      messages: [
        { role: "user", content: "Read C:\\tmp\\a.txt" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"C:\\\\tmp\\\\a.txt"}' } }] },
        { role: "tool", tool_call_id: "call_1", content: "hello world" },
        { role: "user", content: "What did the file say? Reply with the file's words only." },
      ],
    }),
  })
  const j = await res.json()
  const text = j.choices?.[0]?.message?.content || ""
  const echoed = /<tool_call>|\[earlier tool call\]|TOOL RESULT|tool_result/i.test(text)
  check("replay status", res.status === 200, String(res.status))
  check("replay no echoed protocol", !echoed, JSON.stringify(text.slice(0, 160)))
  check("replay read the result", /hello/i.test(text), JSON.stringify(text.slice(0, 80)))
}

// ---- Gemini face, one shot
{
  const res = await fetch(`${base}/v1beta/models/gemini-4-hydrogen:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: "Think step by step: 17*23? Reply with the number." }] }],
      tools: [{ functionDeclarations: [{ name: "read", description: "Read a file", parameters: { type: "OBJECT", properties: { path: { type: "STRING" } } } }] }],
    }),
  })
  const j = await res.json()
  const parts = j.candidates?.[0]?.content?.parts || []
  check("gemini status", res.status === 200, String(res.status))
  check("gemini parts shape", parts.length > 0 && parts.every((p) => p.text !== undefined || p.functionCall), JSON.stringify(parts).slice(0, 120))
  check("gemini usage", Number(j.usageMetadata?.totalTokenCount) > 0, JSON.stringify(j.usageMetadata || {}))
}

server.close()
await ls.stop()
console.log(failed ? `${failed} check(s) failed` : "TRANSLATE OK")
process.exitCode = failed ? 1 : 0
