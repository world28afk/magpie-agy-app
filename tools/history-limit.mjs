// Checks for long histories and deterministic language_server limits:
//   node tools/history-limit.mjs
// A fake LS records every GetModelResponseRequest and rejects nothing itself,
// except in `limit` mode where it replays the LS validation error. The gateway
// must fold >256 messages before sending, preserve old and recent content, and
// surface the validation error as a non-retryable 400 rather than 429.

import http from "node:http"
import { createGateway } from "../server.mjs"
import { envelopeJSON } from "../connect.mjs"
import { fromOpenAI, compactLinesForRequest, MAX_LS_MESSAGE_ITEMS } from "../translate.mjs"

let failed = 0
function check(label, ok, detail) {
  if (!ok) failed++
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`)
}

let mode = "ok"
const seen = []
const fake = http.createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const body = Buffer.concat(chunks)
  if (req.url.endsWith("/GetAuthStatus")) {
    res.writeHead(200, { "Content-Type": "application/json" }).end("{}")
  } else if (req.url.endsWith("/GetAvailableModels")) {
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
      models: { "gemini-4-neon-high": { displayName: "Gemini 4 Neon", model: "MODEL_PLACEHOLDER_M532", thinkingLevel: 3 } },
    }))
  } else if (req.url.endsWith("/StreamModelResponse")) {
    const request = JSON.parse(body.subarray(5).toString("utf8"))
    seen.push(request)
    if (mode === "limit") {
      res.writeHead(429, { "Content-Type": "application/json" }).end(JSON.stringify({
        code: "resource_exhausted",
        message: "resource_exhausted: messages exceeds maximum of 256 items",
      }))
      return
    }
    res.writeHead(200, { "Content-Type": "application/connect+json" })
    res.write(envelopeJSON({ deltaText: "OK" }))
    res.write(envelopeJSON({ stopReason: "STOP_REASON_STOP" }))
    res.end()
  } else {
    res.writeHead(404).end()
  }
})
await new Promise((r) => fake.listen(0, "127.0.0.1", r))
const base = `http://127.0.0.1:${fake.address().port}`
const ls = { base, csrf: "test", start: async () => ls, healthy: async () => true }
const gateway = createGateway({ ls, log: () => {} })
await new Promise((r) => gateway.listen(0, "127.0.0.1", r))
const gw = `http://127.0.0.1:${gateway.address().port}`
const MODEL = "gemini-4-neon-high"
const READ = [{
  type: "function",
  function: { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
}]

async function streamChat(path, body) {
  const res = await fetch(`${gw}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: MODEL, ...body }) })
  const text = await res.text()
  let content = ""
  for (const line of text.split("\n")) {
    if (!line.startsWith("data: ")) continue
    const p = line.slice(6).trim()
    if (p === "[DONE]") continue
    try {
      const j = JSON.parse(p)
      content += j.choices?.[0]?.delta?.content || ""
    } catch {}
  }
  return { status: res.status, text, content }
}

// Unit boundary: exactly 256 stays untouched, 257 folds while keeping roles alternate.
{
  const exact = Array.from({ length: MAX_LS_MESSAGE_ITEMS }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant", who: i % 2 === 0 ? "User" : "Assistant", text: `m${i}`,
  }))
  const same = compactLinesForRequest(exact)
  check("256 lines untouched", same === exact && same.length === 256, String(same.length))
  const over = compactLinesForRequest([...exact, { role: "user", who: "User", text: "one more" }])
  check("257 lines folded under limit", over.length <= 256, String(over.length))
  check("folded lines keep first user role", over[0].role === "user", over[0].role)
  check("folded oldest content kept", over[0].text.includes("m0") && over[0].text.includes("m1"), over[0].text.slice(0, 80))
  check("middle content kept", over.some((line) => line.text.includes("m255")), "m255")
  check("folded latest content kept", over.at(-1).text === "one more", over.at(-1).text)
  let alternating = true
  for (let i = 1; i < over.length; i++) if (over[i].role === over[i - 1].role) alternating = false
  check("folded roles alternate", alternating, over.map((x) => x.role[0]).join(""))
}

// OpenAI with 140 tool rounds (281 RPC messages): folded before the fake LS sees it.
{
  mode = "ok"
  seen.length = 0
  const messages = [{ role: "user", content: "EARLY_FACT_ALPHA seed" }]
  for (let i = 0; i < 140; i++) {
    messages.push({ role: "assistant", content: null, tool_calls: [{ id: `call_${i}`, type: "function", function: { name: "read", arguments: JSON.stringify({ path: `f${i}.js` }) } }] })
    messages.push({ role: "tool", tool_call_id: `call_${i}`, name: "read", content: `TOOL_RESULT_${i}` })
  }
  messages.push({ role: "user", content: "LATEST_QUESTION reply OK" })
  const ir = fromOpenAI({ messages, tools: READ })
  check("IR before folding is over 256", ir.messages.length > 256, String(ir.messages.length))
  const result = await streamChat("/v1/chat/completions", { stream: true, tools: READ, messages })
  check("long OpenAI stream is 200", result.status === 200, String(result.status))
  check("long OpenAI stream text", result.content === "OK", JSON.stringify(result.content))
  const sent = seen.at(-1)?.messages || []
  check("OpenAI sent messages <= 256", sent.length > 0 && sent.length <= 256, String(sent.length))
  check("OpenAI ends with user", sent.at(-1)?.role === "GET_MODEL_RESPONSE_MESSAGE_ROLE_USER", sent.at(-1)?.role)
  check("OpenAI early fact preserved", sent[0]?.text.includes("EARLY_FACT_ALPHA"), sent[0]?.text.slice(0, 100))
  check("OpenAI old tool call preserved", sent[0]?.text.includes("<tool_call>") && sent[0]?.text.includes("call_0"), sent[0]?.text.slice(0, 160))
  check("OpenAI old tool result preserved", sent[0]?.text.includes("TOOL_RESULT_0"), sent[0]?.text.slice(0, 160))
  check("OpenAI latest question preserved", sent.at(-1)?.text.includes("LATEST_QUESTION"), sent.at(-1)?.text?.slice(0, 100))
}

// Anthropic with 140 assistant/user rounds (281 messages) also folds.
{
  seen.length = 0
  const messages = [{ role: "user", content: "EARLY_ANTHRO" }]
  for (let i = 0; i < 140; i++) {
    messages.push({ role: "assistant", content: `answer ${i}` })
    messages.push({ role: "user", content: `followup ${i}` })
  }
  messages.push({ role: "user", content: "LATEST_ANTHRO" })
  const result = await streamChat("/v1/messages", { stream: true, max_tokens: 64, messages })
  check("long Anthropic stream is 200", result.status === 200, String(result.status))
  check("long Anthropic stream event", result.text.includes("text_delta") && result.text.includes("message_stop"), result.text.slice(0, 80))
  const sent = seen.at(-1)?.messages || []
  check("Anthropic sent messages <= 256", sent.length > 0 && sent.length <= 256, String(sent.length))
  check("Anthropic early content preserved", sent[0]?.text.includes("EARLY_ANTHRO"), sent[0]?.text?.slice(0, 90))
  check("Anthropic latest content preserved", sent.at(-1)?.text.includes("LATEST_ANTHRO"), sent.at(-1)?.text?.slice(0, 90))
}

// Exactly 256 from the client passes through without folding.
{
  seen.length = 0
  const messages = Array.from({ length: 256 }, (_, i) => ({ role: i % 2 === 0 ? "assistant" : "user", content: `m${i}` }))
  const result = await streamChat("/v1/chat/completions", { stream: true, messages })
  check("exact 256 request is 200", result.status === 200, String(result.status))
  check("exact 256 not folded", seen.at(-1)?.messages?.length === 256 && !seen.at(-1).messages[0].text.includes("compacted by agy-app"), String(seen.at(-1)?.messages?.length))
}

// Deterministic LS validation error must be 400, not 429.
{
  mode = "limit"
  const res = await fetch(`${gw}/v1/chat/completions`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: MODEL, stream: true, messages: [{ role: "user", content: "hi" }] }),
  })
  const text = await res.text()
  check("LS message-limit validation maps to 400", res.status === 400, String(res.status))
  check("validation error is not 429", res.status !== 429, String(res.status))
  check("validation error keeps cause", /messages exceeds maximum of 256/i.test(text), text.slice(0, 160))
}

gateway.close()
fake.close()
console.log(failed ? `${failed} check(s) failed` : "HISTORY LIMIT OK")
process.exitCode = failed ? 1 : 0
