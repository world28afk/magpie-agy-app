// One HTTP server, two faces: OpenAI /v1/chat/completions and Anthropic
// /v1/messages, both answered by the Antigravity App's own language server
// through LanguageServerService/StreamModelResponse (streaming) and
// /GetModelResponse (one shot, and the only call that reports usage).
//
// Prompt caching: Google caches the *prefix* of a conversation. Every request
// therefore carries the conversation from the start, byte-identical up to the
// last turn, plus a conversationId derived from the conversation's own prefix
// so the server-side cache key stays the same across turns. That is the same
// thing the App's chat does; nothing here rebuilds or reorders history.

import { createHash, randomUUID } from "node:crypto"
import http from "node:http"
import { stream, unary } from "./connect.mjs"
import { FALLBACK_MODELS, effortOf, resolveModel, fetchCatalog } from "./models.mjs"

const ROLE_USER = "GET_MODEL_RESPONSE_MESSAGE_ROLE_USER"
const ROLE_MODEL = "GET_MODEL_RESPONSE_MESSAGE_ROLE_MODEL"

const TOOL_PROTOCOL = `\n\n# Tool protocol
You can call the tools listed below. To call one, answer with a single fenced block:

\`\`\`tool_call
{"name":"<tool name>","arguments":{...}}
\`\`\`

Emit one block per call, nothing after them, and no other prose in that answer.
Once the results come back they appear as user messages beginning with "TOOL RESULT".
`

function sha(text) {
  return createHash("sha256").update(text).digest("hex")
}

function estimateTokens(text) {
  if (!text) return 0
  let n = 0
  for (const ch of text) n += ch.charCodeAt(0) > 0x2e80 ? 1 : 0.27
  return Math.max(1, Math.round(n))
}

// ---------------------------------------------------------------- media

function dataUrlParts(url) {
  const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(url || "")
  if (!m) return null
  const mimeType = m[1] || "application/octet-stream"
  const data = m[2] ? m[3] : Buffer.from(decodeURIComponent(m[3]), "utf8").toString("base64")
  return { mimeType, inlineData: data }
}

function mediaOfAnthropic(block) {
  if (block.type !== "image" || !block.source) return null
  if (block.source.type === "base64") return { mimeType: block.source.media_type, inlineData: block.source.data }
  if (block.source.type === "url") return dataUrlParts(block.source.url)
  return null
}

function mediaOfOpenAI(part) {
  if (!part || (part.type !== "image_url" && part.type !== "input_image")) return null
  const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url
  return dataUrlParts(url)
}

// ---------------------------------------------------------------- requests

// fromAnthropic flattens one Anthropic Messages request into the shapes
// StreamModelResponse takes.
export function fromAnthropic(body) {
  const media = []
  const messages = []
  const systemParts = []
  if (typeof body.system === "string") systemParts.push(body.system)
  else if (Array.isArray(body.system)) for (const b of body.system) if (b.type === "text") systemParts.push(b.text)

  for (const msg of body.messages || []) {
    const texts = []
    if (typeof msg.content === "string") texts.push(msg.content)
    else
      for (const block of msg.content || []) {
        if (block.type === "text") texts.push(block.text)
        else if (block.type === "image") {
          const m = mediaOfAnthropic(block)
          if (m) media.push(m)
        } else if (block.type === "tool_result") {
          const inner = Array.isArray(block.content)
            ? block.content.map((c) => (c.type === "text" ? c.text : "[image]")).join("\n")
            : block.content
          texts.push(`TOOL RESULT (${block.tool_use_id}):\n${inner ?? ""}`)
        } else if (block.type === "tool_use") {
          texts.push(`[earlier tool call] ${block.name} ${JSON.stringify(block.input ?? {})}`)
        }
      }
    const text = texts.join("\n").trim()
    if (!text && msg.role !== "assistant") continue
    messages.push({ role: msg.role === "assistant" ? ROLE_MODEL : ROLE_USER, text })
  }
  return { system: systemParts.join("\n\n"), messages, media, tools: body.tools || [] }
}

export function fromOpenAI(body) {
  const media = []
  const messages = []
  const systemParts = []
  for (const msg of body.messages || []) {
    if (msg.role === "system" || msg.role === "developer") {
      if (typeof msg.content === "string") systemParts.push(msg.content)
      else for (const p of msg.content || []) if (p.type === "text") systemParts.push(p.text)
      continue
    }
    const texts = []
    if (typeof msg.content === "string") texts.push(msg.content)
    else
      for (const part of msg.content || []) {
        if (part.type === "text") texts.push(part.text)
        else {
          const m = mediaOfOpenAI(part)
          if (m) media.push(m)
        }
      }
    if (msg.role === "tool") texts.unshift(`TOOL RESULT (${msg.tool_call_id}):`)
    for (const call of msg.tool_calls || []) texts.push(`[earlier tool call] ${call.function?.name} ${call.function?.arguments}`)
    const text = texts.join("\n").trim()
    if (!text) continue
    messages.push({ role: msg.role === "assistant" ? ROLE_MODEL : ROLE_USER, text })
  }
  const tools = (body.tools || []).map((t) =>
    t.type === "function" ? t.function : { name: t.name, description: t.description, parameters: t.parameters },
  )
  return { system: systemParts.join("\n\n"), messages, media, tools }
}

export function toolBlock(tools) {
  if (!tools.length) return ""
  const listing = tools.map((t) => `- ${t.name}: ${t.description || ""}\n  arguments: ${JSON.stringify(t.parameters || { type: "object", properties: {} })}`)
  return `${TOOL_PROTOCOL}\n# Tools\n${listing.join("\n")}\n`
}

// build turns a flattened request into a GetModelResponseRequest. Media can't
// travel beside structured messages (the server refuses that pair), so a turn
// that carries an image goes as one prompt with the roles written out.
export function build(body, { model, thinkingLevel, conversationId, tools, effortNote }) {
  const system = [body.system, effortNote].filter(Boolean).join("\n\n") + toolBlock(tools)
  const req = { model, thinkingLevel, conversationId }
  if (system.trim()) req.systemPrompt = system
  if (body.media.length) {
    const transcript = body.messages
      .map((m) => `${m.role === ROLE_MODEL ? "Assistant" : "User"}: ${m.text}`)
      .join("\n\n")
    req.prompt = transcript
    req.media = body.media
  } else if (body.messages.length === 1 && body.messages[0].role === ROLE_USER) {
    req.prompt = body.messages[0].text
  } else {
    req.messages = body.messages
  }
  return req
}

// conversationOf is the cache scope: the same conversation always names the
// same id, a new one never reuses somebody else's.
export function conversationOf(headers, system, messages) {
  const given = headers["x-conversation-id"] || headers["x-magpie-session"] || headers["x-client-request-id"]
  if (given) return `magpie-${sha(String(given)).slice(0, 24)}`
  const first = messages.find((m) => m.role === ROLE_USER)?.text || ""
  return `magpie-${sha(`${system}\u0000${first}`).slice(0, 24)}`
}

// ---------------------------------------------------------------- tool calls

const TOOL_BLOCK = /```tool_call\s*\n([\s\S]*?)```/g

export function extractToolCalls(text) {
  const calls = []
  let rest = text
  for (const m of text.matchAll(TOOL_BLOCK)) {
    let parsed = null
    try {
      parsed = JSON.parse(m[1].trim())
    } catch {}
    const list = Array.isArray(parsed) ? parsed : parsed ? [parsed] : []
    for (const one of list) {
      if (!one?.name) continue
      calls.push({ id: `call_${randomUUID().replace(/-/g, "").slice(0, 20)}`, name: one.name, arguments: one.arguments ?? one.args ?? {} })
    }
    rest = rest.replace(m[0], "")
  }
  return { calls, rest: rest.trim() }
}

// ---------------------------------------------------------------- server

export function createGateway({ ls, log = () => {}, getCatalog = () => null, onCatalog = () => {} }) {
  let catalog = null

  async function ensure() {
    await ls.start()
    if (!(await ls.healthy())) {
      log("agy-app: the language server stopped answering; starting another")
      await ls.reload()
    }
    if (!catalog) {
      try {
        catalog = await fetchCatalog(ls)
        if (catalog) onCatalog(catalog)
      } catch (err) {
        log(`agy-app: model catalog unavailable (${err.message}); using the built-in table`)
      }
    }
    return ls
  }

  const list = () => catalog || FALLBACK_MODELS

  async function handleChat(req, res, raw, kind) {
    const body = raw
    const flat = kind === "anthropic" ? fromAnthropic(body) : fromOpenAI(body)
    const wanted = body.model || ""
    // the thinking level: the client's own effort (OpenAI's reasoning_effort,
    // Anthropic's thinking budget, magpie's x-magpie-effort) or the level the
    // requested id names
    const effort = effortOf(body, req.headers)
    const { entry, level, model, thinkingLevel } = resolveModel(list(), wanted.replace(/^agy-app\//, ""), effort)
    const conversationId = conversationOf(req.headers, flat.system, flat.messages)
    const request = build(flat, {
      model,
      thinkingLevel,
      conversationId,
      tools: Array.isArray(flat.tools) ? flat.tools : [],
      effortNote: "",
    })
    void entry
    void level
    await ensure()
    log(
      `agy-app: turn model=${wanted} effort=${JSON.stringify(effort || "")} level=${level || "-"} → ${model} (thinkingLevel ${thinkingLevel}) stream=${body.stream === true} kind=${kind}`,
    )

    const wantStream = kind === "anthropic" ? body.stream === true : body.stream === true
    const id = kind === "anthropic" ? `msg_${randomUUID().replace(/-/g, "")}` : `chatcmpl-${randomUUID().replace(/-/g, "")}`
    const created = Math.floor(Date.now() / 1000)

    if (!wantStream) {
      const out = await unary(ls.base, ls.csrf, "GetModelResponse", request, { timeoutMs: 600_000 })
      const text = out?.response ?? ""
      const { calls, rest } = flat.tools.length || body.tools?.length ? extractToolCalls(text) : { calls: [], rest: text }
      const usage = out?.usage || {}
      const inputTokens = Number(usage.inputTokens) || estimateTokens(JSON.stringify(request))
      const outputTokens = Number(usage.responseOutputTokens || usage.outputTokens) || estimateTokens(text)
      const thinking = typeof out?.thinking === "string" ? out.thinking : ""
      const reasoningTokens = Number(usage.thinkingOutputTokens) || (thinking ? estimateTokens(thinking) : 0)
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" })
      if (kind === "anthropic") {
        const content = []
        // the reasoning comes first, as its own block; its signature is what the
        // App's own responses carry so a client can hand it back unchanged
        if (thinking) content.push({ type: "thinking", thinking, signature: typeof out?.thinkingSignature === "string" ? out.thinkingSignature : "" })
        if (rest) content.push({ type: "text", text: rest })
        for (const c of calls) content.push({ type: "tool_use", id: c.id, name: c.name, input: c.arguments })
        if (!content.length) content.push({ type: "text", text: "" })
        res.end(
          JSON.stringify({
            id,
            type: "message",
            role: "assistant",
            model: wanted,
            content,
            stop_reason: calls.length ? "tool_use" : "end_turn",
            stop_sequence: null,
            usage: {
              input_tokens: inputTokens,
              output_tokens: outputTokens,
              ...(reasoningTokens ? { reasoning_tokens: reasoningTokens } : {}),
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
            magpie_usage_state: "reported",
          }),
        )
      } else {
        res.end(
          JSON.stringify({
            id,
            object: "chat.completion",
            created,
            model: wanted,
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: rest || null,
                  ...(thinking ? { reasoning_content: thinking } : {}),
                  ...(calls.length
                    ? { tool_calls: calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.arguments) } })) }
                    : {}),
                },
                finish_reason: calls.length ? "tool_calls" : "stop",
              },
            ],
            usage: {
              prompt_tokens: inputTokens,
              completion_tokens: outputTokens,
              total_tokens: inputTokens + outputTokens,
              ...(reasoningTokens ? { completion_tokens_details: { reasoning_tokens: reasoningTokens } } : {}),
              prompt_tokens_details: { cached_tokens: 0 },
            },
          }),
        )
      }
      return
    }

    res.writeHead(200, {
      "Content-Type": kind === "anthropic" ? "text/event-stream; charset=utf-8" : "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    })
    const send = (event, data) => {
      if (event) res.write(`event: ${event}\n`)
      res.write(`data: ${JSON.stringify(data)}\n\n`)
    }
    let text = ""
    let thinking = ""
    // Anthropic's stream is a list of indexed content blocks: reasoning comes as
    // a "thinking" block before the answer's "text" block, and a tool call is one
    // more block after it. OpenAI's stream takes both as deltas of one message
    // ("reasoning_content" then "content"), so only the Anthropic face needs the
    // block bookkeeping.
    let blockIndex = -1
    let openBlock = ""
    const openAnthropicBlock = (type) => {
      if (openBlock === type) return false
      if (openBlock) send("content_block_stop", { type: "content_block_stop", index: blockIndex })
      blockIndex++
      openBlock = type
      send("content_block_start", {
        type: "content_block_start",
        index: blockIndex,
        content_block: type === "thinking" ? { type: "thinking", thinking: "", signature: "" } : { type: "text", text: "" },
      })
      return true
    }
    if (kind === "anthropic") {
      send("message_start", {
        type: "message_start",
        message: { id, type: "message", role: "assistant", model: wanted, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: estimateTokens(JSON.stringify(request)), output_tokens: 0 } },
      })
    } else {
      send(null, { id, object: "chat.completion.chunk", created, model: wanted, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] })
    }
    const started = Date.now()
    let stopReason = ""
    try {
      for await (const msg of stream(ls.base, ls.csrf, "StreamModelResponse", request)) {
        if (msg.deltaThinking) {
          thinking += msg.deltaThinking
          if (kind === "anthropic") {
            openAnthropicBlock("thinking")
            send("content_block_delta", { type: "content_block_delta", index: blockIndex, delta: { type: "thinking_delta", thinking: msg.deltaThinking } })
          } else {
            send(null, { id, object: "chat.completion.chunk", created, model: wanted, choices: [{ index: 0, delta: { reasoning_content: msg.deltaThinking }, finish_reason: null }] })
          }
        }
        if (msg.deltaText) {
          text += msg.deltaText
          if (kind === "anthropic") {
            openAnthropicBlock("text")
            send("content_block_delta", { type: "content_block_delta", index: blockIndex, delta: { type: "text_delta", text: msg.deltaText } })
          } else {
            send(null, { id, object: "chat.completion.chunk", created, model: wanted, choices: [{ index: 0, delta: { content: msg.deltaText }, finish_reason: null }] })
          }
        }
        if (msg.stopReason) stopReason = msg.stopReason
      }
    } catch (err) {
      log(`agy-app: stream failed: ${err.message}`)
      if (kind === "anthropic") send("error", { type: "error", error: { type: "api_error", message: err.message } })
      else res.write(`data: ${JSON.stringify({ error: { message: err.message, type: "api_error" } })}\n\n`)
      res.end()
      return
    }

    const emulated = body.tools?.length ? extractToolCalls(text) : { calls: [], rest: text }
    const latency = Date.now() - started
    if (kind === "anthropic") {
      // an answer that never streamed text still gets an (empty) text block, so
      // the message ends the way a client expects
      if (!openBlock) openAnthropicBlock("text")
      if (openBlock) send("content_block_stop", { type: "content_block_stop", index: blockIndex })
      let index = blockIndex + 1
      for (const call of emulated.calls) {
        send("content_block_start", { type: "content_block_start", index, content_block: { type: "tool_use", id: call.id, name: call.name, input: {} } })
        send("content_block_delta", { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(call.arguments) } })
        send("content_block_stop", { type: "content_block_stop", index })
        index++
      }
      send("message_delta", {
        type: "message_delta",
        delta: { stop_reason: emulated.calls.length ? "tool_use" : "end_turn", stop_sequence: null },
        usage: { output_tokens: estimateTokens(text), ...(thinking ? { reasoning_tokens: estimateTokens(thinking) } : {}), cache_read_input_tokens: 0 },
      })
      send("message_stop", { type: "message_stop" })
    } else {
      for (const call of emulated.calls) {
        send(null, {
          id,
          object: "chat.completion.chunk",
          created,
          model: wanted,
          choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] }, finish_reason: null }],
        })
      }
      send(null, {
        id,
        object: "chat.completion.chunk",
        created,
        model: wanted,
        choices: [{ index: 0, delta: {}, finish_reason: emulated.calls.length ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: estimateTokens(JSON.stringify(request)), completion_tokens: estimateTokens(text), total_tokens: estimateTokens(JSON.stringify(request)) + estimateTokens(text) },
        magpie_latency_ms: latency,
      })
      res.write("data: [DONE]\n\n")
    }
    res.end()
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1")
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "*",
      "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204, cors)
      res.end()
      return
    }
    try {
      if (req.method === "GET" && (url.pathname === "/health" || url.pathname === "/")) {
        const up = Boolean(ls.port)
        res.writeHead(200, { "Content-Type": "application/json", ...cors })
        res.end(JSON.stringify({ ok: true, languageServer: up, port: ls.port, ideVersion: ls.ideVersion, models: list().length }))
        return
      }
      if (req.method === "GET" && (url.pathname === "/v1/models" || url.pathname === "/models")) {
        await ensure()
        res.writeHead(200, { "Content-Type": "application/json", ...cors })
        res.end(
          JSON.stringify({
            object: "list",
            data: list().map((m) => ({
              id: m.id,
              object: "model",
              created: 0,
              owned_by: "antigravity",
              display_name: m.name,
              context_window: m.limit?.context,
              max_output_tokens: m.limit?.output,
              reasoning: Boolean(m.variants?.length),
              ...(m.variants?.length ? { reasoning_levels: m.variants } : {}),
            })),
          }),
        )
        return
      }
      if (req.method === "POST" && url.pathname === "/v1/messages/count_tokens") {
        const body = JSON.parse((await readBody(req)) || "{}")
        const flat = fromAnthropic(body)
        res.writeHead(200, { "Content-Type": "application/json", ...cors })
        res.end(JSON.stringify({ input_tokens: estimateTokens(flat.system + flat.messages.map((m) => m.text).join("\n")) }))
        return
      }
      if (req.method === "POST" && (url.pathname === "/v1/chat/completions" || url.pathname === "/chat/completions")) {
        const body = JSON.parse((await readBody(req)) || "{}")
        await handleChat(req, res, body, "openai")
        return
      }
      if (req.method === "POST" && (url.pathname === "/v1/messages" || url.pathname === "/messages")) {
        const body = JSON.parse((await readBody(req)) || "{}")
        await handleChat(req, res, body, "anthropic")
        return
      }
      res.writeHead(404, { "Content-Type": "application/json", ...cors })
      res.end(JSON.stringify({ error: { message: `no route ${req.method} ${url.pathname}`, type: "not_found" } }))
    } catch (err) {
      const status = err.status || 502
      log(`agy-app: ${req.method} ${url.pathname} failed: ${status} ${err.message}`)
      if (!res.headersSent) {
        res.writeHead(status, { "Content-Type": "application/json", ...cors })
        res.end(JSON.stringify({ error: { message: err.message, type: err.code || "api_error" } }))
      } else {
        res.end()
      }
    }
  })

  return server
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on("data", (c) => chunks.push(c))
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })
}
