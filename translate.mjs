// The translation layer: every client dialect in, one neutral form, and the
// Antigravity language server's own request out — plus the reverse for replies.
//
// Structured the way QuantumNous/new-api does it: one IR (`{ system, messages,
// tools }`) with per-dialect adapters on both sides, instead of each pair of
// dialects being translated directly. That is what keeps tool calls, thinking
// and usage consistent no matter which face a client speaks.
//
// The language server has no native tools (`StreamModelResponse` answers
// "tools and tool_choice are not supported"), so tool calls travel as a small
// text protocol that the system prompt declares. Everything below about parsing
// and filtering exists to keep that protocol out of what a client can see.

import { createHash, randomUUID } from "node:crypto"

// ---------------------------------------------------------------- IR shapes
//
// ir = {
//   system: string,
//   messages: [{ role: "user" | "assistant", parts: Part[] }],
//   tools: [{ name, description, parameters }],
//   toolChoice: "auto" | "none" | "required" | { name },
// }
// Part =
//   { type: "text", text }
// | { type: "image", mimeType, data }
// | { type: "tool_call", id, name, args }        (assistant only)
// | { type: "tool_result", id, name, text, images } (user only)

const OPEN = "<tool_call>"
const CLOSE = "</tool_call>"
const REASON_OPEN = "<reasoning>"
const REASON_CLOSE = "</reasoning>"
const RESULT_OPEN = "<tool_result"
const FENCE_OPEN = "```tool_call"
const FENCE_CLOSE = "```"

// toolProtocol is what the model is told about calling tools.
//
// forceThinking adds the <reasoning></reasoning> part. The language server sends
// its own thought summary (deltaThinking / thinking), but a turn that only emits
// a tool call almost never has one — the App's own client doesn't hit this
// because it reads raw thinking from the agent stream (cortex plannerResponse),
// which GetModelResponse/StreamModelResponse don't carry. Asking the model to
// say what it is about to do, and splitting that out as thinking, is what makes
// a tool loop show reasoning here. It costs tokens, hence off by default.
export function toolProtocol(tools, toolChoice, forceThinking = false) {
  if (!tools.length) return ""
  const list = tools
    .map((t) => `- ${t.name}: ${t.description || "(no description)"}\n  JSON Schema: ${JSON.stringify(t.parameters || { type: "object", properties: {} })}`)
    .join("\n")
  const rule =
    toolChoice === "none"
      ? "Do not call any tool this turn."
      : toolChoice === "required"
        ? "You must call at least one tool this turn."
        : typeof toolChoice === "object"
          ? `Call the tool "${toolChoice.name}" this turn.`
          : "Call a tool only when it is needed."

  const head = forceThinking
    ? [
        "When you use a tool, this turn has two parts and nothing else:",
        "1. your reasoning for this step, wrapped in <reasoning></reasoning> (one or two sentences: what you are about to do and why)",
        "2. one <tool_call></tool_call> block per call, each holding JSON:",
      ]
    : ["You can call the tools below. To call one, answer with one block per call and nothing else:", OPEN]

  return [
    "",
    "# Tools",
    ...head,
    ...(forceThinking ? [OPEN] : []),
    '{"name":"<tool name>","arguments":{<arguments as JSON>}}',
    CLOSE,
    rule,
    forceThinking
      ? "Do not put the blocks in Markdown fences, do not explain the call after the blocks, and never repeat a block from earlier in the conversation."
      : "Do not write these blocks as Markdown fences, do not explain the call in the same turn, and never repeat a block from earlier in the conversation.",
    "",
    list,
    "",
    "# Tool results",
    "A tool's result arrives in the next user turn inside <tool_result id=\"…\">…</tool_result>. Read it and continue; do not echo the tags.",
    "",
  ].join("\n")
}

// ---------------------------------------------------------------- helpers

function asText(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((p) => (typeof p === "string" ? p : p?.type === "text" ? p.text || "" : ""))
    .join("")
}

function dataUrlParts(url) {
  const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(url || "")
  if (!m) return null
  const mimeType = m[1] || "application/octet-stream"
  const data = m[2] ? m[3] : Buffer.from(decodeURIComponent(m[3]), "utf8").toString("base64")
  return { mimeType, data }
}

function parseArgs(input) {
  if (!input) return {}
  if (typeof input === "object") return input
  try {
    const v = JSON.parse(input)
    return v && typeof v === "object" ? v : {}
  } catch {
    return {}
  }
}

function mergeParts(messages) {
  // the LS takes one text per message: glue consecutive same-role turns
  const out = []
  for (const m of messages) {
    const last = out[out.length - 1]
    if (last && last.role === m.role) last.parts.push(...m.parts)
    else out.push({ role: m.role, parts: [...m.parts] })
  }
  return out
}

// ---------------------------------------------------------------- request in

export function fromOpenAI(body) {
  const messages = []
  const systemParts = []
  for (const msg of body.messages || []) {
    if (msg.role === "system" || msg.role === "developer") {
      systemParts.push(asText(msg.content))
      continue
    }
    if (msg.role === "tool") {
      messages.push({
        role: "user",
        parts: [{ type: "tool_result", id: msg.tool_call_id || "", name: msg.name || "", text: asText(msg.content) }],
      })
      continue
    }
    const parts = []
    if (typeof msg.content === "string") {
      if (msg.content) parts.push({ type: "text", text: msg.content })
    } else
      for (const p of msg.content || []) {
        if (p?.type === "text" && p.text) parts.push({ type: "text", text: p.text })
        else if (p?.type === "image_url" || p?.type === "input_image") {
          const url = typeof p.image_url === "string" ? p.image_url : p.image_url?.url
          const media = dataUrlParts(url)
          if (media) parts.push({ type: "image", ...media })
        }
      }
    if (msg.role === "assistant") {
      for (const call of msg.tool_calls || []) {
        parts.push({ type: "tool_call", id: call.id || "", name: call.function?.name || "", args: parseArgs(call.function?.arguments) })
      }
    }
    if (!parts.length) continue
    messages.push({ role: msg.role === "assistant" ? "assistant" : "user", parts })
  }
  const tools = (body.tools || [])
    .map((t) => (t.type === "function" ? t.function : t))
    .filter((t) => t?.name)
    .map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }))
  return {
    system: systemParts.filter(Boolean).join("\n\n"),
    messages: mergeParts(messages),
    tools,
    toolChoice: body.tool_choice ?? "auto",
  }
}

export function fromAnthropic(body) {
  const messages = []
  const systemParts = []
  if (typeof body.system === "string") systemParts.push(body.system)
  else if (Array.isArray(body.system)) for (const b of body.system) if (b?.type === "text") systemParts.push(b.text)

  for (const msg of body.messages || []) {
    const parts = []
    if (typeof msg.content === "string") parts.push({ type: "text", text: msg.content })
    else
      for (const block of msg.content || []) {
        if (block?.type === "text") parts.push({ type: "text", text: block.text || "" })
        else if (block?.type === "image") {
          const src = block.source || {}
          if (src.type === "base64") parts.push({ type: "image", mimeType: src.media_type, data: src.data })
          else if (src.type === "url") {
            const media = dataUrlParts(src.url)
            if (media) parts.push({ type: "image", ...media })
          }
        } else if (block?.type === "tool_use") {
          parts.push({ type: "tool_call", id: block.id || "", name: block.name || "", args: block.input || {} })
        } else if (block?.type === "tool_result") {
          const inner = Array.isArray(block.content)
            ? block.content.map((c) => (c?.type === "text" ? c.text : c?.type === "image" ? "[image]" : "")).join("\n")
            : (block.content ?? "")
          parts.push({ type: "tool_result", id: block.tool_use_id || "", name: "", text: String(inner) })
        }
        // thinking blocks from an earlier turn are the client's own history: the
        // LS has no place for them, and they are not needed to continue
      }
    if (!parts.length) continue
    messages.push({ role: msg.role === "assistant" ? "assistant" : "user", parts })
  }

  const tools = (body.tools || [])
    .filter((t) => t?.name)
    .map((t) => ({ name: t.name, description: t.description, parameters: t.input_schema }))
  let toolChoice = "auto"
  const tc = body.tool_choice
  if (tc?.type === "none") toolChoice = "none"
  else if (tc?.type === "any") toolChoice = "required"
  else if (tc?.type === "tool" && tc.name) toolChoice = { name: tc.name }
  return { system: systemParts.filter(Boolean).join("\n\n"), messages: mergeParts(messages), tools, toolChoice }
}

// fromGemini reads v1beta generateContent: contents[].parts with text /
// inlineData / functionCall / functionResponse.
export function fromGemini(body) {
  const systemParts = []
  for (const s of body.systemInstruction?.parts || body.system_instruction?.parts || []) if (s?.text) systemParts.push(s.text)
  const messages = []
  let callSeq = 0
  for (const c of body.contents || []) {
    const parts = []
    for (const p of c.parts || []) {
      if (typeof p?.text === "string" && p.text) parts.push({ type: "text", text: p.text })
      else if (p?.inlineData || p?.inline_data) {
        const d = p.inlineData || p.inline_data
        parts.push({ type: "image", mimeType: d.mimeType || d.mime_type, data: d.data })
      } else if (p?.functionCall || p?.function_call) {
        const f = p.functionCall || p.function_call
        parts.push({ type: "tool_call", id: f.id || `call_${++callSeq}`, name: f.name || "", args: f.args || {} })
      } else if (p?.functionResponse || p?.function_response) {
        const f = p.functionResponse || p.function_response
        const out = f.response && typeof f.response === "object" ? (f.response.result ?? JSON.stringify(f.response)) : String(f.response ?? "")
        parts.push({ type: "tool_result", id: f.id || "", name: f.name || "", text: out })
      }
    }
    if (!parts.length) continue
    messages.push({ role: c.role === "model" ? "assistant" : "user", parts })
  }
  const tools = (body.tools || []).flatMap((t) =>
    (t.functionDeclarations || t.function_declarations || []).map((f) => ({ name: f.name, description: f.description, parameters: f.parameters })),
  )
  return { system: systemParts.join("\n\n"), messages: mergeParts(messages), tools, toolChoice: "auto" }
}

// ---------------------------------------------------------------- request out

// renderForLs turns the IR into GetModelResponseRequest fields. `media` can't
// travel with `messages`, so a conversation with images goes as one prompt.
export function renderForLs(ir, { model, thinkingLevel, conversationId, forceThinking = false }) {
  const system = [ir.system, toolProtocol(ir.tools, ir.toolChoice, forceThinking)].filter(Boolean).join("\n")
  const intent = ir.toolChoice && ir.tools.length ? "tools" : "chat"
  const request = { model, thinkingLevel, conversationId }
  if (system.trim()) request.systemPrompt = system

  const media = []
  const lines = []
  for (const msg of ir.messages) {
    const who = msg.role === "assistant" ? "Assistant" : "User"
    const texts = []
    for (const part of msg.parts) {
      if (part.type === "text") texts.push(part.text)
      else if (part.type === "image") media.push({ mimeType: part.mimeType, inlineData: part.data })
      else if (part.type === "tool_call") texts.push(`${OPEN}${JSON.stringify({ name: part.name, arguments: part.args })}${CLOSE}`)
      else if (part.type === "tool_result")
        texts.push(`<tool_result id="${part.id || part.name}">${part.text}</tool_result>`)
    }
    const text = texts.join("\n").trim()
    if (!text) continue
    lines.push({ role: msg.role, who, text })
  }

  if (media.length) {
    // roles are written out because one prompt has no roles of its own
    request.prompt = lines.map((l) => `${l.who}: ${l.text}`).join("\n\n")
    request.media = media
    return { request, intent }
  }
  if (lines.length === 1 && lines[0].role === "user") {
    request.prompt = lines[0].text
    return { request, intent }
  }
  const ROLE = { user: "GET_MODEL_RESPONSE_MESSAGE_ROLE_USER", assistant: "GET_MODEL_RESPONSE_MESSAGE_ROLE_MODEL" }
  request.messages = lines.map((l) => ({ role: ROLE[l.role], text: l.text }))
  return { request, intent }
}

// conversationOf is the cache scope: the same conversation always names the
// same id, so Google's prefix cache can hit.
export function conversationOf(headers, ir) {
  const given = headers["x-conversation-id"] || headers["x-magpie-session"] || headers["x-client-request-id"]
  if (given) return `magy-${sha(String(given)).slice(0, 24)}`
  const first = ir.messages.find((m) => m.role === "user")?.parts.find((p) => p.type === "text")?.text || ""
  return `magy-${sha(`${ir.system}\u0000${first}`).slice(0, 24)}`
}

function sha(text) {
  return createHash("sha256").update(text).digest("hex")
}

// ---------------------------------------------------------------- reply in

// parseAssistantText pulls tool calls and the reasoning block out of an answer.
// The declared protocol is the tagged block; a Markdown fence or a bare JSON
// object is accepted too, since a model occasionally forgets the tag.
export function parseAssistantText(text) {
  const calls = []
  let rest = String(text || "")
  let reasoning = ""

  const reasonRe = new RegExp(`${escape(REASON_OPEN)}([\\s\\S]*?)${escape(REASON_CLOSE)}`, "g")
  rest = rest.replace(reasonRe, (m, inner) => {
    reasoning += (reasoning ? "\n" : "") + inner.trim()
    return ""
  })

  const take = (raw) => {
    let parsed = null
    try {
      parsed = JSON.parse(raw.trim())
    } catch {
      return false
    }
    const list = Array.isArray(parsed) ? parsed : [parsed]
    let took = false
    for (const one of list) {
      const name = one?.name || one?.tool || one?.function?.name
      if (!name) continue
      const args = one.arguments ?? one.args ?? one.function?.arguments ?? one.parameters ?? {}
      calls.push({ id: `call_${randomUUID().replace(/-/g, "").slice(0, 20)}`, name, args: parseArgs(args) })
      took = true
    }
    return took
  }

  rest = rest.replace(new RegExp(`${escape(OPEN)}([\\s\\S]*?)${escape(CLOSE)}`, "g"), (m, inner) => (take(inner) ? "" : m))
  rest = rest.replace(new RegExp(`${escape(FENCE_OPEN)}\\s*\\n?([\\s\\S]*?)${escape(FENCE_CLOSE)}`, "g"), (m, inner) => (take(inner) ? "" : m))

  // a whole answer that is one JSON object (or a list of them)
  const trimmed = rest.trim()
  if (!calls.length && /^[[{]/.test(trimmed) && trimmed.length < 32_000) {
    if (take(trimmed)) rest = ""
  }
  return { text: rest.replace(/\n{3,}/g, "\n\n").trim(), calls, reasoning: reasoning.trim() }
}

function escape(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

// ---------------------------------------------------------------- stream filter

// createStreamFilter keeps the tool protocol away from the client while the
// answer streams, and splits what is left into the answer and the model's
// reasoning for this step.
//
//   <reasoning>…</reasoning>      → reasoning (the client shows it as thinking)
//   <tool_call>{…}</tool_call>    → a tool call
//   anything else                → answer text
//
// Only the declared openers count, and only when the request offered tools: a
// Markdown code fence in a normal answer must pass through untouched, and a
// block that turns out not to be valid JSON is put back as text rather than
// disappearing.
export function createStreamFilter({ enabled = true } = {}) {
  const CALL_OPENERS = [OPEN, FENCE_OPEN]
  const openers = enabled ? [REASON_OPEN, ...CALL_OPENERS] : []
  let buf = ""
  let mode = "text" // "text" | "reason" | "call"
  let openerUsed = ""
  let closer = CLOSE
  const calls = []

  const holdTail = (closerText) => {
    for (let n = Math.min(closerText.length - 1, buf.length); n > 0; n--) {
      if (buf.endsWith(closerText.slice(0, n))) return n
    }
    return 0
  }

  const tailOfAnyOpener = () => {
    let hold = 0
    for (const opener of openers) {
      for (let n = Math.min(opener.length - 1, buf.length); n > hold; n--) {
        if (buf.endsWith(opener.slice(0, n))) {
          hold = n
          break
        }
      }
    }
    return hold
  }

  const takeCall = (raw) => {
    let parsed = null
    try {
      parsed = JSON.parse(raw.trim())
    } catch {
      return false
    }
    const list = Array.isArray(parsed) ? parsed : [parsed]
    let took = false
    for (const one of list) {
      const name = one?.name || one?.tool || one?.function?.name
      if (!name) continue
      calls.push({ id: `call_${randomUUID().replace(/-/g, "").slice(0, 20)}`, name, args: parseArgs(one.arguments ?? one.args ?? one.function?.arguments ?? {}) })
      took = true
    }
    return took
  }

  return {
    // feed returns what is safe to send now
    feed(delta) {
      buf += delta
      const out = { text: "", reasoning: "" }
      for (;;) {
        if (mode === "text") {
          if (!openers.length) {
            out.text += buf
            buf = ""
            return out
          }
          const at = openers.map((o) => ({ o, i: buf.indexOf(o) })).filter((x) => x.i >= 0).sort((a, b) => a.i - b.i)[0]
          if (!at) {
            const hold = tailOfAnyOpener()
            out.text += buf.slice(0, buf.length - hold)
            buf = buf.slice(buf.length - hold)
            return out
          }
          out.text += buf.slice(0, at.i)
          buf = buf.slice(at.i + at.o.length)
          openerUsed = at.o
          if (at.o === REASON_OPEN) {
            mode = "reason"
            closer = REASON_CLOSE
          } else {
            mode = "call"
            closer = at.o === FENCE_OPEN ? FENCE_CLOSE : CLOSE
          }
          continue
        }
        if (mode === "reason") {
          const end = buf.indexOf(closer)
          if (end >= 0) {
            out.reasoning += buf.slice(0, end)
            buf = buf.slice(end + closer.length)
            mode = "text"
            continue
          }
          const hold = holdTail(closer)
          out.reasoning += buf.slice(0, buf.length - hold)
          buf = buf.slice(buf.length - hold)
          return out
        }
        // mode === "call"
        const end = buf.indexOf(closer)
        if (end < 0) {
          if (buf.length > 16_000) {
            out.text += openerUsed + buf
            buf = ""
            mode = "text"
          }
          return out
        }
        const inner = buf.slice(0, end)
        buf = buf.slice(end + closer.length)
        mode = "text"
        if (!takeCall(inner)) out.text += openerUsed + inner + closer
      }
    },
    // end flushes the tail; a trailing call with no closing tag is still taken
    end() {
      const out = { text: "", reasoning: "" }
      const tail = buf
      buf = ""
      if (!tail) return out
      if (mode === "reason") {
        out.reasoning += tail
        mode = "text"
        return out
      }
      if (mode === "call") {
        mode = "text"
        if (takeCall(tail)) return out
        out.text += openerUsed + tail
        return out
      }
      out.text = tail
      return out
    },
    calls,
  }
}

// ---------------------------------------------------------------- reply out

export function usageOf(usage, fallbackIn, fallbackOut) {
  const input = Number(usage?.inputTokens) || fallbackIn || 0
  const reasoning = Number(usage?.thinkingOutputTokens) || 0
  const output = Number(usage?.responseOutputTokens || usage?.outputTokens) || fallbackOut || 0
  return { input, output, reasoning }
}

export function openAIMessage({ text, thinking, calls }) {
  return {
    role: "assistant",
    content: text || null,
    ...(thinking ? { reasoning_content: thinking } : {}),
    ...(calls?.length
      ? {
          tool_calls: calls.map((c) => ({
            id: c.id,
            type: "function",
            function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
          })),
        }
      : {}),
  }
}

export function anthropicContent({ text, thinking, thinkingSignature, calls }) {
  const content = []
  if (thinking) content.push({ type: "thinking", thinking, signature: thinkingSignature || "" })
  if (text) content.push({ type: "text", text })
  for (const c of calls || []) content.push({ type: "tool_use", id: c.id, name: c.name, input: c.args ?? {} })
  if (!content.length) content.push({ type: "text", text: "" })
  return content
}

export function geminiParts({ text, thinking, calls }) {
  const parts = []
  if (text) parts.push({ text })
  for (const c of calls || []) parts.push({ functionCall: { name: c.name, args: c.args ?? {} } })
  if (!parts.length) parts.push({ text: "" })
  return parts
}

// estimateTokens is only for streamed replies, which carry no usage.
export function estimateTokens(text) {
  if (!text) return 0
  let n = 0
  for (const ch of text) n += ch.charCodeAt(0) > 0x2e80 ? 1 : 0.27
  return Math.max(1, Math.round(n))
}
