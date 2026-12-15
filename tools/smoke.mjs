// End-to-end check of the plugin without Magpie in the way.
//   node tools/smoke.mjs
// It starts the App's language server, lists models, streams an answer through
// the gateway's two faces, reads the quota, and exits non-zero on any failure.

import { LanguageServer, findLanguageServer, appVersion } from "../ls.mjs"
import { fetchCatalog, resolveModel } from "../models.mjs"
import { unary } from "../connect.mjs"
import { createGateway } from "../server.mjs"

const log = (l) => console.error(l)

async function main() {
  const bin = findLanguageServer()
  if (!bin) throw new Error("Antigravity is not installed: no resources/bin/language_server")
  console.log(`language server : ${bin}`)
  console.log(`app version     : ${appVersion(bin)}`)

  const ls = new LanguageServer({ log })
  await ls.start()
  console.log(`listening       : 127.0.0.1:${ls.port}`)

  const auth = await unary(ls.base, ls.csrf, "GetAuthStatus", {}).catch((e) => ({ error: e.message }))
  console.log(`auth            : ${JSON.stringify(auth).slice(0, 200)}`)

  const catalog = await fetchCatalog(ls)
  console.log(`models          : ${catalog ? catalog.length : 0}`)
  const pick = resolveModel(catalog, "gemini-4-hydrogen", "medium")
  console.log(`resolved        : ${pick.entry.id} -> ${pick.entry.model} thinking=${pick.thinkingLevel}`)

  const server = createGateway({ ls, log, onCatalog: () => {} })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  const port = server.address().port
  const base = `http://127.0.0.1:${port}`
  console.log(`gateway         : ${base}`)

  // OpenAI face, streaming
  const t0 = Date.now()
  const oa = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gemini-4-hydrogen", stream: true, messages: [{ role: "user", content: "Reply with exactly: AGY_APP_OK" }] }),
  })
  if (!oa.ok) throw new Error(`openai face: ${oa.status} ${await oa.text()}`)
  let text = ""
  let sawDone = false
  const reader = oa.body.getReader()
  const dec = new TextDecoder()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    for (const line of dec.decode(value).split("\n")) {
      if (!line.startsWith("data: ")) continue
      const payload = line.slice(6).trim()
      if (payload === "[DONE]") {
        sawDone = true
        continue
      }
      try {
        const j = JSON.parse(payload)
        text += j.choices?.[0]?.delta?.content || ""
      } catch {}
    }
  }
  console.log(`openai stream   : ${JSON.stringify(text.trim().slice(0, 80))} [DONE]=${sawDone} ${Date.now() - t0}ms`)

  // Anthropic face, streaming
  const an = await fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gemini-4-hydrogen", max_tokens: 64, stream: true, messages: [{ role: "user", content: [{ type: "text", text: "Reply with exactly: ANTHROPIC_OK" }] }] }),
  })
  if (!an.ok) throw new Error(`anthropic face: ${an.status} ${await an.text()}`)
  const anText = await an.text()
  const got = [...anText.matchAll(/"text_delta","text":"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]).join("")
  console.log(`anthropic stream: ${JSON.stringify(got.slice(0, 80))} message_stop=${anText.includes("message_stop")}`)

  // Anthropic face, one shot with usage
  const an2 = await fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gemini-4-hydrogen", max_tokens: 64, messages: [{ role: "user", content: "Say OK" }] }),
  })
  const an2j = await an2.json()
  console.log(`anthropic unary : ${JSON.stringify(an2j.content?.[0]?.text?.slice(0, 40))} usage=${JSON.stringify(an2j.usage)}`)

  // tool emulation
  const tool = await fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "gemini-4-hydrogen",
      max_tokens: 256,
      messages: [{ role: "user", content: "What is the secret? Use the tool." }],
      tools: [{ name: "get_secret", description: "Returns the secret", input_schema: { type: "object", properties: {} } }],
    }),
  })
  const toolj = await tool.json()
  console.log(`tool emulation  : stop_reason=${toolj.stop_reason} blocks=${JSON.stringify(toolj.content).slice(0, 160)}`)

  // quota
  const q = await unary(ls.base, ls.csrf, "RetrieveUserQuotaSummary", {})
  const buckets = (q?.groups || q?.response?.groups || []).flatMap((g) => (g.buckets || []).map((b) => `${g.displayName}/${b.displayName}=${((1 - b.remainingFraction) * 100).toFixed(1)}%`))
  console.log(`quota           : ${buckets.join("  ")}`)

  server.close()
  await ls.stop()

  const ok = sawDone && /AGY_APP_OK/.test(text) && /ANTHROPIC_OK/.test(got) && buckets.length > 0
  console.log(ok ? "SMOKE OK" : "SMOKE FAILED")
  process.exit(ok ? 0 : 1)
}

main().catch((err) => {
  console.error(`SMOKE FAILED: ${err.message}`)
  process.exit(1)
})

