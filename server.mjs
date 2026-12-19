// One local gateway, three faces: OpenAI /v1/chat/completions, Anthropic
// /v1/messages, and Gemini /v1beta/models/{model}:generateContent. All three are
// translated to the same neutral form (translate.mjs) and answered by the
// Antigravity App's own language server:
//
//   POST exa.language_server_pb.LanguageServerService/StreamModelResponse   (stream)
//   POST exa.language_server_pb.LanguageServerService/GetModelResponse      (one shot, usage)
//
// The one thing that is not a plain translation is tools: the server refuses a
// tools field, so calls ride a text protocol the system prompt declares, and the
// stream filter here keeps that text away from the client.

import http from "node:http"
import { randomUUID } from "node:crypto"
import { stream, unary } from "./connect.mjs"
import { FALLBACK_MODELS, effortOf, resolveModel, fetchCatalog } from "./models.mjs"
import {
  anthropicContent,
  conversationOf,
  createStreamFilter,
  estimateTokens,
  fromAnthropic,
  fromGemini,
  fromOpenAI,
  geminiParts,
  openAIMessage,
  parseAssistantText,
  renderForLs,
  toolProtocol,
  usageOf,
} from "./translate.mjs"

const FACE = { openai: "openai", anthropic: "anthropic", gemini: "gemini" }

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

  // ------------------------------------------------------------ shared turn

  // turn runs one request end to end and hands the pieces to a face-specific
  // writer: it opens, streams text, then writes tool calls / thinking / usage.
  async function turn(ir, ctx, face) {
    const wanted = ctx.wanted
    const effort = ctx.effort
    const { entry, level, model, thinkingLevel } = resolveModel(list(), wanted.replace(/^agy-app\//, ""), effort)
    const conversationId = conversationOf(ctx.headers, ir)
    const { request, intent } = renderForLs(ir, { model, thinkingLevel, conversationId })
    void entry
    log(
      `agy-app: turn ${face} model=${wanted} effort=${JSON.stringify(effort || "")} level=${level || "-"} → ${model} (thinkingLevel ${thinkingLevel}) tools=${ir.tools.length} intent=${intent} stream=${ctx.streamed}`,
    )
    await ensure()
    if (ctx.signal?.aborted) throw new Error("canceled")

    if (!ctx.streamed) {
      const out = await unary(ls.base, ls.csrf, "GetModelResponse", request, { timeoutMs: 900_000, signal: ctx.signal })
      const parsed = parseAssistantText(out?.response ?? "", { toolNames: ir.tools.map((t) => t.name) })
      const thinking = typeof out?.thinking === "string" ? out.thinking : ""
      const usage = usageOf(out?.usage, estimateTokens(JSON.stringify(request)), estimateTokens(parsed.text))
      return {
        text: parsed.text,
        calls: parsed.calls,
        thinking,
        thinkingSignature: typeof out?.thinkingSignature === "string" ? out.thinkingSignature : "",
        usage,
      }
    }

    // streaming: what the filter lets through reaches the client, and nothing
    // else does. One pass is a plain turn; a pass that ends with neither text
    // nor a call is retried once, and then reported as an error — an empty 200
    // is what makes a client look dead and keep asking.
    const once = async () => {
      const filter = createStreamFilter({ enabled: ir.tools.length > 0, toolNames: ir.tools.map((t) => t.name) })
      let text = ""
      let thinking = ""
      // a turn that only calls tools must not leave stray whitespace in the
      // client's transcript, so whitespace waits until text or the end arrives
      let pendingSpace = ""
      const deliver = async (chunk) => {
        if (!chunk) return
        if (!chunk.trim()) {
          pendingSpace += chunk
          return
        }
        const out = pendingSpace + chunk
        pendingSpace = ""
        text += out
        await ctx.onText(out)
      }
      let lastStop = ""
      let seen = 0
      for await (const msg of stream(ls.base, ls.csrf, "StreamModelResponse", request, { signal: ctx.signal })) {
        if (msg.stopReason) lastStop = msg.stopReason
        if (msg.deltaText) {
          seen += msg.deltaText.length
          const safe = filter.feed(msg.deltaText)
          if (safe) await deliver(safe)
        }
        if (msg.deltaThinking) {
          thinking += msg.deltaThinking
          await ctx.onThinking(msg.deltaThinking)
        }
      }
      const tail = filter.end()
      if (tail) await deliver(tail)
      if (!filter.calls.length && pendingSpace) {
        text += pendingSpace
        await ctx.onText(pendingSpace)
        pendingSpace = ""
      }
      const empty = !text.trim() && !filter.calls.length
      if (empty) {
        log(
          `agy-app: empty turn face=${face} model=${model} messages=${(request.messages || []).length} prompt=${request.prompt ? "yes" : "no"} tools=${ir.tools.length} stop=${lastStop || "(none)"} sawText=${seen} chars`,
        )
      }
      return {
        text,
        calls: filter.calls,
        thinking,
        thinkingSignature: "",
        usage: { input: estimateTokens(JSON.stringify(request)), output: estimateTokens(text), reasoning: estimateTokens(thinking) },
        empty,
        stop: lastStop,
        // the language server says so itself when its content filter drops the
        // turn: STOP_REASON_CONTENT_FILTER, with no text at all
        filtered: lastStop === "STOP_REASON_CONTENT_FILTER",
        // no stop reason and nothing at all is the other shape of a dropped turn
        dropped: !lastStop && !seen,
      }
    }

    const reply = await once()
    if (reply.empty) {
      // measured: a turn the service drops comes back with a stop reason and not
      // one byte of text, on every model of the account, after 40-90s. Asking
      // again just repeats that wait, so it is reported once, plainly.
      log(`agy-app: empty answer face=${face} model=${model} stop=${reply.stop || "(none)"} filtered=${reply.filtered}`)
      throw Object.assign(
        new Error(
          reply.filtered
            ? "agy-app: Antigravity's content filter dropped this turn (STOP_REASON_CONTENT_FILTER): no text and no tool call came back, and the same request is dropped on every model of the account. Rephrase it, or send this turn to another provider."
            : "agy-app: Antigravity returned an empty answer for this turn (no text and no tool call). Rephrase it, or send this turn to another provider.",
        ),
        // 4xx on purpose: magpie retries a 5xx as transient, which turns a
        // filtered turn into an endless round of identical requests
        { status: 422, code: "content_filtered" },
      )
    }
    return reply
  }


  // ------------------------------------------------------------ faces

  async function handleOpenAI(req, res, body) {
    const ir = fromOpenAI(body)
    const ctx = {
      wanted: body.model || "",
      effort: effortOf(body, req.headers),
      headers: req.headers,
      streamed: body.stream === true,
      signal: undefined,
      onText: async () => {},
      onThinking: async () => {},
    }
    if (!ctx.streamed) {
      const reply = await turn(ir, ctx, "openai")
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" })
      res.end(
        JSON.stringify({
          id: `chatcmpl-${randomUUID().replace(/-/g, "")}`,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: body.model,
          choices: [{ index: 0, message: openAIMessage(reply), finish_reason: reply.calls.length ? "tool_calls" : "stop" }],
          usage: {
            prompt_tokens: reply.usage.input,
            completion_tokens: reply.usage.output,
            total_tokens: reply.usage.input + reply.usage.output,
            ...(reply.usage.reasoning ? { completion_tokens_details: { reasoning_tokens: reply.usage.reasoning } } : {}),
            prompt_tokens_details: { cached_tokens: 0 },
          },
        }),
      )
      return
    }

    const id = `chatcmpl-${randomUUID().replace(/-/g, "")}`
    const created = Math.floor(Date.now() / 1000)
    const send = (delta, extra = {}) =>
      res.write(
        `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model: body.model, choices: [{ index: 0, delta, finish_reason: null }], ...extra })}\n\n`,
      )
    // headers leave with the first byte of an answer: a turn that ends empty is
    // then still an HTTP status, instead of a stream that looks broken
    let started = false
    const start = () => {
      if (started) return
      started = true
      openSse(res)
      send({ role: "assistant", content: "" })
    }
    ctx.onThinking = async (d) => {
      start()
      send({ reasoning_content: d })
    }
    ctx.onText = async (t) => {
      start()
      send({ content: t })
    }
    try {
      const reply = await turn(ir, ctx, "openai")
      start()
      reply.calls.forEach((call, i) =>
        send({
          tool_calls: [{ index: i, id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) } }],
        }),
      )
      res.write(
        `data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          created,
          model: body.model,
          choices: [{ index: 0, delta: {}, finish_reason: reply.calls.length ? "tool_calls" : "stop" }],
          usage: {
            prompt_tokens: reply.usage.input,
            completion_tokens: reply.usage.output,
            total_tokens: reply.usage.input + reply.usage.output,
            ...(reply.usage.reasoning ? { completion_tokens_details: { reasoning_tokens: reply.usage.reasoning } } : {}),
          },
        })}\n\n`,
      )
      res.write("data: [DONE]\n\n")
    } catch (err) {
      if (!started) throw err
      log(`agy-app: stream failed: ${err.message}`)
      res.write(`data: ${JSON.stringify({ error: { message: err.message, type: "api_error" } })}\n\n`)
      res.write("data: [DONE]\n\n")
    }
    res.end()
  }

  async function handleAnthropic(req, res, body) {
    const ir = fromAnthropic(body)
    const ctx = {
      wanted: body.model || "",
      effort: effortOf(body, req.headers),
      headers: req.headers,
      streamed: body.stream === true,
      signal: undefined,
      onText: async () => {},
      onThinking: async () => {},
    }
    const id = `msg_${randomUUID().replace(/-/g, "")}`
    if (!ctx.streamed) {
      const reply = await turn(ir, ctx, "anthropic")
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" })
      res.end(
        JSON.stringify({
          id,
          type: "message",
          role: "assistant",
          model: body.model,
          content: anthropicContent(reply),
          stop_reason: reply.calls.length ? "tool_use" : "end_turn",
          stop_sequence: null,
          usage: {
            input_tokens: reply.usage.input,
            output_tokens: reply.usage.output,
            ...(reply.usage.reasoning ? { reasoning_tokens: reply.usage.reasoning } : {}),
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
          magpie_usage_state: "reported",
        }),
      )
      return
    }

    const send = (event, data) => {
      res.write(`event: ${event}\n`)
      res.write(`data: ${JSON.stringify(data)}\n\n`)
    }
    let started = false
    const start = () => {
      if (started) return
      started = true
      openSse(res)
      send("message_start", {
        type: "message_start",
        message: {
          id,
          type: "message",
          role: "assistant",
          model: body.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      })
    }
    let index = -1
    let open = ""
    const openBlock = (type) => {
      if (open === type) return
      if (open) send("content_block_stop", { type: "content_block_stop", index })
      index++
      open = type
      send("content_block_start", {
        type: "content_block_start",
        index,
        content_block: type === "thinking" ? { type: "thinking", thinking: "", signature: "" } : { type: "text", text: "" },
      })
    }
    ctx.onThinking = async (d) => {
      start()
      openBlock("thinking")
      send("content_block_delta", { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: d } })
    }
    ctx.onText = async (t) => {
      start()
      openBlock("text")
      send("content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: t } })
    }
    try {
      const reply = await turn(ir, ctx, "anthropic")
      start()
      if (!open) openBlock("text")
      if (open) send("content_block_stop", { type: "content_block_stop", index })
      let at = index + 1
      for (const call of reply.calls) {
        send("content_block_start", { type: "content_block_start", index: at, content_block: { type: "tool_use", id: call.id, name: call.name, input: {} } })
        send("content_block_delta", { type: "content_block_delta", index: at, delta: { type: "input_json_delta", partial_json: JSON.stringify(call.args ?? {}) } })
        send("content_block_stop", { type: "content_block_stop", index: at })
        at++
      }
      send("message_delta", {
        type: "message_delta",
        delta: { stop_reason: reply.calls.length ? "tool_use" : "end_turn", stop_sequence: null },
        usage: {
          output_tokens: reply.usage.output,
          input_tokens: reply.usage.input,
          ...(reply.usage.reasoning ? { reasoning_tokens: reply.usage.reasoning } : {}),
          cache_read_input_tokens: 0,
        },
      })
      send("message_stop", { type: "message_stop" })
    } catch (err) {
      if (!started) throw err
      log(`agy-app: stream failed: ${err.message}`)
      send("error", { type: "error", error: { type: "api_error", message: err.message } })
    }
    res.end()
  }

  async function handleGemini(req, res, body, wanted, streamed) {
    const ir = fromGemini(body)
    const ctx = {
      wanted: wanted || body.model || "",
      effort: effortOf(body, req.headers),
      headers: req.headers,
      streamed,
      signal: undefined,
      onText: async () => {},
      onThinking: async () => {},
    }
    if (!streamed) {
      const reply = await turn(ir, ctx, "gemini")
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" })
      res.end(
        JSON.stringify({
          candidates: [
            {
              content: { role: "model", parts: geminiParts(reply) },
              finishReason: reply.calls.length ? "STOP" : "STOP",
              index: 0,
            },
          ],
          usageMetadata: {
            promptTokenCount: reply.usage.input,
            candidatesTokenCount: reply.usage.output,
            totalTokenCount: reply.usage.input + reply.usage.output,
            ...(reply.usage.reasoning ? { thoughtsTokenCount: reply.usage.reasoning } : {}),
          },
          modelVersion: wanted,
        }),
      )
      return
    }
    const send = (chunk) => res.write(`data: ${JSON.stringify(chunk)}\n\n`)
    let started = false
    const start = () => {
      if (started) return
      started = true
      openSse(res)
    }
    ctx.onThinking = async () => {
      start()
    }
    ctx.onText = async (t) => {
      start()
      send({ candidates: [{ content: { role: "model", parts: [{ text: t }] }, index: 0 }] })
    }
    try {
      const reply = await turn(ir, ctx, "gemini")
      start()
      for (const call of reply.calls) {
        send({ candidates: [{ content: { role: "model", parts: [{ functionCall: { name: call.name, args: call.args ?? {} } }] }, index: 0 }] })
      }
      send({
        candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP", index: 0 }],
        usageMetadata: {
          promptTokenCount: reply.usage.input,
          candidatesTokenCount: reply.usage.output,
          totalTokenCount: reply.usage.input + reply.usage.output,
        },
      })
    } catch (err) {
      if (!started) throw err
      log(`agy-app: stream failed: ${err.message}`)
      send({ error: { code: 502, message: err.message, status: "INTERNAL" } })
    }
    res.end()
  }

  // ------------------------------------------------------------ http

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
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
        res.writeHead(200, { "Content-Type": "application/json", ...cors })
        res.end(JSON.stringify({ ok: true, languageServer: Boolean(ls.port), port: ls.port, ideVersion: ls.ideVersion, models: list().length }))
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
      const bodyText = req.method === "POST" ? await readBody(req) : ""
      const body = bodyText ? JSON.parse(bodyText) : {}

      if (req.method === "POST" && (url.pathname === "/v1/messages/count_tokens" || url.pathname === "/v1beta/models/generateContent:countTokens")) {
        const ir = url.pathname.startsWith("/v1/messages") ? fromAnthropic(body) : fromGemini(body)
        const { request } = renderForLs(ir, { model: "x", thinkingLevel: 0, conversationId: "x" })
        res.writeHead(200, { "Content-Type": "application/json", ...cors })
        res.end(JSON.stringify({ input_tokens: estimateTokens(JSON.stringify(request)), totalTokens: estimateTokens(JSON.stringify(request)) }))
        return
      }
      if (req.method === "POST" && (url.pathname === "/v1/chat/completions" || url.pathname === "/chat/completions")) {
        await handleOpenAI(req, res, body)
        return
      }
      if (req.method === "POST" && (url.pathname === "/v1/messages" || url.pathname === "/messages")) {
        await handleAnthropic(req, res, body)
        return
      }
      const gem = /^\/v1beta\/models\/(.+):(generateContent|streamGenerateContent)$/.exec(url.pathname)
      if (req.method === "POST" && gem) {
        await handleGemini(req, res, body, decodeURIComponent(gem[1]), gem[2] === "streamGenerateContent")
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

function openSse(res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  })
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on("data", (c) => chunks.push(c))
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })
}

export { FACE, toolProtocol }

