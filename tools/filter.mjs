// Unit checks for the protocol filter: calls, plain text, fenced code, malformed
// blocks. Reasoning is not part of the protocol any more.
import { createStreamFilter, parseAssistantText, toolProtocol } from "../translate.mjs"

let failed = 0
function check(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  if (!ok) failed++
  console.log(`${ok ? "ok  " : "FAIL"} ${label}: ${JSON.stringify(got)}${ok ? "" : ` (want ${JSON.stringify(want)})`}`)
}

// a whole tagged turn arrives in one chunk
{
  const f = createStreamFilter({ enabled: true })
  const a = f.feed('<tool_call>{"name":"read","arguments":{"path":"a.txt"}}</tool_call>')
  const b = f.end()
  check("no protocol in text", a + b, "")
  check("call parsed", f.calls.map((c) => `${c.name}:${c.args.path}`), ["read:a.txt"])
}

// the same turn, character by character (what streaming really looks like)
{
  const f = createStreamFilter({ enabled: true })
  let text = ""
  const all = 'Let me look.\n<tool_call>{"name":"read","arguments":{"path":"a.txt"}}</tool_call>'
  for (const ch of all) text += f.feed(ch)
  text += f.end()
  check("char-by-char text", text, "Let me look.\n")
  check("char-by-char call", f.calls.length, 1)
}

// a fenced code block in a normal answer is not eaten
{
  const f = createStreamFilter({ enabled: true })
  const src = "```python\nprint(1)\n```"
  let text = ""
  for (const ch of src) text += f.feed(ch)
  text += f.end()
  check("code fence survives", text, src)
}

// a bad block is put back rather than lost
{
  const f = createStreamFilter({ enabled: true })
  const bad = "<tool_call>not json</tool_call>"
  let text = ""
  for (const ch of bad) text += f.feed(ch)
  text += f.end()
  check("bad block returned as text", text, bad)
}

// one-shot parsing
{
  const one = parseAssistantText('<tool_call>{"name":"read","arguments":{"path":"b"}}</tool_call>')
  check("parse call", one.calls.map((c) => c.name), ["read"])
  check("parse text empty", one.text, "")
  const two = parseAssistantText('Line one.\n\n```tool_call\n{"name":"glob","arguments":{"pattern":"*"}}\n```')
  check("parse fence call", two.calls.map((c) => c.name), ["glob"])
  check("parse fence text", two.text, "Line one.")
  const three = parseAssistantText('{"name":"read","arguments":{"path":"c"}}')
  check("parse bare json call", three.calls.length, 1)
}

// the protocol says nothing about reasoning
{
  const proto = toolProtocol([{ name: "read", description: "r", parameters: { type: "object" } }], "auto")
  check("protocol has no reasoning block", /reasoning/i.test(proto), false)
  check("protocol still asks for tool_call", /<tool_call>/.test(proto), true)
}

// Observed from Gemini Neon: two bare JSON writes with no opening tags, each
// followed by </tool_call>, and a CSS payload larger than the old 16 KB flush.
{
  const css = ":root {\n  color-scheme: dark;\n  --bg: #1a1b1f;\n}\n" + "a { color: red; }\n".repeat(2600)
  const raw = "\n\n\n" + JSON.stringify({ name: "write", arguments: { path: "page/style.css", content: css } }) + "</tool_call>\n"
    + JSON.stringify({ name: "write", arguments: { path: "page/app.js", content: "console.log('ok')\n" + "// \n".repeat(900) } }) + "</tool_call>"
  for (const chunk of [raw.length, 1, 7, 4096]) {
    const f = createStreamFilter({ enabled: true, toolNames: ["write", "read"] })
    let text = ""
    for (let i = 0; i < raw.length; i += chunk) text += f.feed(raw.slice(i, i + chunk))
    text += f.end()
    check(`bare writes split ${chunk}: no leaked text`, text, "")
    check(`bare writes split ${chunk}: two calls`, f.calls.map((c) => c.name), ["write", "write"])
    check(`bare writes split ${chunk}: large args intact`, f.calls[0]?.args.content === css, true)
    check(`bare writes split ${chunk}: second path`, f.calls[1]?.args.path, "page/app.js")
  }
  const one = parseAssistantText(raw, { toolNames: ["write", "read"] })
  check("one-shot bare writes text", one.text, "")
  check("one-shot bare writes calls", one.calls.map((c) => c.args.path), ["page/style.css", "page/app.js"])
  check("one-shot bare writes large args intact", one.calls[0]?.args.content === css, true)
}

// A normal JSON answer or a JSON example must survive even when tools exist.
{
  const answer = '{\n  "name": "demo",\n  "version": 1\n}'
  const f = createStreamFilter({ enabled: true, toolNames: ["write"] })
  const got = f.feed(answer) + f.end()
  check("plain JSON answer survives", got, answer)
  check("plain JSON answer is not a call", f.calls.length, 0)
  const one = parseAssistantText(answer, { toolNames: ["write"] })
  check("one-shot plain JSON survives", one.text, answer)
  check("one-shot plain JSON is not a call", one.calls.length, 0)
}

// A bare object naming an undeclared tool is text, not a call.
{
  const raw = '{"name":"shell","arguments":{"command":"dir"}}'
  const f = createStreamFilter({ enabled: true, toolNames: ["read"] })
  const got = f.feed(raw) + f.end()
  check("undeclared bare tool stays text", got, raw)
  check("undeclared bare tool makes no call", f.calls.length, 0)
}

// Arrays of calls and tagged calls with arrays still parse; an unterminated
// bare object is returned as text.
{
  const arr = '[{"name":"read","arguments":{"path":"a"}},{"name":"read","arguments":{"path":"b"}}]'
  const f = createStreamFilter({ enabled: true, toolNames: ["read"] })
  check("bare array swallowed", f.feed(arr.slice(0, 8)) + f.feed(arr.slice(8)) + f.end(), "")
  check("bare array calls", f.calls.map((c) => c.args.path), ["a", "b"])
  const bad = createStreamFilter({ enabled: true, toolNames: ["read"] })
  check("unterminated bare object returned as text", bad.feed('{"name":"read","arguments":{"path":"a"') + bad.end(), '{"name":"read","arguments":{"path":"a"')
  check("unterminated bare object makes no call", bad.calls.length, 0)
  const tagged = createStreamFilter({ enabled: true, toolNames: ["write"] })
  const body = '<tool_call>' + JSON.stringify({ name: "write", arguments: { path: "x", content: "x".repeat(20000) } }) + '</tool_call>'
  check("large tagged call swallowed", tagged.feed(body) + tagged.end(), "")
  check("large tagged call parsed", tagged.calls[0]?.args.content.length, 20000)
}

console.log(failed ? `${failed} check(s) failed` : "FILTER OK")
process.exitCode = failed ? 1 : 0
