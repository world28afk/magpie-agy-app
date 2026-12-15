// What the Providers page asks for, without Magpie in the way:
//   node tools/quota.mjs
// Prints the windows Magpie would draw and the account name it would use.

import { LanguageServer } from "../ls.mjs"
import { fetchCatalog } from "../models.mjs"
import { storedSignIn } from "../signin.mjs"
import { quotaToWindows } from "../index.mjs"
import { unary } from "../connect.mjs"

const ls = new LanguageServer({ log: (l) => console.error(l) })
await ls.start()

const who = await storedSignIn()
console.log(`account : ${who.email || "(unknown)"}  expires ${who.expiresAt ? new Date(who.expiresAt).toISOString() : "?"}`)

const summary = await unary(ls.base, ls.csrf, "RetrieveUserQuotaSummary", {})
const models = (await fetchCatalog(ls).catch(() => null)) || []
const windows = quotaToWindows(summary, models)

console.log(`models  : ${models.length}`)
console.log(`windows : ${windows.length}`)
for (const w of windows) {
  console.log(
    `  ${w.aside ? "*" : " "} ${String(w.name).padEnd(42)} ${w.used.toFixed(2).padStart(6)}%  reset ${w.resetsAt || "-"}  pool=${w.pool}`,
  )
}

await ls.stop()
process.exitCode = windows.length ? 0 : 1
