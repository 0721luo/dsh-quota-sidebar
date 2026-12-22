/**
 * Host half of the quota sidebar.
 *
 * The browser cannot reach any of the three upstream APIs directly: their
 * responses carry no CORS headers, the Codex endpoint refuses non-app clients,
 * and the API keys must never enter the page. So this half owns the network
 * work and the credentials, and publishes one JSON snapshot on a same-origin
 * exact route that the Client half reads:
 *
 *     GET /dsh-quota/snapshot[?force=1]  ->  { generatedAt, providers: [...] }
 *
 * Four sources, each measured with its own credential (or CLI login) and its own failure:
 *   - DeepSeek  GET https://api.deepseek.com/user/balance       (prepaid balance, no expiry)
 *   - OpenCode  GET https://opencode.ai/zen/go/v1/usage         (Go subscription: rolling / weekly / monthly)
 *   - Codex     GET https://chatgpt.com/backend-api/wham/usage  (ChatGPT plan: 5h + weekly windows)
 *   - agy       `agy usage --json`                              (Antigravity CLI: per-group weekly + 5h remaining)
 *
 * Design rules this file keeps:
 *   1. One source failing never hides the other three; a previously good value
 *      is kept and marked `stale` instead of blanking the card.
 *   2. Credentials are resolved on every request and never cached, logged, or
 *      returned; the JSON projection lists fixed fields only. The agy CLI owns
 *      its login; this file never reads Google tokens and never returns stderr.
 *   3. A short-lived cache keeps a 60-second panel beat from re-hitting the
 *      upstreams; failures expire fast, rate limits back off long, and agy
 *      (a CLI spawn that refreshes quota state and can take ~10–20 s) caches for 5 minutes.
 *   4. The route answers loopback same-origin GET/HEAD only and is never cached.
 *
 * Transport note: Node's fetch ignores the Windows system proxy, and on this
 * machine chatgpt.com is only reachable through it. Each provider therefore
 * tries a direct request first and, on a transport failure, retries once through
 * an HTTP CONNECT tunnel to the discovered proxy; the decision is remembered so
 * the next beat does not pay the failed attempt again.
 */

import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import http from 'node:http'
import tls from 'node:tls'

/** Exact route the Client half fetches. */
const ROUTE_PATH = '/dsh-quota/snapshot'

/** A successful reading stays fresh this long (the panel's own beat is 60 s). */
const SUCCESS_TTL_MS = 120_000
/** A plain failure is retried on the next beat, not cached for long. */
const FAILURE_TTL_MS = 10_000
/** A 429 backs off for a while so we stop knocking on a limited key. */
const RATE_LIMIT_TTL_MS = 300_000
/** Per-provider overrides: agy spawns a CLI, refreshes quota state, and takes ~10–20 s. */
const SUCCESS_TTL_BY_PROVIDER = { agy: 300_000 }
const FAILURE_TTL_BY_PROVIDER = { agy: 60_000 }
/** Manual refresh cannot respawn agy faster than this; the cached answer is returned instead. */
const FORCE_MIN_GAP_BY_PROVIDER = { agy: 20_000 }
/** A missing CLI stays missing for a while; do not try to spawn it every minute. */
const NO_CLI_TTL_MS = 600_000
/** agy needs room for network + possible token refresh, but must not hold the snapshot forever. */
const AGY_TIMEOUT_MS = 45_000
/** A direct attempt is cheap to give up on; a proxied one needs room to breathe. */
const DIRECT_TIMEOUT_MS = 6_000
/** Measured on this machine: a chatgpt.com GET through the local proxy takes ~9 s. */
const TUNNEL_TIMEOUT_MS = 20_000
/** Upstream bodies are tiny; anything larger is treated as a bad response. */
const MAX_BODY_BYTES = 512 * 1024
/** Proxy discovery is cheap but not free: hold the answer for a minute. */
const PROXY_CACHE_MS = 60_000
/** Codex's own CLI polls the same endpoint at 60 s, so we stay well inside it. */
const CODEX_USER_AGENT = 'dsh-quota-sidebar/1.0 (+local DSH plugin)'

const ENDPOINTS = {
  deepseek: 'https://api.deepseek.com/user/balance',
  opencode: 'https://opencode.ai/zen/go/v1/usage',
  codex: 'https://chatgpt.com/backend-api/wham/usage',
}

/** Credential refs already present in this profile's DSH credential store. */
const KEY_REFS = {
  deepseek: 'DEEPSEEK_API_KEY',
  opencode: 'OPENCODE_API_KEY',
}

/** Fixed render order; also the order the client draws the cards in. */
const PROVIDER_ORDER = ['deepseek', 'opencode', 'codex', 'agy']

/** Hostnames a browser on this machine may legitimately use. */
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

/** Reading cache and in-flight dedupe, both keyed by provider id. */
const cache = new Map()
const inFlight = new Map()
/** Last successful payload per provider, served marked `stale` when a refresh fails. */
const lastGood = new Map()

/** Providers proven to need the proxy on this machine. */
const proxyPreferred = new Set()

/** Last discovered proxy: `{ at, value }` where value is null or `{host, port}`. */
let proxyCache = null

/** The agy executable that last worked; `null` re-probes the candidate list. */
let agyBinary = null

/** One provider failure in the shape the client renders. */
function failure(id, code, message, hint) {
  return { id, ok: false, code, error: message, hint: hint ?? null }
}

/** Read one credential value: DSH's store first, then the environment. */
async function readCredential(ctx, ref, envName) {
  const service = ctx.get('credentials')
  if (service !== undefined && typeof service.resolve === 'function') {
    try {
      const resolved = await service.resolve(ref)
      const value = resolved === undefined || resolved === null ? '' : String(resolved.value ?? '')
      if (value !== '') return value
    } catch {
      // A profile without a usable credential store falls through to the env.
    }
  }
  const fromEnv = process.env[envName]
  return typeof fromEnv === 'string' ? fromEnv.trim() : ''
}

/* ------------------------------------------------------------------ transport */

/** Parse a `retry-after` header in either of its two documented forms. */
function retryAfterMs(header) {
  if (typeof header !== 'string' || header === '') return undefined
  const seconds = Number(header)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000)
  const at = Date.parse(header)
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined
}

/** Map a transport error to one short message; never leaks key material. */
function transportMessage(error) {
  if (error instanceof Error && error.name === 'AbortError') return '请求超时'
  const text = error instanceof Error ? error.message : String(error)
  return text.length > 160 ? `${text.slice(0, 160)}…` : text
}

/** Turn a raw HTTP response body into the shape the provider fetchers read. */
function parseHttpResponse(buffer) {
  const separator = buffer.indexOf('\r\n\r\n')
  if (separator < 0) throw new Error('代理返回的响应无法解析')
  const head = buffer.subarray(0, separator).toString('utf8')
  const body = buffer.subarray(separator + 4)
  const lines = head.split('\r\n')
  const statusLine = lines.shift() ?? ''
  const status = Number(statusLine.split(' ')[1] ?? '0')

  const headers = {}
  for (const line of lines) {
    const at = line.indexOf(':')
    if (at <= 0) continue
    headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim()
  }

  let text
  if (headers['transfer-encoding']?.toLowerCase().includes('chunked')) {
    const chunks = []
    let offset = 0
    while (offset < body.length) {
      const lineEnd = body.indexOf('\r\n', offset)
      if (lineEnd < 0) break
      const size = Number.parseInt(body.subarray(offset, lineEnd).toString('ascii'), 16)
      if (!Number.isFinite(size) || size <= 0) break
      const start = lineEnd + 2
      chunks.push(body.subarray(start, start + size))
      offset = start + size + 2
    }
    text = Buffer.concat(chunks).toString('utf8')
  } else {
    const declared = Number(headers['content-length'])
    text = (Number.isFinite(declared) && declared >= 0 ? body.subarray(0, declared) : body).toString('utf8')
  }

  if (text.length > MAX_BODY_BYTES) throw new Error('响应体过大')

  let json = null
  if (text !== '') {
    try {
      json = JSON.parse(text)
    } catch {
      json = null
    }
  }
  return { status, retryAfterMs: retryAfterMs(headers['retry-after']), body: json }
}

/** Read the whole socket until the peer closes it. */
function readToEnd(socket, deadline) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    const fail = (error) => { cleanup(); reject(error) }
    const cleanup = () => {
      socket.removeListener('data', onData)
      socket.removeListener('end', onEnd)
      socket.removeListener('error', fail)
      socket.removeListener('close', onClose)
    }
    const onData = (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) { socket.destroy(); fail(new Error('响应体过大')); return }
      chunks.push(chunk)
    }
    const onEnd = () => { cleanup(); resolve(Buffer.concat(chunks)) }
    const onClose = () => { cleanup(); resolve(Buffer.concat(chunks)) }
    socket.on('data', onData)
    socket.on('end', onEnd)
    socket.on('error', fail)
    socket.on('close', onClose)
    const timer = setTimeout(() => { socket.destroy(); fail(new Error('请求超时')) }, deadline)
    socket.once('close', () => { clearTimeout(timer) })
  })
}

/** Open a CONNECT tunnel through the proxy and wrap it in TLS. */
function openTunnel(proxy, hostname, port, deadline) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: proxy.host,
      port: proxy.port,
      method: 'CONNECT',
      path: `${hostname}:${port}`,
      headers: { host: `${hostname}:${port}` },
      timeout: deadline,
    })
    request.once('connect', (response, socket, head) => {
      if (response.statusCode !== 200) {
        socket.destroy()
        reject(new Error(`代理 CONNECT 失败（HTTP ${response.statusCode}）`))
        return
      }
      if (head !== undefined && head.length > 0) socket.unshift(head)
      const secure = tls.connect({ socket, servername: hostname })
      const onError = (error) => { secure.destroy(); reject(error) }
      secure.once('error', onError)
      secure.once('secureConnect', () => {
        secure.removeListener('error', onError)
        resolve(secure)
      })
    })
    request.once('timeout', () => { request.destroy(new Error('代理连接超时')) })
    request.once('error', reject)
    request.end()
  })
}

/** One GET through the proxy tunnel, spoken as plain HTTP/1.1 over TLS. */
async function requestTunnel(proxy, url, headers, deadline) {
  const target = new URL(url)
  const hostname = target.hostname
  const port = target.port === '' ? 443 : Number(target.port)
  const secure = await openTunnel(proxy, hostname, port, deadline)
  try {
    const lines = [
      `GET ${target.pathname}${target.search} HTTP/1.1`,
      `host: ${hostname}`,
      'connection: close',
      'accept-encoding: identity',
    ]
    for (const [name, value] of Object.entries(headers)) lines.push(`${name}: ${value}`)
    secure.write(`${lines.join('\r\n')}\r\n\r\n`)
    const buffer = await readToEnd(secure, deadline)
    return parseHttpResponse(buffer)
  } finally {
    secure.destroy()
  }
}

/** One direct request through the global fetch with a hard deadline. */
async function requestDirect(url, init, deadline) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), deadline)
  try {
    const response = await fetch(url, { ...init, signal: controller.signal })
    const text = await response.text()
    if (text.length > MAX_BODY_BYTES) throw new Error('响应体过大')
    let body = null
    if (text !== '') {
      try {
        body = JSON.parse(text)
      } catch {
        body = null
      }
    }
    return { status: response.status, retryAfterMs: retryAfterMs(response.headers.get('retry-after')), body }
  } finally {
    clearTimeout(timer)
  }
}

/** One GET honouring the provider's remembered direct/proxy preference. */
async function requestJson(provider, url, init) {
  if (proxyPreferred.has(provider)) {
    const proxy = await resolveProxy()
    if (proxy === null) return requestDirect(url, init, DIRECT_TIMEOUT_MS)
    try {
      return await requestTunnel(proxy, url, init.headers ?? {}, TUNNEL_TIMEOUT_MS)
    } catch {
      // The proxy may have become unavailable: fall back to a direct attempt.
      const result = await requestDirect(url, init, DIRECT_TIMEOUT_MS)
      proxyPreferred.delete(provider)
      return result
    }
  }
  try {
    return await requestDirect(url, init, DIRECT_TIMEOUT_MS)
  } catch (error) {
    const proxy = await resolveProxy()
    if (proxy === null) throw error
    const result = await requestTunnel(proxy, url, init.headers ?? {}, TUNNEL_TIMEOUT_MS)
    proxyPreferred.add(provider)
    return result
  }
}

/* --------------------------------------------------------------------- proxy */

/** Split a WinINET `ProxyServer` value into its host and port. */
function parseProxyServer(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  const entries = value.split(';').map(part => part.trim()).filter(Boolean)
  let chosen = ''
  for (const entry of entries) {
    if (entry.toLowerCase().startsWith('https=')) { chosen = entry.slice(6); break }
    if (entry.toLowerCase().startsWith('http=') && chosen === '') chosen = entry.slice(5)
  }
  if (chosen === '') chosen = entries.find(entry => !entry.includes('=')) ?? ''
  if (chosen === '') return null
  const cleaned = chosen.replace(/^[a-z]+=/, '').replace(/^https?:\/\//, '')
  const at = cleaned.lastIndexOf(':')
  const host = (at < 0 ? cleaned : cleaned.slice(0, at)).trim()
  const port = at < 0 ? 80 : Number(cleaned.slice(at + 1))
  if (host === '' || !Number.isFinite(port) || port <= 0) return null
  return { host, port }
}

/** Read the WinINET per-user proxy through `reg.exe`, one value at a time. */
function queryRegistryProxy() {
  const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
  const run = (name) => new Promise((resolve) => {
    execFile('reg', ['query', key, '/v', name], { windowsHide: true, timeout: 3_000 }, (error, stdout) => {
      if (error !== null && error !== undefined) { resolve(''); return }
      const match = /REG_\w+\s+(.+)$/m.exec(String(stdout))
      resolve(match === null ? '' : match[1].trim())
    })
  })
  return (async () => {
    const enabled = await run('ProxyEnable')
    if (enabled !== '0x1' && enabled !== '1') return null
    return parseProxyServer(await run('ProxyServer'))
  })()
}

/** Discover the HTTPS proxy: environment first, then the Windows per-user setting. */
async function resolveProxy() {
  if (process.env.DSH_QUOTA_NO_PROXY === '1') return null
  const now = Date.now()
  if (proxyCache !== null && now < proxyCache.at + PROXY_CACHE_MS) return proxyCache.value

  let value = null
  for (const name of ['DSH_QUOTA_HTTPS_PROXY', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
    const raw = process.env[name]
    if (typeof raw === 'string' && raw.trim() !== '') {
      value = parseProxyServer(raw.trim())
      if (value !== null) break
    }
  }
  if (value === null && process.platform === 'win32') value = await queryRegistryProxy()

  proxyCache = { at: Date.now(), value }
  return value
}

/* ----------------------------------------------------------------- providers */

/** DeepSeek: prepaid balance. It has no expiry, so the card says so instead. */
async function fetchDeepSeek(ctx) {
  const key = await readCredential(ctx, KEY_REFS.deepseek, 'DEEPSEEK_API_KEY')
  if (key === '') {
    return failure('deepseek', 'NO_KEY', '没有找到 DeepSeek API Key。', 'DSH 凭据中缺少 DEEPSEEK_API_KEY。')
  }
  const { status, body } = await requestJson('deepseek', ENDPOINTS.deepseek, {
    headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
  })
  if (status === 401 || status === 403) {
    return failure('deepseek', 'AUTH', `DeepSeek 拒绝了这把 Key（HTTP ${status}）。`, '请到 DeepSeek 开放平台确认 Key 是否有效。')
  }
  if (status === 429) {
    return failure('deepseek', 'RATE_LIMITED', 'DeepSeek 限流了这次查询。', '已自动退避，稍后自动重试。')
  }
  if (status !== 200 || body === null || typeof body !== 'object') {
    return failure('deepseek', 'HTTP', `DeepSeek 返回 HTTP ${status}。`, '检查网络与代理设置。')
  }

  const infos = Array.isArray(body.balance_infos) ? body.balance_infos : []
  const balances = infos
    .filter(info => info !== null && typeof info === 'object')
    .map((info) => {
      const number = value => (Number.isFinite(Number(value)) ? Number(value) : null)
      return {
        currency: typeof info.currency === 'string' ? info.currency : 'CNY',
        total: number(info.total_balance),
        granted: number(info.granted_balance),
        toppedUp: number(info.topped_up_balance),
      }
    })
  // Prefer a currency that actually holds money; an all-zero wallet still shows one row.
  const primary = balances.find(entry => entry.total !== null && entry.total > 0) ?? balances[0] ?? null

  return {
    id: 'deepseek',
    ok: true,
    available: body.is_available !== false,
    balances,
    primary,
    // Prepaid balance does not expire; the client renders this as "no expiry".
    expiresAt: null,
  }
}

/** OpenCode Go: three rolling windows sharing one monthly allowance. */
async function fetchOpenCode(ctx) {
  const key = await readCredential(ctx, KEY_REFS.opencode, 'OPENCODE_API_KEY')
  if (key === '') {
    return failure('opencode', 'NO_KEY', '没有找到 OpenCode API Key。', 'DSH 凭据中缺少 OPENCODE_API_KEY。')
  }
  const { status, body } = await requestJson('opencode', ENDPOINTS.opencode, {
    headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
  })
  if (status === 401 || status === 403) {
    return failure('opencode', 'AUTH', `OpenCode 拒绝了这把 Key（HTTP ${status}）。`, '请到 opencode.ai 控制台确认订阅与 Key。')
  }
  if (status === 429) {
    return failure('opencode', 'RATE_LIMITED', 'OpenCode 限流了这次查询。', '已自动退避，稍后自动重试。')
  }
  if (status !== 200 || body === null || typeof body !== 'object') {
    return failure('opencode', 'HTTP', `OpenCode 返回 HTTP ${status}。`, '检查网络与代理设置。')
  }

  const usage = body.usage !== null && typeof body.usage === 'object' ? body.usage : null
  if (usage === null) {
    // A key without a Go subscription is a valid answer, not an error.
    return { id: 'opencode', ok: true, subscription: false, windows: [], expiresAt: null }
  }

  const windows = []
  for (const [name, label] of [['rolling', '5 小时'], ['weekly', '每周'], ['monthly', '本月']]) {
    const window = usage[name]
    if (window === null || typeof window !== 'object') continue
    const percent = Number(window.percent)
    const at = Date.parse(String(window.resetsAt ?? ''))
    windows.push({
      key: name,
      label,
      percent: Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : null,
      resetsAt: Number.isFinite(at) ? at : null,
      limited: window.status === 'limited' || window.status === 'exhausted',
    })
  }

  // The monthly window ends with the paid period, which is the closest thing to
  // an expiry date a Go subscription has.
  const monthly = windows.find(window => window.key === 'monthly')
  return {
    id: 'opencode',
    ok: true,
    subscription: true,
    windows,
    expiresAt: monthly === undefined ? null : monthly.resetsAt,
  }
}

/** Read Codex's OAuth token; the Codex app rewrites this file, so retry once. */
async function readCodexAuth() {
  const home = process.env.CODEX_HOME ?? join(homedir(), '.codex')
  const path = join(home, 'auth.json')
  let text = await readFile(path, 'utf8')
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    // A half-written file is the likely cause: wait one beat and read again.
    await new Promise(resolve => setTimeout(resolve, 150))
    text = await readFile(path, 'utf8')
    parsed = JSON.parse(text)
  }
  const tokens = parsed !== null && typeof parsed === 'object' && parsed.tokens !== null && typeof parsed.tokens === 'object'
    ? parsed.tokens
    : {}
  return {
    accessToken: typeof tokens.access_token === 'string' ? tokens.access_token : '',
    accountId: typeof tokens.account_id === 'string' ? tokens.account_id : '',
  }
}

/** Codex: the ChatGPT plan's 5-hour and weekly windows. */
async function fetchCodex() {
  let auth
  try {
    auth = await readCodexAuth()
  } catch {
    const path = join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'auth.json')
    return failure('codex', 'NO_AUTH', '读不到 Codex 的登录信息。', `找不到或无法解析 ${path}。`)
  }
  if (auth.accessToken === '') {
    return failure('codex', 'NO_AUTH', 'Codex 还没有登录。', '打开 Codex 完成一次登录后再刷新。')
  }

  const headers = {
    authorization: `Bearer ${auth.accessToken}`,
    accept: 'application/json',
    'user-agent': CODEX_USER_AGENT,
  }
  if (auth.accountId !== '') headers['chatgpt-account-id'] = auth.accountId

  const { status, body } = await requestJson('codex', ENDPOINTS.codex, { headers })
  if (status === 401) {
    return failure('codex', 'AUTH_EXPIRED', 'Codex 的登录凭证已过期。', '打开 Codex 应用发一次请求刷新登录，然后点刷新。')
  }
  if (status === 403) {
    return failure('codex', 'FORBIDDEN', 'Codex 拒绝了这次查询（HTTP 403）。', '可能是风控或需要重新登录，稍后再试。')
  }
  if (status === 429) {
    return failure('codex', 'RATE_LIMITED', 'Codex 限流了这次查询。', '已退避 5 分钟，期间不重复请求。')
  }
  if (status !== 200 || body === null || typeof body !== 'object') {
    return failure('codex', 'HTTP', `Codex 返回 HTTP ${status}。`, '检查网络与代理设置。')
  }

  // Project fixed fields only: the upstream body also carries account identity,
  // which has no display purpose here and must not reach the page.
  const rateLimit = body.rate_limit !== null && typeof body.rate_limit === 'object' ? body.rate_limit : {}
  const windows = []
  for (const [name, label, source] of [
    ['primary', '5 小时', rateLimit.primary_window],
    ['secondary', '每周', rateLimit.secondary_window],
  ]) {
    if (source === null || typeof source !== 'object') continue
    const percent = Number(source.used_percent)
    const seconds = Number(source.limit_window_seconds)
    const resetAt = Number(source.reset_at)
    windows.push({
      key: name,
      label,
      percent: Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : null,
      windowSeconds: Number.isFinite(seconds) ? seconds : null,
      resetsAt: Number.isFinite(resetAt) ? resetAt * 1000 : null,
    })
  }

  const credits = body.credits !== null && typeof body.credits === 'object' ? body.credits : null
  const weekly = windows.find(window => window.key === 'secondary')

  return {
    id: 'codex',
    ok: true,
    planType: typeof body.plan_type === 'string' ? body.plan_type : null,
    windows,
    // The weekly window is the plan's own rolling horizon; use it as the expiry the card shows.
    expiresAt: weekly === undefined ? null : weekly.resetsAt,
    credits: credits === null
      ? null
      : {
        hasCredits: credits.has_credits === true,
        unlimited: credits.unlimited === true,
        balance: typeof credits.balance === 'string' ? credits.balance : null,
      },
  }
}

/* --------------------------------------------------------------------- agy */

/** Candidate agy executables: explicit override, the installer's default path, then PATH. */
function agyCandidates() {
  const list = []
  if (typeof process.env.DSH_QUOTA_AGY_BIN === 'string' && process.env.DSH_QUOTA_AGY_BIN.trim() !== '') {
    list.push(process.env.DSH_QUOTA_AGY_BIN.trim())
  }
  if (process.platform === 'win32' && typeof process.env.LOCALAPPDATA === 'string') {
    list.push(join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe'))
  }
  list.push('agy')
  return list
}

/** Run `agy usage --json` without a shell; resolves with stdout only. */
function execAgy(binary) {
  return new Promise((resolve, reject) => {
    execFile(
      binary,
      ['usage', '--json'],
      { windowsHide: true, timeout: AGY_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout) => {
        if (error !== null && error !== undefined) {
          reject(error)
          return
        }
        resolve(typeof stdout === 'string' ? stdout : String(stdout ?? ''))
      },
    )
  })
}

/** Classify one execFile failure without carrying any stderr text. */
function classifyAgyError(error) {
  const code = error !== null && typeof error === 'object' ? error.code : undefined
  if (code === 'ENOENT') return { kind: 'ENOENT' }
  if (error !== null && typeof error === 'object' && (error.killed === true || typeof error.signal === 'string')) {
    return { kind: 'TIMEOUT' }
  }
  if (code === 'ETIMEDOUT') return { kind: 'TIMEOUT' }
  return { kind: 'EXIT', code: typeof code === 'number' ? code : null }
}

/** One agy failure with a static hint; never includes stderr or account data. */
function agyFailure(code, message, hint) {
  return failure('agy', code, message, hint)
}

/**
 * Map one `agy usage --json` payload into the snapshot shape.
 * Pure: callers pass the stdout text, so tests can feed fixtures.
 * Returns a provider object (never throws).
 */
function mapAgyOutput(stdout) {
  let parsed
  try {
    parsed = JSON.parse(String(stdout ?? '').trim())
  } catch {
    return agyFailure('BAD_OUTPUT', 'agy usage 的输出不是有效 JSON。', '确认 Antigravity CLI 版本（需 v1.5.22+ 支持 agy usage --json）。')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return agyFailure('BAD_OUTPUT', 'agy usage 的输出结构不符合预期。', '确认 Antigravity CLI 版本（需 v1.5.22+ 支持 agy usage --json）。')
  }
  const status = typeof parsed.status === 'string' ? parsed.status : '未知'
  if (parsed.status !== 'SUCCESS') {
    return agyFailure('AGY_STATUS', `agy usage 未成功（status=${status.slice(0, 40)}）。`, '在终端执行 agy usage --json 检查登录状态与 CLI 版本（需 v1.5.22+）。')
  }
  const command = parsed.command !== null && typeof parsed.command === 'object' ? parsed.command : null
  const data = command !== null && command.data !== null && typeof command.data === 'object' ? command.data : null
  if (data === null || !Array.isArray(data.groups)) {
    return agyFailure('BAD_OUTPUT', 'agy usage 的 JSON 缺少 command.data.groups。', '确认 Antigravity CLI 版本（需 v1.5.22+ 支持 agy usage --json）。')
  }

  const groups = []
  for (const group of data.groups) {
    if (group === null || typeof group !== 'object') continue
    const windows = []
    for (const bucket of Array.isArray(group.buckets) ? group.buckets : []) {
      if (bucket === null || typeof bucket !== 'object') continue
      const kind = bucket.window === 'weekly' ? 'weekly' : bucket.window === '5h' ? '5h' : null
      if (kind === null) continue
      // Only a real number counts: Number(null) and Number('') are 0, which
      // would silently turn a missing fraction into "100% used".
      const rawFraction = bucket.remaining_fraction
      const fraction = typeof rawFraction === 'number' ? rawFraction : Number.NaN
      const remaining = Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : null
      const percent = remaining === null ? null : Math.min(100, Math.max(0, Math.round((1 - remaining) * 100)))
      const at = typeof bucket.reset_time === 'string' && bucket.reset_time !== '' ? Date.parse(bucket.reset_time) : Number.NaN
      windows.push({
        key: typeof bucket.id === 'string' && bucket.id !== '' ? bucket.id : kind,
        kind,
        label: kind === 'weekly' ? '每周' : '5 小时',
        percent,
        resetsAt: Number.isFinite(at) ? at : null,
      })
    }
    if (windows.length === 0) continue
    const weekly = windows.find(window => window.kind === 'weekly')
    groups.push({
      name: typeof group.name === 'string' && group.name !== '' ? group.name : 'Antigravity',
      windows,
      weeklyResetsAt: weekly === undefined ? null : weekly.resetsAt,
    })
  }
  if (groups.length === 0) {
    return agyFailure('BAD_OUTPUT', 'agy usage 没有返回任何已知的额度窗口。', '确认 Antigravity CLI 版本与订阅状态。')
  }
  return { id: 'agy', ok: true, groups }
}

/**
 * Antigravity CLI: per-model-group weekly / 5-hour remaining quota, read through
 * the official `agy usage --json` subcommand (v1.5.22+). No token is read or
 * passed around here; the CLI owns its own login.
 */
async function fetchAgy() {
  const candidates = agyBinary === null ? agyCandidates() : [agyBinary]
  for (const candidate of candidates) {
    try {
      const stdout = await execAgy(candidate)
      agyBinary = candidate
      return mapAgyOutput(stdout)
    } catch (error) {
      const info = classifyAgyError(error)
      if (info.kind === 'ENOENT') {
        if (agyBinary !== null) agyBinary = null
        continue
      }
      if (info.kind === 'TIMEOUT') {
        return agyFailure('AGY_TIMEOUT', `agy usage 超过 ${AGY_TIMEOUT_MS / 1000} 秒没有返回。`, '稍后重试；若持续超时，先在终端执行 agy usage 看是否卡在登录或网络。')
      }
      return agyFailure(
        'AGY_EXIT',
        info.code === null ? 'agy usage 执行失败。' : `agy usage 执行失败（退出码 ${info.code}）。`,
        '在终端执行 agy usage --json 检查登录状态与 CLI 版本（需 v1.5.22+）。',
      )
    }
  }
  return agyFailure('NO_CLI', '没有找到 agy 命令。', '安装 Antigravity CLI（v1.5.22+）并确认 agy 在 PATH 中，或设置环境变量 DSH_QUOTA_AGY_BIN 指向 agy.exe。')
}

const FETCHERS = {
  deepseek: fetchDeepSeek,
  opencode: fetchOpenCode,
  codex: fetchCodex,
  agy: fetchAgy,
}

/** Load one provider through the cache and the in-flight dedupe. */
async function loadProvider(id, ctx, force) {
  const now = Date.now()
  const hit = cache.get(id)
  if (!force && hit !== undefined && now < hit.at + hit.ttl) return hit.payload
  // A manual refresh still cannot respawn a slow CLI faster than its floor.
  const forceFloor = FORCE_MIN_GAP_BY_PROVIDER[id] ?? 0
  if (force && hit !== undefined && now - hit.at < forceFloor) return hit.payload

  const running = inFlight.get(id)
  if (running !== undefined) return running

  const task = (async () => {
    let payload
    try {
      payload = await FETCHERS[id](ctx)
    } catch (error) {
      payload = failure(id, 'NETWORK', transportMessage(error), '检查网络与代理设置。')
    }

    if (payload.ok === true) {
      payload = { ...payload, fetchedAt: Date.now() }
      lastGood.set(id, payload)
    } else {
      // Keep showing the last good numbers rather than blanking the card, but
      // mark them stale and retry on the failure cadence (not the success one).
      const good = lastGood.get(id)
      if (good === undefined) {
        payload = { ...payload, fetchedAt: Date.now() }
      } else {
        payload = { ...good, stale: true, staleReason: payload.error ?? '读取失败' }
      }
    }

    const ttl = payload.ok !== true
      ? payload.code === 'RATE_LIMITED'
        ? RATE_LIMIT_TTL_MS
        : payload.code === 'NO_CLI'
          ? NO_CLI_TTL_MS
          : (FAILURE_TTL_BY_PROVIDER[id] ?? FAILURE_TTL_MS)
      : payload.stale === true
        ? (FAILURE_TTL_BY_PROVIDER[id] ?? FAILURE_TTL_MS)
        : (SUCCESS_TTL_BY_PROVIDER[id] ?? SUCCESS_TTL_MS)

    cache.set(id, { at: Date.now(), ttl, payload })
    return payload
  })()

  inFlight.set(id, task)
  try {
    return await task
  } finally {
    inFlight.delete(id)
  }
}

/** One snapshot across every provider, in a fixed order. */
async function snapshot(ctx, force) {
  const providers = await Promise.all(PROVIDER_ORDER.map(id => loadProvider(id, ctx, force)))
  return { generatedAt: Date.now(), providers }
}

/**
 * Whether this request may read the snapshot: a loopback Host, an absent or
 * exact same-authority http(s) Origin, and a non-cross-site Fetch-Metadata
 * marker. `Origin: null` (opaque) and other schemes are refused, matching DSH
 * core's own api-request-trust rule. The route is for the default local
 * deployment only; it is not a remote-access surface.
 */
function isLoopbackRequest(req) {
  const host = String(req.headers.host ?? '')
  const hostname = host.startsWith('[')
    ? host.slice(0, host.indexOf(']') + 1).toLowerCase()
    : host.split(':')[0].toLowerCase()
  if (!LOOPBACK_HOSTNAMES.has(hostname)) return false

  const origin = req.headers.origin
  if (origin !== undefined) {
    if (typeof origin !== 'string' || origin === '' || origin === 'null') return false
    try {
      const parsed = new URL(origin)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
      const originHost = parsed.hostname.toLowerCase()
      if (!LOOPBACK_HOSTNAMES.has(originHost) && !LOOPBACK_HOSTNAMES.has(`[${originHost}]`)) return false
      // Exact same-origin: the page's origin must name this very Host (host + port).
      if (parsed.host.toLowerCase() !== host.toLowerCase()) return false
    } catch {
      return false
    }
  }

  const site = req.headers['sec-fetch-site']
  if (typeof site === 'string' && site !== '' && site !== 'same-origin' && site !== 'same-site' && site !== 'none') {
    return false
  }
  return true
}

/** Write one JSON response. */
function respond(res, status, payload, method) {
  const text = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(Buffer.byteLength(text)),
    'x-content-type-options': 'nosniff',
  })
  if (method === 'HEAD') res.end()
  else res.end(text)
}

/** The route handler: method and origin gate, then one snapshot. */
function createHandler(ctx) {
  return async function serve(req, res) {
    const method = req.method ?? 'GET'
    if (method !== 'GET' && method !== 'HEAD') {
      respond(res, 405, { ok: false, error: 'method-not-allowed' }, method)
      return
    }
    if (!isLoopbackRequest(req)) {
      respond(res, 403, { ok: false, error: 'forbidden' }, method)
      return
    }
    let force = false
    try {
      const url = new URL(req.url ?? ROUTE_PATH, 'http://127.0.0.1')
      force = url.searchParams.get('force') === '1'
    } catch {
      force = false
    }
    try {
      respond(res, 200, await snapshot(ctx, force), method)
    } catch (error) {
      respond(res, 500, { ok: false, error: 'snapshot-failed', message: transportMessage(error) }, method)
    }
  }
}

/** Only the Web server is required; credentials are read when present. */
export const inject = ['webServer']

/**
 * Internals exposed so `test/transport-smoke.mjs` can exercise the transport and
 * the proxy discovery without a running Harness. Not part of the plugin contract:
 * nothing outside this package should import them.
 */
export const internals = { requestJson, resolveProxy, parseHttpResponse, snapshot, mapAgyOutput, classifyAgyError, fetchAgy, isLoopbackRequest }

/**
 * Serve the snapshot route for this plugin's lifetime.
 * @param ctx - Host context.
 */
export function apply(ctx) {
  const handler = createHandler(ctx)
  ctx.effect(() => {
    // DSH 0.3+ WebServer routes default to `required` (a signed-in browser
    // cookie); this route is a read-only quota projection and keeps its own
    // loopback + exact same-origin gate, so it opts out of the cookie gate.
    const dispose = ctx.webServer.register({ kind: 'exact', path: ROUTE_PATH, handler, auth: 'anonymous' })
    return () => {
      dispose()
      cache.clear()
      inFlight.clear()
      lastGood.clear()
      proxyCache = null
      proxyPreferred.clear()
      agyBinary = null
    }
  }, 'quota-sidebar: snapshot route')
}
