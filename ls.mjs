// One language server per machine, shared by every plugin host.
//
// The Antigravity App runs exactly one language_server; running a second one
// means two processes on the same app data dir (same SQLite store, same
// presence locks) and two different "clients" from Google's point of view.
// Magpie restarts its plugin host for every change, so the server is announced
// in a small lock file instead of being owned by whichever host started it:
//
//   { pid, port, csrf, ideVersion }
//
// A later host attaches to the live one (proven live by an RPC with its token);
// a dead or unresponsive one is replaced.

import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { unary } from "./connect.mjs"

export const CLOUD_CODE_ENDPOINT = "https://daily-cloudcode-pa.googleapis.com"
export const API_SERVER_URL = "https://generativelanguage.googleapis.com"

const win = process.platform === "win32"

export function installDirs(env = process.env) {
  const home = os.homedir()
  const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local")
  return win
    ? [path.join(local, "Programs", "antigravity"), path.join(local, "Programs", "Antigravity"), path.join(env.ProgramFiles || "C:\\Program Files", "Antigravity")]
    : ["/Applications/Antigravity.app/Contents", "/opt/Antigravity", "/usr/share/antigravity"]
}

export function findLanguageServer(env = process.env) {
  if (env.AGY_APP_LS_PATH && fs.existsSync(env.AGY_APP_LS_PATH)) return env.AGY_APP_LS_PATH
  for (const dir of installDirs(env)) {
    const p = win ? path.join(dir, "resources", "bin", "language_server.exe") : path.join(dir, "resources", "bin", "language_server")
    if (fs.existsSync(p)) return p
  }
  return null
}

// appVersion is the version the App passes as --override_ide_version: its own
// package.json version, read out of resources/app.asar (8-byte header, the
// JSON header's length at offset 12, then file bodies).
export function appVersion(lsPath, env = process.env) {
  if (env.AGY_APP_IDE_VERSION) return env.AGY_APP_IDE_VERSION
  const install = lsPath ? path.dirname(path.dirname(path.dirname(lsPath))) : installDirs(env)[0]
  const asar = path.join(install, "resources", "app.asar")
  try {
    const fd = fs.openSync(asar, "r")
    try {
      const head = Buffer.alloc(16)
      fs.readSync(fd, head, 0, 16, 0)
      const size = head.readUInt32LE(12)
      const hb = Buffer.alloc(size)
      fs.readSync(fd, hb, 0, size, 16)
      const header = JSON.parse(hb.toString("utf8"))
      const pkg = header?.files?.["package.json"]
      if (pkg && !pkg.files) {
        const body = Buffer.alloc(Number(pkg.size))
        fs.readSync(fd, body, 0, body.length, 16 + size + Number(pkg.offset))
        const parsed = JSON.parse(body.toString("utf8"))
        if (parsed?.version) return String(parsed.version)
      }
    } finally {
      fs.closeSync(fd)
    }
  } catch {}
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(install, "resources", "app", "package.json"), "utf8"))
    if (parsed.version) return String(parsed.version)
  } catch {}
  return "2.40.0"
}

// The App passes a *relative* name (paths.getAppDataDirName() → "antigravity"),
// which the server resolves under GeminiDir (~/.gemini). An absolute path is
// refused: "app_data_dir: must not be absolute".
export function appDataDir(env = process.env) {
  return env.AGY_APP_DATA_DIR || "antigravity"
}

export function csrfToken() {
  return randomBytes(16).toString("hex")
}

// baseLsArgs, copied from the App's own dist/lsDefaults.js + dist/languageServer.js.
export function lsArgs({ ideVersion, csrf, appData, httpsPort = 0, httpPort = 0 }) {
  return [
    "--standalone",
    "--override_ide_name", "antigravity",
    "--subclient_type", "hub",
    "--override_ide_version", ideVersion,
    "--override_user_agent_name", "antigravity",
    "--https_server_port", String(httpsPort),
    "--http_server_port", String(httpPort),
    "--csrf_token", csrf,
    "--app_data_dir", appData,
    "--api_server_url", API_SERVER_URL,
    "--cloud_code_endpoint", CLOUD_CODE_ENDPOINT,
    "--enable_sidecars",
  ]
}

const HTTP_RE = /listening on \w+ port at (\d+) for HTTP\b(?!S)/i

export function lockPath() {
  const base = process.env.AGY_APP_STATE_DIR || path.join(os.homedir(), ".cache", "magpie-agy-app")
  return { dir: base, file: path.join(base, "language-server.json") }
}

function readLock() {
  try {
    return JSON.parse(fs.readFileSync(lockPath().file, "utf8"))
  } catch {
    return null
  }
}

function writeLock(rec) {
  const { dir, file } = lockPath()
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(file, JSON.stringify(rec))
  } catch {}
}

function clearLock(port) {
  const cur = readLock()
  if (!cur || !port || cur.port === port) {
    try {
      fs.unlinkSync(lockPath().file)
    } catch {}
  }
}

async function alive(rec) {
  if (!rec?.port || !rec?.csrf) return false
  try {
    const res = await fetch(`http://127.0.0.1:${rec.port}/exa.language_server_pb.LanguageServerService/GetAuthStatus`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Connect-Protocol-Version": "1", "x-antigravity-csrf-token": rec.csrf },
      body: "{}",
      signal: AbortSignal.timeout(8000),
    })
    return res.ok
  } catch {
    return false
  }
}

// LanguageServer is the shared instance: attach if one is live, else spawn.
export class LanguageServer {
  constructor({ env = process.env, log = () => {}, timeoutMs = 90_000 } = {}) {
    this.env = env
    this.log = log
    this.timeoutMs = timeoutMs
    this.proc = null // set only when this process owns the server
    this.port = 0
    this.csrf = ""
    this.ideVersion = ""
    this.starting = null
    this.stderrTail = ""
  }

  get base() {
    return this.port ? `http://127.0.0.1:${this.port}` : ""
  }

  async start() {
    if (this.port) return this
    if (this.starting) return this.starting
    this.starting = (async () => {
      const rec = readLock()
      if (rec && (await alive(rec))) {
        this.port = rec.port
        this.csrf = rec.csrf
        this.ideVersion = rec.ideVersion || ""
        this.log(`agy-app: attached to the running language server on 127.0.0.1:${this.port}`)
        return this
      }
      return this.#spawn()
    })().finally(() => {
      this.starting = null
    })
    return this.starting
  }

  async #spawn() {
    const ls = findLanguageServer(this.env)
    if (!ls) throw new Error("agy-app: Antigravity is not installed (no resources/bin/language_server)")
    this.ideVersion = appVersion(ls, this.env)
    this.csrf = csrfToken()
    const args = lsArgs({ ideVersion: this.ideVersion, csrf: this.csrf, appData: appDataDir(this.env) })
    this.log(`agy-app: starting ${ls} (ide_version ${this.ideVersion})`)
    this.port = 0
    this.stderrTail = ""

    const child = spawn(ls, args, {
      env: { ...this.env, ANTIGRAVITY_SERVER_CSRF_TOKEN: this.csrf },
      cwd: os.tmpdir(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })
    this.proc = child
    child.once("exit", () => {
      if (this.proc === child) {
        this.proc = null
        this.port = 0
      }
    })

    const port = await new Promise((resolve, reject) => {
      let settled = false
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        fn(value)
      }
      const timer = setTimeout(
        () => finish(reject, new Error(`agy-app: the language server printed no HTTP port within ${Math.round(this.timeoutMs / 1000)}s${this.stderrTail ? `: ${this.stderrTail.slice(-300)}` : ""}`)),
        this.timeoutMs,
      )
      const read = (chunk) => {
        const text = chunk.toString("utf8")
        this.stderrTail = (this.stderrTail + text).slice(-4000)
        const m = HTTP_RE.exec(text) || HTTP_RE.exec(this.stderrTail)
        if (m) finish(resolve, Number(m[1]))
      }
      child.stdout?.on("data", read)
      child.stderr?.on("data", read)
      child.once("error", (err) => finish(reject, new Error(`agy-app: could not start the language server: ${err.message}`)))
      child.once("exit", (code, sig) =>
        finish(reject, new Error(`agy-app: the language server exited early (${sig || code})${this.stderrTail ? `: ${this.stderrTail.slice(-300)}` : ""}`)),
      )
    })

    this.port = port
    writeLock({ pid: child.pid || 0, port, csrf: this.csrf, ideVersion: this.ideVersion, startedAt: Date.now() })
    this.log(`agy-app: language server on 127.0.0.1:${port} (pid ${child.pid})`)
    return this
  }

  // healthy proves the port answers right now; a server killed from outside
  // (or one whose process exited while this host was idle) leaves a stale
  // port behind, and every later request would be ECONNREFUSED.
  async healthy() {
    if (!this.port) return false
    try {
      const res = await fetch(`${this.base}/exa.language_server_pb.LanguageServerService/GetAuthStatus`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Connect-Protocol-Version": "1", "x-antigravity-csrf-token": this.csrf },
        body: "{}",
        signal: AbortSignal.timeout(6000),
      })
      return res.ok
    } catch {
      return false
    }
  }

  // reload drops the current port and starts (or attaches to) another server.
  async reload() {
    this.port = 0
    this.proc = null
    clearLock(0)
    return this.start()
  }

  // stop only stops a server this process started; an attached one belongs to
  // whoever started it.
  async stop() {
    const child = this.proc
    const port = this.port
    this.proc = null
    this.port = 0
    clearLock(port)
    if (!child || child.exitCode !== null) return
    try {
      if (win && child.pid) {
        const { spawnSync } = await import("node:child_process")
        spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore", windowsHide: true, timeout: 10_000 })
      } else {
        child.kill("SIGKILL")
      }
    } catch {}
  }

  async restart() {
    await this.stop()
    return this.start()
  }
}
