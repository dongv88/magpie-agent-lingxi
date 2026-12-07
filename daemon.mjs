// Detached daemon for the WPS Lingxi agent plugin.
//
// magpie's plugin host is short-lived (it is started and recycled), so the
// long-running work lives here instead: a local proxy and the CDP sync loop.
// main.js spawns this once; a lock keeps it single. It stops when the plugin
// host has not written a heartbeat for a few minutes (plugin off/removed).
import { createServer } from "node:http"
import { spawn, spawnSync } from "node:child_process"
import { readFile, appendFile } from "node:fs/promises"
import { readFileSync, writeSync, writeFileSync, openSync, closeSync, unlinkSync, statSync, existsSync, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const HOME = homedir()
const HERE = fileURLToPath(new URL(".", import.meta.url))
const CONFIG = join(HOME, ".config", "magpie", "lingxi.json")
// magpie's own config folder: $XDG_CONFIG_HOME/magpie when set, else
// ~/.config/magpie (internal/appdir.Config). Hardcoding ~/.config reads a stale
// copy on a machine whose XDG_CONFIG_HOME is elsewhere (a D: drive kept by the
// install-to-D-drive setup, a portable install), so settings.json there has no
// agentEfforts and the effort picked on the Agents page is never seen.
const MAGPIE_CONFIG = (() => {
  const x = process.env.XDG_CONFIG_HOME
  return x && /^([A-Za-z]:[\\/]|[\\/])/.test(x) ? join(x, "magpie") : join(HOME, ".config", "magpie")
})()
const PLUGINS = join(MAGPIE_CONFIG, "plugins.json")
const DATA = join(HOME, ".config", "magpie", "lingxi-agent")
const MARKER = join(DATA, "installed")
const INSTALL = join(DATA, "install.json")
const LOG = join(DATA, "daemon.log")
const LOCK = join(DATA, "daemon.lock")
const HEARTBEAT = join(DATA, "heartbeat")
const CDP_PORT = Number(process.env.LINGXI_CDP_PORT || 9222)
const PROXY_FIRST_PORT = Number(process.env.LINGXI_PROXY_PORT || 3426)
const DEFAULT_GATEWAY = "http://127.0.0.1:3425/v1"
const DEFAULT_KEY = "magpie"
const PREFIX = "magpie/"
const EXCLUDE = ["wps-lingxi/"]
const INTERVAL_MS = 5000
// Lingxi's own reasoning levels (the 深度思考 of its edit-model dialog), in its
// order; any other value it holds reads as "default", the level its model picks.
const EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"]
// magpie's order for the same levels, so one a model has no entry for goes to
// the nearest it does (catalog.EffortRank).
const EFFORT_RANK = ["none", "minimal", "low", "medium", "high", "xhigh", "max"]
// The level picked on magpie's Agents page for this agent (settings.json's
// agentEfforts, which the `effort: true` field the agent declares writes), else
// LINGXI_REASONING_EFFORT. "" follows what Lingxi already holds per model,
// "none" turns reasoning off, a level is written into every model magpie
// serves.
const AGENT_ID = "lingxi"
const SETTINGS = join(MAGPIE_CONFIG, "settings.json")
// The plugin host is short-lived: magpie loads it, runs it and recycles it, so a
// stale heartbeat does not mean the plugin is off. Liveness comes from the
// signals that do mean stop: the plugin turned off or removed in magpie, or the
// magpie gateway gone for good. Staying alive matters beyond syncing: the
// magpie/* entries in Lingxi point at this proxy, so a daemon that exits takes
// the models with it.
const PLUGIN_SPEC = "magpie-agent-lingxi"
const GATEWAY_DOWN_GRACE_MS = 10 * 60 * 1000
// Lingxi keeps its custom models in its renderer's localStorage, so the only
// way to write them is CDP, and CDP only exists when Lingxi starts with the
// debug port. magpie cannot pass that argument (a GUI app is reopened with no
// arguments, internal/agent/apprestart_windows.go), so the daemon restarts
// Lingxi itself when it has something to sync and the port is not there.
const SYNCED = join(DATA, "synced.json")
const RESTART_AT = join(DATA, "restart.json")
const SHORTCUTS = join(DATA, "shortcuts.json")
const SHORTCUT_OUT = join(DATA, "shortcuts-edit.json")
const RESTART_COOLDOWN_MS = 5 * 60 * 1000
const CDP_WAIT_MS = 20 * 1000
const CLOSE_WAIT_MS = 8000
const FORCE_CLOSE_WAIT_MS = 8000
// The debug port can only be given at startup. Instead of asking the user to
// remember launch-lingxi.cmd, the daemon adds the argument to every shortcut
// that starts Lingxi (desktop, Start menu, taskbar, startup folder, Run key),
// so a normal start always opens the port. A tray app that will not close on
// WM_CLOSE is ended and reopened once; both can be turned off from the env.
const NO_SHORTCUT = process.env.LINGXI_NO_SHORTCUT === "1"
const FORCE_CLOSE = process.env.LINGXI_NO_FORCE_RESTART !== "1"

let running = false
let lastErrAt = 0
let lastOkAt = 0
let gatewayDownSince = 0
let cdpError = ""
let lastRestartAt = 0
const logAt = new Map()
let proxyPort = 0
let upstreamBase = DEFAULT_GATEWAY.replace(/\/+$/, "").replace(/\/v1$/, "")
let upstreamKey = DEFAULT_KEY

async function log(line) {
  try { await appendFile(LOG, `[${new Date().toISOString()}] ${line}\n`) } catch {}
}

function logThrottled(key, line) {
  const now = Date.now()
  if (now - (logAt.get(key) || 0) > 60_000) { logAt.set(key, now); log(line) }
}

function acquireLock() {
  try {
    const fd = openSync(LOCK, "wx")
    writeSync(fd, String(process.pid))
    closeSync(fd)
    return true
  } catch (e) {
    if (e.code !== "EEXIST") return false
  }
  try {
    const pid = Number(readFileSync(LOCK, "utf8").trim())
    if (pid && pid !== process.pid) {
      try { process.kill(pid, 0); return false } catch {}
    }
  } catch {}
  try { unlinkSync(LOCK) } catch {}
  try {
    const fd = openSync(LOCK, "wx")
    writeSync(fd, String(process.pid))
    closeSync(fd)
    return true
  } catch { return false }
}

function releaseLock() {
  try {
    const pid = Number(readFileSync(LOCK, "utf8").trim())
    if (pid === process.pid) unlinkSync(LOCK)
  } catch {}
}

function heartbeatAge() {
  try { return Date.now() - statSync(HEARTBEAT).mtimeMs } catch { return Infinity }
}

// `magpie plugin off <spec>` keeps the plugin installed and only records
// `off: true` in plugins.json, so read the switch instead of inferring it from
// the heartbeat (which is stale whenever magpie simply is not calling the host).
async function pluginEnabled() {
  try {
    const j = JSON.parse(await readFile(PLUGINS, "utf8"))
    const list = Array.isArray(j?.plugins) ? j.plugins : null
    if (!list) return true
    const mine = list.filter((p) => typeof p?.spec === "string" && p.spec.includes(PLUGIN_SPEC))
    if (!mine.length) return false
    return !mine.some((p) => p.off === true)
  } catch {
    return true
  }
}

// Find WPS Lingxi and leave a marker the agent plugin's `dir` points at, so the
// agent is detected wherever the user installed it.
function detectExe() {
  const env = process.env.LINGXI_EXE || process.env.LINGXI_HOME
  if (env) {
    const p = /\.exe$/i.test(env) ? env : join(env, "WPS 灵犀.exe")
    if (existsSync(p)) return p
  }
  const ps = `$d = Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match '灵犀|lingxi' } | Select-Object -First 1; if ($d) { if ($d.DisplayIcon) { ($d.DisplayIcon -split ',')[0] } elseif ($d.InstallLocation) { Join-Path $d.InstallLocation 'WPS 灵犀.exe' } }`
  try {
    // powershellPath: a daemon started by WMI does not always get System32 on its
    // PATH, and a bare "powershell.exe" then fails with ENOENT (no detection, no
    // debug port on the shortcuts).
    const r = spawnSync(powershellPath(), ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", timeout: 10000, windowsHide: true })
    const out = (r.stdout || "").trim().split(/\r?\n/).filter(Boolean).pop()
    if (out && existsSync(out)) return out
  } catch {}
  const local = process.env.LOCALAPPDATA || ""
  const candidates = [
    local && join(local, "Programs", "lingxi-desktop", "WPS 灵犀.exe"),
    local && join(local, "Programs", "WPS 灵犀", "WPS 灵犀.exe"),
    "C:\\Program Files\\WPS 灵犀\\WPS 灵犀.exe",
    "C:\\Program Files (x86)\\WPS 灵犀\\WPS 灵犀.exe",
    "D:\\Install file\\lingxi\\lingxi-desktop\\WPS 灵犀.exe",
  ].filter(Boolean)
  return candidates.find((p) => existsSync(p)) || ""
}

function ensureInstall() {
  try { mkdirSync(DATA, { recursive: true }) } catch {}
  const exe = detectExe()
  if (!exe) return ""
  try {
    mkdirSync(MARKER, { recursive: true })
    writeFileSync(join(MARKER, "installed.txt"), exe)
    writeFileSync(INSTALL, JSON.stringify({ exe, dir: dirname(exe), detectedAt: new Date().toISOString() }, null, 2))
  } catch {}
  return exe
}

// Windows helpers. PowerShell is run with -EncodedCommand so the app's path
// (which holds non-ASCII) never goes through a command line's code page.
function powershellPath() {
  const root = process.env.SystemRoot || process.env.windir || "C:\\Windows"
  const candidates = [
    join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    join(root, "SysWOW64", "WindowsPowerShell", "v1.0", "powershell.exe"),
  ]
  return candidates.find((p) => existsSync(p)) || "powershell.exe"
}

function psRun(script, env) {
  const encoded = Buffer.from(script, "utf16le").toString("base64")
  return spawnSync(powershellPath(), ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
    encoding: "utf8", timeout: 30000, windowsHide: true,
    env: env ? { ...process.env, ...env } : undefined,
  })
}

function lingxiExe() {
  try {
    const j = JSON.parse(readFileSync(INSTALL, "utf8"))
    if (j.exe && existsSync(j.exe)) return j.exe
  } catch {}
  return ensureInstall()
}

async function lingxiPids(exe) {
  const quoted = String(exe).replace(/'/g, "''")
  const r = psRun(`Get-Process -ErrorAction SilentlyContinue | Where-Object { try { $_.Path -eq '${quoted}' } catch { $false } } | ForEach-Object { [string]$_.Id }`)
  return (r.stdout || "").split(/\r?\n/).map((s) => s.trim()).filter((s) => /^\d+$/.test(s)).map(Number)
}

// CloseMainWindow is a WM_CLOSE, not a kill: Lingxi gets to ask its questions
// and to keep what the user is in the middle of. A tray app hides its window
// instead of quitting, though, and the debug port can only be given at startup,
// so a window that stays open is ended and reopened rather than left alone.
async function closeLingxi(exe, pids) {
  psRun(`foreach ($id in @(${pids.join(",")})) { $p = Get-Process -Id $id -ErrorAction SilentlyContinue; if ($p) { [void]$p.CloseMainWindow() } }`)
  const until = Date.now() + CLOSE_WAIT_MS
  while (Date.now() < until) {
    if (!(await lingxiPids(exe)).length) return true
    await sleep(400)
  }
  if (!FORCE_CLOSE) return false
  await log("Lingxi stayed open after WM_CLOSE; ending it to give it the debug port")
  const name = String(exe).split(/[\\/]/).pop()
  psRun(`taskkill /F /T /IM "${name}"`)
  const until2 = Date.now() + FORCE_CLOSE_WAIT_MS
  while (Date.now() < until2) {
    if (!(await lingxiPids(exe)).length) return true
    await sleep(300)
  }
  return false
}

// Adding the argument to the shortcuts is what makes a normal start open the
// debug port, so the restart above happens at most once per start entry that
// cannot be written (the public desktop needs admin rights). Backups of the
// original arguments go to shortcuts.json so the change can be undone.
const SHORTCUT_PS = `
$ErrorActionPreference = 'SilentlyContinue'
$exe = $env:LINGXI_EXE
$add = ' --remote-debugging-port=' + $env:LINGXI_CDP
if (-not $exe) { exit 0 }
$changed = @()
$backs = @()
$sh = New-Object -ComObject WScript.Shell
$roots = @(
  [Environment]::GetFolderPath('Desktop'),
  [Environment]::GetFolderPath('CommonDesktopDirectory'),
  [Environment]::GetFolderPath('Programs'),
  [Environment]::GetFolderPath('CommonPrograms'),
  [Environment]::GetFolderPath('Startup'),
  [Environment]::GetFolderPath('CommonStartup'),
  (Join-Path $env:APPDATA 'Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar')
)
foreach ($root in $roots) {
  if (-not $root -or -not (Test-Path $root)) { continue }
  Get-ChildItem $root -Recurse -Filter *.lnk -ErrorAction SilentlyContinue | ForEach-Object {
    try {
      $s = $sh.CreateShortcut($_.FullName)
      if ($s.TargetPath -and ($s.TargetPath -ieq $exe) -and ([string]$s.Arguments -notmatch 'remote-debugging-port')) {
        $backs += [pscustomobject]@{ kind = 'lnk'; path = $_.FullName; args = [string]$s.Arguments }
        $s.Arguments = ([string]$s.Arguments).TrimEnd() + $add
        $s.Save()
        $changed += $_.FullName
      }
    } catch {}
  }
}
foreach ($rk in @('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run')) {
  $key = Get-Item $rk -ErrorAction SilentlyContinue
  if (-not $key) { continue }
  foreach ($name in $key.GetValueNames()) {
    $v = [string]$key.GetValue($name)
    if ($v -and $v.IndexOf($exe, [StringComparison]::OrdinalIgnoreCase) -ge 0 -and $v -notmatch 'remote-debugging-port') {
      try {
        $backs += [pscustomobject]@{ kind = 'run'; path = $rk; name = $name; value = $v }
        Set-ItemProperty -Path $rk -Name $name -Value ($v.TrimEnd() + $add)
        $changed += ($rk + ' :: ' + $name)
      } catch {}
    }
  }
}
$obj = [pscustomobject]@{ changed = @($changed); backup = @($backs) }
$json = ConvertTo-Json $obj -Compress -Depth 4
[IO.File]::WriteAllText($env:LINGXI_SHORTCUT_OUT, $json, (New-Object Text.UTF8Encoding($false)))
`

function asList(x) {
  return Array.isArray(x) ? x : x ? [x] : []
}

function readShortcutBackups() {
  try {
    const j = JSON.parse(readFileSync(SHORTCUTS, "utf8").replace(/^\uFEFF/, ""))
    return Array.isArray(j) ? j : []
  } catch { return [] }
}

async function giveShortcutsDebugPort(exe) {
  if (NO_SHORTCUT || !exe) return
  try {
    psRun(SHORTCUT_PS, { LINGXI_EXE: exe, LINGXI_CDP: String(CDP_PORT), LINGXI_SHORTCUT_OUT: SHORTCUT_OUT })
    let j = null
    try { j = JSON.parse(readFileSync(SHORTCUT_OUT, "utf8").replace(/^\uFEFF/, "")) } catch {}
    try { unlinkSync(SHORTCUT_OUT) } catch {}
    const changed = asList(j?.changed)
    if (!changed.length) return
    const known = readShortcutBackups()
    const keyOf = (b) => [b.kind, b.path, b.name || ""].join("\n")
    const have = new Set(known.map(keyOf))
    for (const b of asList(j?.backup)) {
      const k = keyOf(b)
      if (!have.has(k)) { have.add(k); known.push(b) }
    }
    try { writeFileSync(SHORTCUTS, JSON.stringify(known, null, 2)) } catch {}
    await log(`gave the debug port to ${changed.length} Lingxi shortcut(s): ${changed.join(" | ")}`)
  } catch (e) {
    await log("could not update Lingxi shortcuts: " + e.message)
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function readSynced() {
  try { return JSON.parse(readFileSync(SYNCED, "utf8")) } catch { return {} }
}

// effort is the level last written into 灵犀, so the same pick is not applied
// twice (see the enforce flag in sync).
function writeSynced(hash, effort) {
  try { writeFileSync(SYNCED, JSON.stringify({ hash, at: new Date().toISOString(), effort })) } catch {}
}

// A failed restart must not repeat on every magpie start, so the cooldown is
// kept on disk as well as in memory.
function lastRestartAge() {
  let at = lastRestartAt
  try { at = Math.max(at, Number(JSON.parse(readFileSync(RESTART_AT, "utf8")).at) || 0) } catch {}
  return Date.now() - at
}

// Lingxi is running without the debug port but has models to receive: restart
// it with the port, which is the only moment the argument can be given.
async function restartLingxiWithCdp() {
  if (process.env.LINGXI_NO_RESTART === "1") return false
  if (lastRestartAge() < RESTART_COOLDOWN_MS) return false
  const exe = lingxiExe()
  if (!exe) return false
  const pids = await lingxiPids(exe)
  if (!pids.length) {
    logThrottled("notrunning", "Lingxi is not running; its models are synced once it starts")
    return false
  }
  lastRestartAt = Date.now()
  try { writeFileSync(RESTART_AT, JSON.stringify({ at: lastRestartAt })) } catch {}
  await log(`restarting Lingxi with --remote-debugging-port=${CDP_PORT} to sync (pid ${pids.join(",")})`)
  if (!(await closeLingxi(exe, pids))) {
    await log("Lingxi did not close (a dialog or a tray icon may be holding it); not forcing it, models stay unsynced")
    return false
  }
  try {
    spawn(exe, [`--remote-debugging-port=${CDP_PORT}`], { detached: true, stdio: "ignore", windowsHide: false }).unref()
  } catch (e) {
    await log("could not start Lingxi again: " + e.message)
    return false
  }
  const until = Date.now() + CDP_WAIT_MS
  while (Date.now() < until) {
    if (await cdpPage()) { await log("Lingxi is up with the debug port"); return true }
    await sleep(500)
  }
  await log(`Lingxi did not open the debug port within ${CDP_WAIT_MS / 1000}s`)
  return false
}

async function readConfig() {
  try {
    const j = JSON.parse(await readFile(CONFIG, "utf8"))
    const gateway = typeof j.gateway === "string" && j.gateway.trim() ? j.gateway.trim() : DEFAULT_GATEWAY
    return {
      model: typeof j.model === "string" && j.model.trim() ? j.model.trim() : "",
      gateway,
      key: typeof j.key === "string" && j.key ? j.key : DEFAULT_KEY,
    }
  } catch {
    return { model: "", gateway: DEFAULT_GATEWAY, key: DEFAULT_KEY }
  }
}

function upstreamOf(gateway) {
  return gateway.replace(/\/+$/, "").replace(/\/v1$/, "")
}

// normalizeEffort is a level Lingxi understands, "none" for reasoning off, ""
// to follow the level Lingxi already holds for a model.
function normalizeEffort(v) {
  const s = typeof v === "string" ? v.trim().toLowerCase() : ""
  if (!s || s === "default" || s === "off" || s === "follow" || s === "dynamic") return ""
  if (s === "none" || s === "disabled") return "none"
  return EFFORT_LEVELS.includes(s) ? s : ""
}

// readEffort is the reasoning level picked for this agent on magpie's Agents
// page, else LINGXI_REASONING_EFFORT ("" to follow Lingxi's own choice).
async function readEffort() {
  const env = normalizeEffort(process.env.LINGXI_REASONING_EFFORT)
  if (env) return env
  try {
    const j = JSON.parse(await readFile(SETTINGS, "utf8"))
    const picked = j?.agentEfforts?.[AGENT_ID] ?? j?.agentEfforts?.[AGENT_ID.toUpperCase()]
    return normalizeEffort(picked)
  } catch {
    return ""
  }
}

// effortLevelsOf is a model's reasoning levels as Lingxi names them, [] for a
// model that doesn't reason: magpie's catalog gives the same levels (with
// "none" for off, which Lingxi has no entry for).
function effortLevelsOf(m) {
  const raw = Array.isArray(m?.reasoning_levels) && m.reasoning_levels.length
    ? m.reasoning_levels
    : Array.isArray(m?.supported_reasoning_levels)
      ? m.supported_reasoning_levels.map((e) => (typeof e === "string" ? e : e?.effort))
      : []
  const levels = raw
    .map((l) => String(l || "").trim().toLowerCase())
    .filter((l) => EFFORT_LEVELS.includes(l))
  if (levels.length) return [...new Set(levels)]
  return m?.reasoning === true ? EFFORT_LEVELS.slice() : []
}

// magpieModels is the models magpie serves, each with the levels it reasons at.
async function magpieModels(gateway, key) {
  const url = `${gateway.replace(/\/+$/, "")}/models`
  const r = await fetch(url, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(4000) })
  if (!r.ok) throw new Error(`GET ${url} -> ${r.status}`)
  const j = await r.json()
  return (j.data || [])
    .filter((m) => typeof m?.id === "string" && !EXCLUDE.some((p) => m.id === p || m.id.startsWith(p)))
    .map((m) => ({ id: m.id, levels: effortLevelsOf(m) }))
}

function encKey(k) {
  return "__CLAW_ENC__" + Buffer.from(encodeURIComponent(k), "utf8").toString("base64")
}

// ── local proxy: magpie/<id> on the wire, <id> upstream ──────────────────────
function stripPrefix(model) {
  return typeof model === "string" && model.startsWith(PREFIX) ? model.slice(PREFIX.length) : model
}

async function handleProxy(req, res) {
  try {
    const path = (req.url || "/").split("?")[0]
    const allowed =
      path === "/v1/chat/completions" || path === "/chat/completions" ||
      path === "/v1/models" || path === "/models" ||
      path === "/v1/messages" || path === "/messages"
    if (!allowed) { res.writeHead(404); res.end(); return }

    if ((path === "/v1/models" || path === "/models") && req.method === "GET") {
      const cfg = await readConfig()
      const models = await magpieModels(cfg.gateway, cfg.key)
      const payload = {
        object: "list",
        data: models.map((m) => ({ id: PREFIX + m.id, object: "model", owned_by: "magpie" })),
      }
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify(payload))
      return
    }

    const chunks = []
    for await (const c of req) chunks.push(c)
    let body = Buffer.concat(chunks).toString("utf8")
    if (body) {
      try {
        const j = JSON.parse(body)
        if (j && typeof j === "object" && "model" in j) j.model = stripPrefix(j.model)
        body = JSON.stringify(j)
      } catch {}
    }

    const upstreamPath = path.startsWith("/v1/") ? path : "/v1" + path
    const upstream = await fetch(`${upstreamBase}${upstreamPath}`, {
      method: req.method,
      headers: {
        "content-type": req.headers["content-type"] || "application/json",
        accept: req.headers["accept"] || "application/json",
        authorization: `Bearer ${upstreamKey}`,
      },
      body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
    })

    const headers = { "content-type": upstream.headers.get("content-type") || "application/json", "cache-control": "no-cache" }
    res.writeHead(upstream.status, headers)
    if (upstream.body) {
      const reader = upstream.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        res.write(Buffer.from(value))
      }
    }
    res.end()
  } catch (e) {
    try { res.writeHead(502, { "content-type": "text/plain" }); res.end("lingxi proxy: " + e.message) } catch {}
  }
}

function startProxy() {
  return new Promise((resolve) => {
    let port = PROXY_FIRST_PORT
    const tryListen = () => {
      const server = createServer(handleProxy)
      server.once("error", () => {
        if (port >= PROXY_FIRST_PORT + 9) { resolve(0); return }
        port++
        tryListen()
      })
      server.listen(port, "127.0.0.1", () => {
        proxyPort = port
        log(`proxy on 127.0.0.1:${port} -> ${upstreamBase}`)
        resolve(port)
      })
    }
    tryListen()
  })
}

// ── CDP ─────────────────────────────────────────────────────────────────────
async function cdpPage() {
  cdpError = ""
  let list
  try {
    const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json`, { signal: AbortSignal.timeout(1500) })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    list = await r.json()
  } catch (e) {
    cdpError = e.message
    return null
  }
  return (
    list.find((t) => t.type === "page" && /lingxi\.wps\.cn/.test(t.url || "")) ||
    list.find((t) => t.type === "page" && t.webSocketDebuggerUrl) ||
    null
  )
}

class CDP {
  constructor(url) { this.url = url; this.id = 0; this.pending = new Map() }
  async open() {
    this.ws = new WebSocket(this.url)
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error("CDP connect timeout")), 4000)
      this.ws.addEventListener("open", () => { clearTimeout(t); res() }, { once: true })
      this.ws.addEventListener("error", (e) => { clearTimeout(t); rej(new Error(e.message || "CDP error")) }, { once: true })
    })
    this.ws.addEventListener("message", (ev) => {
      let m
      try { m = JSON.parse(typeof ev.data === "string" ? ev.data : ev.data.toString()) } catch { return }
      if (m.id && this.pending.has(m.id)) {
        const p = this.pending.get(m.id); this.pending.delete(m.id); clearTimeout(p.t)
        m.error ? p.j(new Error(m.error.message || "CDP error")) : p.r(m.result)
      }
    })
  }
  send(method, params = {}, timeout = 8000) {
    const id = ++this.id
    return new Promise((r, j) => {
      const t = setTimeout(() => { this.pending.delete(id); j(new Error("CDP timeout " + method)) }, timeout)
      this.pending.set(id, { r, j, t })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  close() { try { this.ws.close() } catch {} }
}

async function syncOnce() {
  if (running) return
  running = true
  try {
    const cfg = await readConfig()
    upstreamBase = upstreamOf(cfg.gateway)
    upstreamKey = cfg.key
    let models
    try {
      models = await magpieModels(cfg.gateway, cfg.key)
      gatewayDownSince = 0
    } catch (e) {
      if (!gatewayDownSince) gatewayDownSince = Date.now()
      logThrottled("gateway", `magpie gateway ${cfg.gateway} unreachable: ${e.message}`)
      return
    }
    if (!models.length) { logThrottled("empty", "no magpie models to sync"); return }
    if (!proxyPort) { logThrottled("proxy", "proxy not listening yet"); return }

    const effort = await readEffort()
    // Apply the level picked in magpie once, the first time it is seen. After
    // that 灵犀 owns the level: editing 深度思考 in its edit-model dialog sticks
    // instead of being written back (which would also reload the page).
    const enforce = effort !== "" && effort !== (readSynced().effort || "")
    const endpoint = `http://127.0.0.1:${proxyPort}/v1`
    const entries = models.map((m) => ({
      id: "magpie_" + m.id.replace(/[^a-zA-Z0-9._-]+/g, "_"),
      provider_id: "custom",
      endpoint,
      model_name: PREFIX + m.id,
      api_key: encKey(cfg.key),
      api_format: "chat_completions",
      // the levels this model reasons at, for the level picked below; not
      // a field Lingxi stores
      levels: m.levels,
    }))
    const idByModel = new Map(models.map((m, i) => [m.id, entries[i].id]))
    const wantedSel = cfg.model && idByModel.has(cfg.model) ? "custom_model_" + idByModel.get(cfg.model) : ""
    // What Lingxi should end up holding. Once it holds exactly this, a Lingxi
    // that runs without the debug port needs nothing from us.
    const hash = JSON.stringify({ models, sel: wantedSel, endpoint, effort })

    const page = await cdpPage()
    if (!page) {
      const synced = readSynced()
      if (synced.hash === hash) {
        logThrottled("idle", "Lingxi is closed to CDP, and it already holds these models")
        return
      }
      logThrottled("cdp", `Lingxi has no page on CDP port ${CDP_PORT} (${cdpError || "no matching target"})`)
      await restartLingxiWithCdp()
      return
    }

    const cdp = new CDP(page.webSocketDebuggerUrl)
    await cdp.open()
    const expr = `(() => {
      const KEY = 'claw_custom_model_configs';
      const SEL = 'cowork_model_option_v2';
      const PREV = 'magpie_prev_model_option';
      const APPLIED = 'magpie_applied_model';
      const MAGPIE_ID = 'magpie_';
      const entries = ${JSON.stringify(entries)};
      const wantedSel = ${JSON.stringify(wantedSel)};
      const cfgModel = ${JSON.stringify(cfg.model)};
      const effort = ${JSON.stringify(effort)};
      const enforce = ${JSON.stringify(enforce)};
      const LEVELS = ${JSON.stringify(EFFORT_LEVELS)};
      const RANK = ${JSON.stringify(EFFORT_RANK)};
      // nearest is the level this model has closest to the one picked (magpie's
      // catalog.NearestEffort: ties go to the higher level).
      const nearest = (want, levels) => {
        if (!Array.isArray(levels) || !levels.length || levels.includes(want)) return want;
        const at = RANK.indexOf(want);
        if (at < 0) return want;
        let best = want, dist = RANK.length;
        for (const l of levels) {
          const i = RANK.indexOf(l);
          if (i < 0 || l === 'none') continue;
          const d = Math.abs(i - at);
          if (d < dist || (d === dist && i > at)) { best = l; dist = d; }
        }
        return best;
      };
      let cur = [];
      try { cur = JSON.parse(localStorage.getItem(KEY) || '[]') } catch (e) {}
      if (!Array.isArray(cur)) cur = [];
      const kept = cur.filter(e => !(e && String(e.id || '').startsWith(MAGPIE_ID)));
      const prev = new Map(cur.filter(e => e && String(e.id || '').startsWith(MAGPIE_ID)).map(e => [e.id, e]));
      const next = kept.concat(entries.map((e) => {
        // the model's own levels are ours, not a field Lingxi stores
        const { levels, ...base } = e;
        const old = prev.get(e.id) || {};
        let reasoning = false, level = 'default';
        if (!enforce) {
          // the pick was applied already, so Lingxi owns this model's level now
          // (users change it in its edit-model dialog); keep what it holds
          reasoning = old.reasoning === true;
          level = reasoning && LEVELS.includes(old.reasoning_effort) ? old.reasoning_effort : 'default';
        } else if (effort === 'none') {
          // off, whichever level the model reasons at
        } else {
          // the level just picked in magpie, at the nearest this model reasons
          // at; a model that doesn't reason keeps it off
          reasoning = levels.length > 0;
          level = reasoning ? nearest(effort, levels) : 'default';
        }
        return { ...base, reasoning, reasoning_effort: level, support_multimodal: old.support_multimodal === true };
      }));
      let changed = false;
      if (JSON.stringify(next) !== JSON.stringify(cur)) { localStorage.setItem(KEY, JSON.stringify(next)); changed = true; }
      const nowSel = localStorage.getItem(SEL) || '';
      let applied = localStorage.getItem(APPLIED) || '';
      if (!applied && nowSel.startsWith('custom_model_magpie_')) {
        applied = cfgModel;
        localStorage.setItem(APPLIED, applied);
      }
      if (wantedSel) {
        if (applied !== cfgModel) {
          if (nowSel && !nowSel.startsWith('custom_model_magpie_') && !localStorage.getItem(PREV)) {
            localStorage.setItem(PREV, nowSel);
          }
          if (nowSel !== wantedSel) { localStorage.setItem(SEL, wantedSel); changed = true; }
          localStorage.setItem(APPLIED, cfgModel);
        }
      } else if (applied) {
        if (localStorage.getItem(PREV)) { localStorage.setItem(SEL, localStorage.getItem(PREV)); localStorage.removeItem(PREV); }
        localStorage.removeItem(APPLIED);
        changed = true;
      }
      return { changed, count: next.length, selected: localStorage.getItem(SEL) || '', models: entries.map(e => e.model_name) };
    })()`
    const out = await cdp.send("Runtime.evaluate", { expression: expr, returnByValue: true })
    const val = out.result?.value || {}
    writeSynced(hash, effort)
    if (val.changed) {
      await log(`synced ${val.count} models at ${(enforce ? effort : "") || "Lingxi's own"} effort, selected=${val.selected || "(none)"}`)
      await cdp.send("Runtime.evaluate", { expression: "setTimeout(() => location.reload(), 600); true", returnByValue: true }).catch(() => {})
    } else if (Date.now() - lastOkAt > 60 * 60 * 1000) {
      lastOkAt = Date.now()
      await log(`ok, ${val.count} models in Lingxi, selected=${val.selected || "(none)"}`)
    }
    cdp.close()
  } catch (e) {
    const now = Date.now()
    if (now - lastErrAt > 60_000) { lastErrAt = now; await log("sync error: " + e.message) }
  } finally {
    running = false
  }
}

async function cleanupLingxi() {
  const page = await cdpPage().catch(() => null)
  if (!page) return null
  const cdp = new CDP(page.webSocketDebuggerUrl)
  await cdp.open()
  const expr = `(() => {
    const KEY = 'claw_custom_model_configs';
    const SEL = 'cowork_model_option_v2';
    const PREV = 'magpie_prev_model_option';
    const APPLIED = 'magpie_applied_model';
    let cur = [];
    try { cur = JSON.parse(localStorage.getItem(KEY) || '[]') } catch (e) {}
    if (!Array.isArray(cur)) cur = [];
    const kept = cur.filter(e => !(e && String(e.id || '').startsWith('magpie_')));
    localStorage.setItem(KEY, JSON.stringify(kept));
    if (localStorage.getItem(PREV)) { localStorage.setItem(SEL, localStorage.getItem(PREV)); localStorage.removeItem(PREV); }
    localStorage.removeItem(APPLIED);
    return { removed: cur.length - kept.length, selected: localStorage.getItem(SEL) || '' };
  })()`
  const out = await cdp.send("Runtime.evaluate", { expression: expr, returnByValue: true })
  await cdp.send("Runtime.evaluate", { expression: "setTimeout(() => location.reload(), 400); true", returnByValue: true }).catch(() => {})
  cdp.close()
  return out.result?.value || null
}

// ── main ────────────────────────────────────────────────────────────────────
try { mkdirSync(DATA, { recursive: true }) } catch {}
if (!acquireLock()) {
  // Another daemon is already running.
  process.exit(0)
}
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { releaseLock(); process.exit(0) })
process.on("exit", releaseLock)

log(`daemon started pid=${process.pid} host-heartbeat-age=${Math.round(heartbeatAge() / 1000)}s`)
let lastExe = ""
const found = ensureInstall()
if (found) { lastExe = found; log(`lingxi at ${found}`) }
giveShortcutsDebugPort(found || lingxiExe()).catch(() => {})
startProxy().then((p) => { if (!p) log("proxy: no free port"); else syncOnce() })
setInterval(syncOnce, INTERVAL_MS)
setInterval(() => {
  const exe = ensureInstall()
  if (exe && exe !== lastExe) { lastExe = exe; log(`lingxi at ${exe}`) }
  // a Lingxi update can rewrite its shortcuts without the argument
  giveShortcutsDebugPort(exe).catch(() => {})
}, 10 * 60 * 1000)
setInterval(async () => {
  if (!(await pluginEnabled())) {
    log("plugin turned off or removed, cleaning up and stopping")
    try { await cleanupLingxi() } catch (e) { await log("cleanup error: " + e.message) }
    releaseLock()
    process.exit(0)
    return
  }
  if (gatewayDownSince && Date.now() - gatewayDownSince > GATEWAY_DOWN_GRACE_MS) {
    log(`magpie gateway gone for ${Math.round((Date.now() - gatewayDownSince) / 60000)} min, cleaning up and stopping`)
    try { await cleanupLingxi() } catch (e) { await log("cleanup error: " + e.message) }
    releaseLock()
    process.exit(0)
  }
}, 15_000)
