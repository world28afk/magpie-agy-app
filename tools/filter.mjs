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

console.log(failed ? `${failed} check(s) failed` : "FILTER OK")
process.exitCode = failed ? 1 : 0
