// Connect protocol client for the Antigravity language server.
//
// Two shapes only, both taken from the App itself (resources/bin/language_server.exe):
//
//   unary:           POST /exa.language_server_pb.LanguageServerService/<Method>
//                    Content-Type: application/json
//   server-streaming POST /exa.language_server_pb.LanguageServerService/<Method>
//                    Content-Type: application/connect+json  (5-byte envelope per message)
//
// Every call carries Connect-Protocol-Version: 1 and the CSRF header the App's
// own webview carries:  x-antigravity-csrf-token: <token>
// (interceptor.extractCSRFToken in the binary accepts x-antigravity-csrf-token
// and x-codeium-csrf-token alike; the App's UI uses the former.)

export const SERVICE = "exa.language_server_pb.LanguageServerService"

export function envelopeJSON(obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8")
  const head = Buffer.alloc(5)
  head[0] = 0 // flags: 0 = message, 2 = end-of-stream
  head.writeUInt32BE(body.length, 1)
  return Buffer.concat([head, body])
}

export function* readEnvelopes(buf) {
  let i = 0
  while (i + 5 <= buf.length) {
    const flags = buf[i]
    const len = buf.readUInt32BE(i + 1)
    if (i + 5 + len > buf.length) break
    const body = buf.subarray(i + 5, i + 5 + len)
    i += 5 + len
    let json = null
    try {
      json = body.length ? JSON.parse(body.toString("utf8")) : null
    } catch {
      json = null
    }
    yield { flags, json }
  }
}

function url(base, method) {
  return `${base.replace(/\/+$/, "")}/${SERVICE}/${method}`
}

// errorOf turns a Connect error payload into an Error with the HTTP status the
// gateway should hand the client. The language server reports Google's own
// refusals through here (quota 429, capacity 503, sign-in 401).
export function errorOf(payload, status) {
  const code = payload?.code || "unknown"
  const message = payload?.message || payload?.error?.message || String(payload ?? "")
  const err = new Error(`agy-app: ${code}: ${message}`)
  err.code = code
  err.upstream = message
  err.status =
    code === "unauthenticated" ? 401
    : code === "permission_denied" ? 403
    : code === "resource_exhausted" ? 429
    : code === "unavailable" ? 503
    : code === "deadline_exceeded" ? 504
    : code === "unimplemented" ? 501
    : code === "invalid_argument" ? 400
    : status && status >= 400 ? status
    : 502
  // Google's refusals arrive as invalid_argument with the real cause inside.
  if (/RESOURCE_EXHAUSTED|code 429|quota|rate limit/i.test(message)) err.status = 429
  else if (/code 503|no capacity|UNAVAILABLE/i.test(message)) err.status = 503
  else if (/not signed in|unauthenticated|has_auth_token|sign-in/i.test(message)) err.status = 401
  // language_server reports deterministic local request-size validation under
  // resource_exhausted too. Turning that into 429 makes callers retry a request
  // that can never succeed, so keep it a non-retryable client error.
  if (code === "resource_exhausted" && /(?:messages|media|tools) exceeds maximum of \d+ items|messages cannot be combined with prompt or media/i.test(message)) {
    err.code = "invalid_request"
    err.status = 400
  }
  return err
}

export async function unary(base, csrf, method, body, { signal, timeoutMs = 180_000 } = {}) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(new Error("timeout")), timeoutMs)
  const onAbort = () => ac.abort(signal?.reason)
  if (signal) signal.addEventListener("abort", onAbort, { once: true })
  try {
    const res = await fetch(url(base, method), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrf,
      },
      body: JSON.stringify(body ?? {}),
      signal: ac.signal,
    })
    const text = await res.text()
    let json = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    if (!res.ok) throw errorOf(json, res.status)
    if (json && json.error) throw errorOf(json.error, 200)
    // The server answers as the RPC's own message, and a few methods wrap it in
    // {"response": …} — callers read both (models.mjs, index.mjs).
    return json ?? {}
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener("abort", onAbort)
  }
}

// stream yields every JSON message of a server-streaming RPC. The last
// envelope (flags 2) carries the trailer; an error there is thrown.
export async function* stream(base, csrf, method, body, { signal, timeoutMs = 900_000 } = {}) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(new Error("timeout")), timeoutMs)
  const onAbort = () => ac.abort(signal?.reason)
  if (signal) signal.addEventListener("abort", onAbort, { once: true })
  try {
    const res = await fetch(url(base, method), {
      method: "POST",
      headers: {
        "Content-Type": "application/connect+json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrf,
      },
      body: envelopeJSON(body ?? {}),
      signal: ac.signal,
    })
    if (!res.ok) {
      const text = await res.text().catch(() => "")
      let json = null
      try {
        json = text ? JSON.parse(text) : null
      } catch {}
      // a failed streaming call still answers in an envelope
      if (!json) {
        for (const env of readEnvelopes(Buffer.from(text, "latin1"))) if (env.json?.error) json = env.json
      }
      throw errorOf(json?.error ?? json, res.status)
    }
    const reader = res.body.getReader()
    let buf = Buffer.alloc(0)
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf = Buffer.concat([buf, Buffer.from(value)])
      let consumed = 0
      while (buf.length - consumed >= 5) {
        const flags = buf[consumed]
        const len = buf.readUInt32BE(consumed + 1)
        if (buf.length - consumed - 5 < len) break
        const bodyBuf = buf.subarray(consumed + 5, consumed + 5 + len)
        consumed += 5 + len
        if (flags === 2) {
          if (bodyBuf.length) {
            let t = null
            try {
              t = JSON.parse(bodyBuf.toString("utf8"))
            } catch {}
            if (t?.error) throw errorOf(t.error, 200)
          }
          continue
        }
        if (!bodyBuf.length) continue
        let json = null
        try {
          json = JSON.parse(bodyBuf.toString("utf8"))
        } catch {
          continue
        }
        if (json?.error) throw errorOf(json.error, 200)
        yield json
      }
      if (consumed) buf = buf.subarray(consumed)
    }
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener("abort", onAbort)
  }
}
