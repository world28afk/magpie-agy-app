// Unit checks for the protocol filter: reasoning, calls, plain text, fenced code.
import { createStreamFilter, parseAssistantText } from "../translate.mjs"

let failed = 0
function check(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  if (!ok) failed++
  console.log(`${ok ? "ok  " : "FAIL"} ${label}: ${JSON.stringify(got)}${ok ? "" : ` (want ${JSON.stringify(want)})`}`)
}

// a whole tagged turn arrives in one chunk
{
  const f = createStreamFilter({ enabled: true })
  const a = f.feed('<reasoning>I will read a.txt</reasoning><tool_call>{"name":"read","arguments":{"path":"a.txt"}}</tool_call>')
  const b = f.end()
  check("reasoning split out", a.reasoning, "I will read a.txt")
  check("no protocol in text", a.text + b.text, "")
  check("call parsed", f.calls.map((c) => `${c.name}:${c.args.path}`), ["read:a.txt"])
}

// the same turn, character by character (what streaming really looks like)
{
  const f = createStreamFilter({ enabled: true })
  let text = ""
  let reasoning = ""
  const all = '<reasoning>Plan: read a.txt then b.txt</reasoning><tool_call>{"name":"read","arguments":{"path":"a.txt"}}</tool_call>'
  for (const ch of all) {
    const o = f.feed(ch)
    text += o.text
    reasoning += o.reasoning
  }
  const tail = f.end()
  check("char-by-char reasoning", reasoning + tail.reasoning, "Plan: read a.txt then b.txt")
  check("char-by-char no leak", text + tail.text, "")
  check("char-by-char call", f.calls.length, 1)
}

// reasoning plus a spoken answer, no call
{
  const f = createStreamFilter({ enabled: true })
  const a = f.feed("<reasoning>Just a question</reasoning>The answer is 391.")
  const b = f.end()
  check("reasoning without call", a.reasoning, "Just a question")
  check("answer text kept", a.text + b.text, "The answer is 391.")
  check("no call invented", f.calls.length, 0)
}

// a fenced code block in a normal answer is not eaten
{
  const f = createStreamFilter({ enabled: true })
  const src = "```python\nprint(1)\n```"
  let text = ""
  for (const ch of src) text += f.feed(ch).text
  text += f.end().text
  check("code fence survives", text, src)
}

// a bad block is put back rather than lost
{
  const f = createStreamFilter({ enabled: true })
  const bad = "<tool_call>not json</tool_call>"
  let text = ""
  for (const ch of bad) text += f.feed(ch).text
  text += f.end().text
  check("bad block returned as text", text, bad)
}

// one-shot parsing takes the reasoning out too
{
  const one = parseAssistantText('<reasoning>why</reasoning><tool_call>{"name":"read","arguments":{"path":"b"}}</tool_call>')
  check("parse reasoning", one.reasoning, "why")
  check("parse text empty", one.text, "")
  check("parse call", one.calls.map((c) => c.name), ["read"])
  const two = parseAssistantText("Line one.\n\n```tool_call\n{\"name\":\"glob\",\"arguments\":{\"pattern\":\"*\"}}\n```")
  check("parse fence call", two.calls.map((c) => c.name), ["glob"])
  check("parse fence text", two.text, "Line one.")
}

console.log(failed ? `${failed} check(s) failed` : "FILTER OK")
process.exitCode = failed ? 1 : 0
