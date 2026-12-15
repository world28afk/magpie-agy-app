// Read-only view of the sign-in the Antigravity App keeps for itself.
//
// agy stores it with go-keyring: on Windows the generic credential
// "gemini:antigravity" in Credential Manager, whose blob is the JSON
//   {"token":{access_token, refresh_token, expiry, …}, "id_token_email": "…"}
// On macOS/Linux the same value lives in the login keychain / Secret Service.
//
// Nothing here writes, renews or forwards it: the only thing read is the
// account's own email, to name the account in Magpie's Providers page. The
// language server is what actually uses the token.

import { execFile } from "node:child_process"

export const SERVICE = "gemini"
export const USER = "antigravity"

export const WINDOWS_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -Namespace MagpieAgyApp -Name Cred -MemberDefinition @'
[DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
public static extern bool CredRead(string target, int type, int flags, out IntPtr cred);
[DllImport("advapi32.dll", EntryPoint = "CredFree")]
public static extern void CredFree(IntPtr cred);
'@
$p = [IntPtr]::Zero
if (-not [MagpieAgyApp.Cred]::CredRead('${SERVICE}:${USER}', 1, 0, [ref]$p)) {
  $e = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
  if ($e -eq 1168) { 'MISSING' } else { "ERROR $e" }
  exit 0
}
try {
  $ptr = [IntPtr]::Size
  $sizeAt = 8 + 2 * $ptr + 8
  $blobAt = $sizeAt + 4
  if ($blobAt % $ptr) { $blobAt += $ptr - ($blobAt % $ptr) }
  $size = [Runtime.InteropServices.Marshal]::ReadInt32($p, $sizeAt)
  $blob = [Runtime.InteropServices.Marshal]::ReadIntPtr($p, $blobAt)
  $bytes = New-Object byte[] $size
  if ($size -gt 0) { [Runtime.InteropServices.Marshal]::Copy($blob, $bytes, 0, $size) }
  'OK ' + [Convert]::ToBase64String($bytes)
} finally { [MagpieAgyApp.Cred]::CredFree($p) }
`

function run(file, args, timeout = 20_000) {
  return new Promise((resolve) => {
    try {
      execFile(file, args, { timeout, windowsHide: true, maxBuffer: 1024 * 1024, encoding: "utf8" }, (error, stdout) => {
        resolve({ code: error ? (typeof error.code === "number" ? error.code : -1) : 0, stdout: String(stdout ?? "") })
      })
    } catch {
      resolve({ code: -1, stdout: "" })
    }
  })
}

function decodeStored(value) {
  let text = String(value ?? "").trim()
  if (text.startsWith("go-keyring-base64:")) text = Buffer.from(text.slice(18), "base64").toString("utf8")
  else if (text.startsWith("go-keyring-encoded:")) text = Buffer.from(text.slice(20), "hex").toString("utf8")
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

// storedSignIn reads the App's own sign-in: { email, expiresAt } or {}.
export async function storedSignIn({ platform = process.platform, env = process.env } = {}) {
  let raw = ""
  if (platform === "win32") {
    const r = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", WINDOWS_SCRIPT])
    const out = r.stdout.trim().split(/\r?\n/).at(-1)?.trim() ?? ""
    if (!out.startsWith("OK ")) return {}
    raw = Buffer.from(out.slice(3), "base64").toString("utf8")
  } else if (platform === "darwin") {
    const r = await run("/usr/bin/security", ["find-generic-password", "-s", SERVICE, "-a", USER, "-w"])
    if (r.code !== 0) return {}
    raw = r.stdout
  } else {
    // Linux without a keyring: agy keeps the same JSON in its own file
    try {
      const { readFile } = await import("node:fs/promises")
      const path = await import("node:path")
      const os = await import("node:os")
      raw = await readFile(path.join(os.homedir(), ".gemini", "antigravity-cli", "antigravity-oauth-token"), "utf8")
    } catch {
      return {}
    }
  }
  const parsed = decodeStored(raw)
  if (!parsed) return {}
  const email = typeof parsed.id_token_email === "string" ? parsed.id_token_email.trim() : ""
  const expiry = Date.parse(parsed?.token?.expiry ?? "") || 0
  return { email, expiresAt: expiry, hasRefresh: Boolean(parsed?.token?.refresh_token) }
}
