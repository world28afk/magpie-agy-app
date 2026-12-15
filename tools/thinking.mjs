// Reasoning has to come through both faces: OpenAI's `reasoning_content` and
// Anthropic's `thinking` block.   node tools/thinking.mjs
//
// The language server only hands over a thought when the model wrote one down
// for this turn (`usage.thinkingOutputTokens` can be non-zero with no text), so
// each shape is retried until the model produces one — up to three times — and
// the attempt count is printed. A shape that never carries the text fails.

import { LanguageServer } from "../ls.mjs"
import { createGateway } from "../server.mjs"

const log = (l) => console.error(l)
const ls = new LanguageServer({ log })
await ls.start()
const server = createGateway({ ls, log })
await new Promise((r) => server.listen(0, "127.0.0.1", r))
const base = `http://127.0.0.1:${server.address().port}`

const PROMPT = "Think step by step: what is 17*23? Answer with the number."
const MODEL = "gemini-4-hydrogen"
const TRIES = 3

let failed = 0
function check(label, ok, detail) {
  if (!ok) failed++
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`)
}

async function sse(path, body, headers = {}) {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  })
  if (!res.ok) return { status: res.status, events: [], raw: await res.text() }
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
    for (const part of parts) {
      const lines = part.split("\n")
      const event = lines.find((l) => l.startsWith("event: "))?.slice(7)
      const data = lines.find((l) => l.startsWith("data: "))?.slice(6)
      if (!data || data === "[DONE]") continue
      let json = null
      try {
        json = JSON.parse(data)
      } catch {}
      events.push({ event, json })
    }
  }
  return { status: res.status, events }
}

// retry asks again while the model didn't write a thought this time.
async function retry(run) {
  let last = null
  for (let attempt = 1; attempt <= TRIES; attempt++) {
    last = await run()
    if (last.reasoning.length > 0) return { ...last, attempt }
  }
  return { ...last, attempt: TRIES }
}

// ---- OpenAI, streaming
{
  const r = await retry(async () => {
    const { status, events } = await sse("/v1/chat/completions", {
      model: MODEL,
      stream: true,
      messages: [{ role: "user", content: PROMPT }],
    })
    const reasoning = events.map((e) => e.json?.choices?.[0]?.delta?.reasoning_content || "").join("")
    const content = events.map((e) => e.json?.choices?.[0]?.delta?.content || "").join("")
    const firstThought = events.findIndex((e) => e.json?.choices?.[0]?.delta?.reasoning_content)
    const firstText = events.findIndex((e) => e.json?.choices?.[0]?.delta?.content)
    return { status, reasoning, content, firstThought, firstText }
  })
  check("openai stream status", r.status === 200, String(r.status))
  check("openai stream reasoning_content", r.reasoning.length > 20, `${r.reasoning.length} chars (${r.attempt} try)`)
  check("openai stream content", r.content.trim().length > 0, `${r.content.trim().length} chars`)
  check("openai stream reasoning before content", r.firstThought >= 0 && r.firstThought <= r.firstText, `thought@${r.firstThought} text@${r.firstText}`)
}

// ---- OpenAI, one shot
{
  const r = await retry(async () => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: PROMPT }] }),
    })
    const j = await res.json()
    const msg = j.choices?.[0]?.message || {}
    return { status: res.status, reasoning: msg.reasoning_content || "", usage: j.usage || {} }
  })
  check("openai unary status", r.status === 200, String(r.status))
  check("openai unary reasoning_content", r.reasoning.length > 20, `${r.reasoning.length} chars (${r.attempt} try)`)
  check("openai unary usage.reasoning_tokens", Number(r.usage?.completion_tokens_details?.reasoning_tokens) > 0, String(r.usage?.completion_tokens_details?.reasoning_tokens))
}

// ---- Anthropic, streaming
{
  const r = await retry(async () => {
    const { status, events } = await sse(
      "/v1/messages",
      { model: MODEL, max_tokens: 1024, stream: true, messages: [{ role: "user", content: PROMPT }] },
      { "anthropic-version": "2023-06-01" },
    )
    const starts = events.filter((e) => e.event === "content_block_start").map((e) => ({ index: e.json.index, type: e.json.content_block?.type }))
    const reasoning = events.filter((e) => e.json?.delta?.type === "thinking_delta").map((e) => e.json.delta.thinking).join("")
    const texts = events.filter((e) => e.json?.delta?.type === "text_delta").map((e) => e.json.delta.text).join("")
    const stops = events.filter((e) => e.event === "content_block_stop").length
    const stop = events.some((e) => e.event === "message_stop")
    return { status, starts, reasoning, texts, stops, stop }
  })
  check("anthropic stream status", r.status === 200, String(r.status))
  check("anthropic stream thinking block first", r.starts[0]?.type === "thinking", JSON.stringify(r.starts))
  check("anthropic stream thinking_delta", r.reasoning.length > 20, `${r.reasoning.length} chars (${r.attempt} try)`)
  check("anthropic stream text_delta", r.texts.trim().length > 0, `${r.texts.trim().length} chars`)
  check("anthropic stream every block stopped", r.stops === r.starts.length, `${r.stops}/${r.starts.length}`)
  check("anthropic stream message_stop", r.stop)
}

// ---- Anthropic, one shot
{
  const r = await retry(async () => {
    const res = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: MODEL, max_tokens: 1024, messages: [{ role: "user", content: PROMPT }] }),
    })
    const j = await res.json()
    const block = (j.content || []).find((b) => b.type === "thinking")
    return { status: res.status, reasoning: block?.thinking || "", signature: block?.signature || "", types: (j.content || []).map((b) => b.type), usage: j.usage || {} }
  })
  check("anthropic unary status", r.status === 200, String(r.status))
  check("anthropic unary thinking block", r.reasoning.length > 20, `${JSON.stringify(r.types)} (${r.attempt} try)`)
  check("anthropic unary thinking signature", Boolean(r.signature), `${r.signature.length} chars`)
  check("anthropic unary usage.reasoning_tokens", Number(r.usage?.reasoning_tokens) > 0, String(r.usage?.reasoning_tokens))
}

server.close()
await ls.stop()
console.log(failed ? `${failed} check(s) failed` : "THINKING OK")
process.exitCode = failed ? 1 : 0
