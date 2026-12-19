// End-to-end checks for tool calls the model writes without opening tags:
//   node tools/tool-calls.mjs
// A fake language server replays the observed Gemini Neon shape (two large bare
// JSON writes, each followed by </tool_call>) split across many stream chunks.
// The gateway must turn it into native tool calls on all three faces and never
// leak the protocol as text.

import http from "node:http"
import { createGateway } from "../server.mjs"
import { envelopeJSON } from "../connect.mjs"

const css = ":root {\n  color-scheme: dark;\n}\n" + "a { color: red; }\n".repeat(1800)
const raw = "\n\n\n"
  + JSON.stringify({ name: "write", arguments: { path: "page/style.css", content: css } }) + "</tool_call>\n"
  + JSON.stringify({ name: "write", arguments: { path: "page/app.js", content: "console.log('ok')\n" } }) + "</tool_call>"

let failed = 0
function check(label, ok, detail) {
  if (!ok) failed++
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`)
}

const fake = http.createServer(async (req, res) => {
  for await (const _ of req) {}
  if (req.url.endsWith("/GetAuthStatus")) {
    res.writeHead(200, { "Content-Type": "application/json" }).end("{}")
  } else if (req.url.endsWith("/GetAvailableModels")) {
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
      models: { "gemini-4-neon-high": { displayName: "Gemini 4 Neon", model: "MODEL_PLACEHOLDER_M532", thinkingLevel: 3 } },
    }))
  } else if (req.url.endsWith("/GetModelResponse")) {
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
      response: raw, usage: { inputTokens: 12, outputTokens: raw.length },
    }))
  } else if (req.url.endsWith("/StreamModelResponse")) {
    res.writeHead(200, { "Content-Type": "application/connect+json" })
    for (let i = 0; i < raw.length; i += 31) res.write(envelopeJSON({ deltaText: raw.slice(i, i + 31) }))
    res.write(envelopeJSON({ stopReason: "STOP_REASON_STOP" }))
    res.end()
  } else {
    res.writeHead(404).end()
  }
})
await new Promise((r) => fake.listen(0, "127.0.0.1", r))
const base = `http://127.0.0.1:${fake.address().port}`
const ls = { base, csrf: "test", start: async () => ls, healthy: async () => true }
const gateway = createGateway({ ls, log: (line) => console.error(line) })
await new Promise((r) => gateway.listen(0, "127.0.0.1", r))
const gw = `http://127.0.0.1:${gateway.address().port}`
const TOOLS = [{
  type: "function",
  function: { name: "write", description: "Write a file", parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } },
}]

async function sse(path, body) {
  const res = await fetch(`${gw}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: "gemini-4-neon-high", tools: TOOLS, ...body }) })
  const text = await res.text()
  const events = text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6))
    .filter((p) => p !== "[DONE]").flatMap((p) => { try { return [JSON.parse(p)] } catch { return [] } })
  return { status: res.status, text, events }
}

// OpenAI streaming
{
  const { status, text, events } = await sse("/v1/chat/completions", { stream: true, messages: [{ role: "user", content: "write the page files" }] })
  let content = ""
  const calls = []
  let finish = ""
  for (const e of events) {
    const c = e.choices?.[0] || {}
    content += c.delta?.content || ""
    calls.push(...(c.delta?.tool_calls || []))
    if (c.finish_reason) finish = c.finish_reason
  }
  check("openai status", status === 200, String(status))
  check("openai no leaked text", content === "" && !text.includes("</tool_call>"), JSON.stringify(content.slice(0, 80)))
  check("openai two tool_calls", calls.length === 2, calls.map((c) => c.function.name).join(","))
  check("openai first path", JSON.parse(calls[0]?.function.arguments || "{}").path === "page/style.css", calls[0]?.function.arguments?.slice(0, 80))
  check("openai css intact", JSON.parse(calls[0]?.function.arguments || "{}").content === css, String(JSON.parse(calls[0]?.function.arguments || "{}").content?.length))
  check("openai finish_reason", finish === "tool_calls", finish)
}

// Anthropic streaming
{
  const { status, events } = await sse("/v1/messages", {
    stream: true, max_tokens: 1024,
    tools: [{ name: "write", description: "Write a file", input_schema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } } }],
    messages: [{ role: "user", content: "write the page files" }],
  })
  let textDelta = ""
  const tools = []
  let open = null
  for (const e of events) {
    if (e.type === "content_block_start" && e.content_block?.type === "tool_use") open = { name: e.content_block.name, json: "" }
    if (e.type === "content_block_delta" && e.delta?.type === "text_delta") textDelta += e.delta.text
    if (e.type === "content_block_delta" && e.delta?.type === "input_json_delta" && open) open.json += e.delta.partial_json
    if (e.type === "content_block_stop" && open) { tools.push(open); open = null }
  }
  const stop = events.find((e) => e.type === "message_delta")?.delta?.stop_reason
  check("anthropic status", status === 200, String(status))
  check("anthropic no leaked text", textDelta === "", JSON.stringify(textDelta.slice(0, 80)))
  check("anthropic two tool_use", tools.length === 2 && tools.every((t) => t.name === "write"), tools.map((t) => t.name).join(","))
  check("anthropic css intact", JSON.parse(tools[0]?.json || "{}").content === css, String(tools[0]?.json?.length))
  check("anthropic stop_reason", stop === "tool_use", String(stop))
}

// Gemini streaming
{
  const { status, events } = await sse("/v1beta/models/gemini-4-neon-high:streamGenerateContent", {
    contents: [{ role: "user", parts: [{ text: "write the page files" }] }],
    tools: [{ functionDeclarations: [{ name: "write", description: "Write a file", parameters: { type: "OBJECT", properties: { path: { type: "STRING" }, content: { type: "STRING" } } } }] }],
  })
  const parts = events.flatMap((e) => e.candidates?.[0]?.content?.parts || [])
  const calls = parts.filter((p) => p.functionCall).map((p) => p.functionCall)
  const texts = parts.filter((p) => p.text).map((p) => p.text).join("")
  check("gemini status", status === 200, String(status))
  check("gemini no leaked text", texts === "", JSON.stringify(texts.slice(0, 80)))
  check("gemini two functionCall", calls.length === 2 && calls[0].name === "write", calls.map((c) => c.name).join(","))
  check("gemini css intact", calls[0]?.args?.content === css, String(calls[0]?.args?.content?.length))
}

// One-shot OpenAI / Anthropic
{
  const res = await fetch(`${gw}/v1/chat/completions`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: "gemini-4-neon-high", tools: TOOLS, messages: [{ role: "user", content: "write" }] }) })
  const j = await res.json()
  const msg = j.choices?.[0]?.message || {}
  check("one-shot openai two calls", msg.tool_calls?.length === 2, JSON.stringify(msg.content)?.slice(0, 80))
  check("one-shot openai no text", msg.content == null || msg.content === "", JSON.stringify(msg.content)?.slice(0, 80))
  check("one-shot openai css intact", JSON.parse(msg.tool_calls?.[0]?.function?.arguments || "{}").content === css, j.choices?.[0]?.finish_reason)
}

gateway.close()
fake.close()
console.log(failed ? `${failed} check(s) failed` : "TOOL CALLS OK")
process.exitCode = failed ? 1 : 0
