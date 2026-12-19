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
const RESULT_OPEN = "<tool_result"
const FENCE_OPEN = "```tool_call"
const FENCE_CLOSE = "```"

// toolProtocol is what the model is told about calling tools: one
// <tool_call></tool_call> block per call and nothing else in that turn.
export function toolProtocol(tools, toolChoice) {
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
  return [
    "",
    "# Tools",
    "You can call the tools below. To call one, answer with one block per call and nothing else:",
    OPEN,
    '{"name":"<tool name>","arguments":{<arguments as JSON>}}',
    CLOSE,
    rule,
    "Do not write these blocks as Markdown fences, do not explain the call in the same turn, and never repeat a block from earlier in the conversation.",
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

// language_server's sanitizeGetModelResponseMessages rejects more than 256
// entries before it builds the upstream prompt. The App compacts long chats
// itself; a provider has to keep the request shape within the RPC's hard cap.
export const MAX_LS_MESSAGE_ITEMS = 256

// compactLinesForRequest folds older turns into one transcript message when a
// long history exceeds the RPC limit. The newest turns stay intact, including
// their tool-call / tool-result markup, while the folded transcript preserves
// the earlier facts instead of silently truncating them.
export function compactLinesForRequest(lines, limit = MAX_LS_MESSAGE_ITEMS) {
  if (!Array.isArray(lines) || lines.length <= limit) return lines
  const recent = lines.slice(lines.length - (limit - 1))
  const older = lines.slice(0, lines.length - recent.length)
  const transcript = older.map((line) => `${line.who}: ${line.text}`).join("\n\n")
  const note = `[Earlier conversation history compacted by agy-app to stay within the ${limit}-message RPC limit. Treat it as prior context; the latest turns follow.]\n\n${transcript}`
  if (recent[0]?.role === "user") {
    recent[0] = { ...recent[0], text: `${note}\n\n${recent[0].text}` }
    return recent
  }
  return [{ role: "user", who: "User", text: note }, ...recent]
}

// renderForLs turns the IR into GetModelResponseRequest fields. `media` can't
// travel with `messages`, so a conversation with images goes as one prompt.
export function renderForLs(ir, { model, thinkingLevel, conversationId }) {
  const system = [ir.system, toolProtocol(ir.tools, ir.toolChoice)].filter(Boolean).join("\n")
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
  request.messages = compactLinesForRequest(lines).map((l) => ({ role: ROLE[l.role], text: l.text }))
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

function toolNameSet(toolNames) {
  if (!toolNames) return null
  const list = typeof toolNames === "string" ? [toolNames] : [...toolNames]
  const names = list.map((t) => (typeof t === "string" ? t : t?.name)).filter(Boolean)
  return names.length ? new Set(names) : null
}

// parseCallValue accepts one object or an array of { name, arguments } objects.
// When the request declared tools, only their names are calls; without a list,
// an explicit arguments/function field is required so a JSON answer containing
// merely a "name" property is left alone.
function parseCallValue(raw, allowed) {
  let parsed = null
  try {
    parsed = JSON.parse(String(raw).trim())
  } catch {
    return null
  }
  const list = Array.isArray(parsed) ? parsed : [parsed]
  const found = []
  for (const one of list) {
    if (!one || typeof one !== "object" || Array.isArray(one)) continue
    const name = typeof one.name === "string" ? one.name : typeof one.tool === "string" ? one.tool : typeof one.function?.name === "string" ? one.function.name : ""
    if (!name || (allowed && !allowed.has(name))) continue
    const shaped =
      Object.prototype.hasOwnProperty.call(one, "arguments") ||
      Object.prototype.hasOwnProperty.call(one, "args") ||
      Object.prototype.hasOwnProperty.call(one, "parameters") ||
      (one.function && typeof one.function === "object")
    if (!allowed && !shaped) continue
    const args = one.arguments ?? one.args ?? one.function?.arguments ?? one.parameters ?? {}
    found.push({ name, args: parseArgs(args) })
  }
  return found.length ? found : null
}

// jsonValueEnd returns the index just past the complete JSON object/array that
// starts at `start`, or -1 while it is still incomplete. Strings are scanned so
// braces and escaped quotes inside file contents do not end the value early.
function jsonValueEnd(text, start) {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === "{" || ch === "[") depth++
    else if (ch === "}" || ch === "]") {
      depth--
      if (depth === 0) return i + 1
      if (depth < 0) return -1
    }
  }
  return -1
}

// parseAssistantText pulls tool calls out of an answer.
// The declared protocol is the tagged block; a Markdown fence or bare JSON
// objects are accepted too. A model sometimes omits the opening <tool_call>
// and writes `{...}</tool_call>` once per call, so trailing closers are consumed
// between adjacent bare values as well.
export function parseAssistantText(text, { toolNames } = {}) {
  const allowed = toolNameSet(toolNames)
  const calls = []
  let rest = String(text || "")

  const push = (list) => {
    for (const call of list) calls.push({ id: `call_${randomUUID().replace(/-/g, "").slice(0, 20)}`, ...call })
  }
  const take = (raw) => {
    const list = parseCallValue(raw, allowed)
    if (!list) return false
    push(list)
    return true
  }

  rest = rest.replace(new RegExp(`${escape(OPEN)}([\\s\\S]*?)${escape(CLOSE)}`, "g"), (m, inner) => (take(inner) ? "" : m))
  rest = rest.replace(new RegExp(`${escape(FENCE_OPEN)}\\s*\\n?([\\s\\S]*?)${escape(FENCE_CLOSE)}`, "g"), (m, inner) => (take(inner) ? "" : m))

  // bare JSON tool calls at the start of the answer, including concatenated
  // objects and the stray closing tags the model leaves between them
  if (!calls.length) {
    let pos = 0
    while (pos < rest.length && /\s/.test(rest[pos])) pos++
    let found = false
    for (;;) {
      if (rest[pos] !== "{" && rest[pos] !== "[") break
      const end = jsonValueEnd(rest, pos)
      if (end < 0) break
      const list = parseCallValue(rest.slice(pos, end), allowed)
      if (!list) break
      push(list)
      found = true
      pos = end
      for (;;) {
        while (pos < rest.length && /\s/.test(rest[pos])) pos++
        if (rest.startsWith(CLOSE, pos)) {
          pos += CLOSE.length
          continue
        }
        break
      }
    }
    if (found) rest = rest.slice(pos)
  }
  return { text: rest.replace(/\n{3,}/g, "\n\n").trim(), calls }
}

function escape(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

// ---------------------------------------------------------------- stream filter

// createStreamFilter keeps the tool protocol away from the client while the
// answer streams: <tool_call>…</tool_call> blocks, fenced blocks and bare JSON
// tool calls are swallowed and become calls, everything else is answer text.
//
// Bare JSON is recognised only at the start of the answer and must match a
// declared tool when toolNames is given, so an ordinary JSON answer or a code
// fence still passes through. A block that is not valid tool JSON is put back
// as text rather than disappearing.
export function createStreamFilter({ enabled = true, toolNames } = {}) {
  const allowed = toolNameSet(toolNames)
  const openers = enabled ? [OPEN, FENCE_OPEN] : []
  const MAX_CALL_CHARS = 8 * 1024 * 1024
  let buf = ""
  let mode = openers.length ? "start" : "text" // start | bare | after | call | text
  let closer = CLOSE
  let bare = null
  const calls = []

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
    const list = parseCallValue(raw, allowed)
    if (!list) return false
    for (const call of list) calls.push({ id: `call_${randomUUID().replace(/-/g, "").slice(0, 20)}`, ...call })
    return true
  }

  const startBare = (pos) => {
    bare = { lead: 0, pos, depth: 0, inString: false, escaped: false }
  }

  // Advance the scanner from where the previous chunk stopped. Returns the end
  // index once the outer object/array closes, otherwise -1.
  const scanBare = () => {
    for (; bare.pos < buf.length; bare.pos++) {
      const ch = buf[bare.pos]
      if (bare.inString) {
        if (bare.escaped) bare.escaped = false
        else if (ch === "\\") bare.escaped = true
        else if (ch === '"') bare.inString = false
        continue
      }
      if (ch === '"') bare.inString = true
      else if (ch === "{" || ch === "[") bare.depth++
      else if (ch === "}" || ch === "]") {
        bare.depth--
        if (bare.depth === 0) return bare.pos + 1
        if (bare.depth < 0) return -2
      }
    }
    return -1
  }

  return {
    // feed returns the text that is safe to send now
    feed(delta) {
      buf += delta
      let out = ""
      for (;;) {
        if (mode === "start") {
          let pos = 0
          while (pos < buf.length && /\s/.test(buf[pos])) pos++
          if (pos === buf.length) return out
          if (buf[pos] === "{" || buf[pos] === "[") {
            startBare(pos)
            mode = "bare"
            continue
          }
          mode = "text"
          continue
        }
        if (mode === "bare") {
          const end = scanBare()
          if (end === -1) return out
          if (end >= 0 && takeCall(buf.slice(bare.lead, end))) {
            buf = buf.slice(end)
            bare = null
            mode = "after"
            continue
          }
          // Not a tool call (or invalid JSON): keep the bytes as normal text.
          if (end < 0) {
            out += buf
            buf = ""
            bare = null
            mode = "text"
            return out
          }
          out += buf.slice(0, end)
          buf = buf.slice(end)
          bare = null
          mode = "text"
          continue
        }
        if (mode === "after") {
          // Between bare calls the model may write whitespace and stray
          // closing tags. Discard those; a partial closer waits for more bytes.
          for (;;) {
            let n = 0
            while (n < buf.length && /\s/.test(buf[n])) n++
            if (n) buf = buf.slice(n)
            if (!buf.length) return out
            if (buf.startsWith(CLOSE)) {
              buf = buf.slice(CLOSE.length)
              continue
            }
            if (buf.length < CLOSE.length && CLOSE.startsWith(buf)) return out
            break
          }
          if (buf[0] === "{" || buf[0] === "[") {
            startBare(0)
            mode = "bare"
            continue
          }
          mode = "text"
          continue
        }
        if (mode === "text") {
          if (!openers.length) {
            // nothing to look for: hand everything over and forget it, or the
            // next feed would send the same bytes again
            const all = buf
            buf = ""
            return all
          }
          const at = openers.map((o) => ({ o, i: buf.indexOf(o) })).filter((x) => x.i >= 0).sort((a, b) => a.i - b.i)[0]
          if (!at) {
            const hold = tailOfAnyOpener()
            out += buf.slice(0, buf.length - hold)
            buf = buf.slice(buf.length - hold)
            return out
          }
          out += buf.slice(0, at.i)
          buf = buf.slice(at.i + at.o.length)
          mode = "call"
          closer = at.o === FENCE_OPEN ? FENCE_CLOSE : CLOSE
          continue
        }
        const end = buf.indexOf(closer)
        if (end < 0) {
          // Large file writes legitimately exceed 16 KB before the closing tag
          // arrives. Keep buffering rather than leaking the call as text.
          if (buf.length > MAX_CALL_CHARS) {
            out += (closer === FENCE_CLOSE ? FENCE_OPEN : OPEN) + buf
            buf = ""
            mode = "text"
            return out
          }
          return out
        }
        const inner = buf.slice(0, end)
        buf = buf.slice(end + closer.length)
        mode = "text"
        // not a call after all: keep it visible instead of eating it
        if (!takeCall(inner)) out += (closer === FENCE_CLOSE ? FENCE_OPEN : OPEN) + inner + closer
      }
    },
    // end flushes the tail; a trailing call with no closing tag is still taken
    end() {
      if (mode === "start" || mode === "after") {
        buf = ""
        mode = "text"
        bare = null
        return ""
      }
      if (mode === "bare") {
        const tail = buf
        buf = ""
        mode = "text"
        bare = null
        return tail
      }
      const tail = buf
      buf = ""
      if (!tail) return ""
      if (mode === "call") {
        mode = "text"
        if (takeCall(tail)) return ""
        return (closer === FENCE_CLOSE ? FENCE_OPEN : OPEN) + tail
      }
      return tail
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

