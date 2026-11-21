// Cloudflare Worker for the Polaris launcher API.
//
// The launcher and the bundled presence mod are the only intended clients.
// There is no general browser CORS grant: friend mutations require a
// per-account secret in X-Polaris-Secret plus the public code in
// X-Polaris-Code. The only browser endpoint is the Turnstile-verified
// feedback form, which returns a GitHub issue link and stores nothing.
//
// Endpoints:
//   GET  /v1/version
//   GET  /v1/announcements
//   POST /v1/feedback                 (public; Turnstile-verified GitHub issue link)
//   POST /v1/presence                 (authenticated)
//   GET  /v1/presence?server=         (authenticated)
//   GET  /v1/presence/friends?uuids=  (authenticated, caller's friends only)
//   POST /v1/friends/register         (authenticated; first call pins the secret)
//   GET  /v1/friends/list             (authenticated)
//   POST /v1/friends/request          (authenticated)
//   POST /v1/friends/respond          (authenticated)
//   POST /v1/friends/remove-mutual    (authenticated)
//   GET  /v1/friends/requests         (authenticated)
//   GET  /v1/proxies                  (authenticated; caller's routes)
//   POST /v1/proxies                  (authenticated; claim name.embermc.site)
//   DELETE /v1/proxies/{name}         (authenticated; caller's route only)
//   GET  /v1/proxies/relay            (relay secret; validated route snapshot)

const REPO = 'eddddiwe/polaris-client'
// Matches the launcher's 32-symbol alphabet (no I, O, 0 or 1).
const FRIEND_CODE_RE = /^POLARIS-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/
const SECRET_RE = /^[A-Za-z0-9_-]{32,128}$/
const CHAT_TOKEN_RE = /^pc_[0-9a-f-]{36}$/i
const PRESENCE_TOKEN_RE = /^ps_[0-9a-f-]{36}$/i
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const MAX_FRIENDS = 200
// Workers KV bulk reads take at most 100 keys and count as one operation.
const KV_BULK_LIMIT = 100
const MAX_PENDING = 100
const REQUEST_TTL_MS = 7 * 24 * 60 * 60 * 1000
const PRESENCE_TTL_SECONDS = 120
const PRESENCE_FRESH_MS = 90_000
const IP_TTL_SECONDS = 30 * 24 * 60 * 60
const CHAT_TICKET_TTL_SECONDS = 90
const CHAT_TOKEN_TTL_SECONDS = 12 * 60 * 60
const PRESENCE_TOKEN_TTL_SECONDS = 12 * 60 * 60
const CHAT_MESSAGE_TTL_SECONDS = 30 * 24 * 60 * 60
const MAX_CHAT_CHARS = 800
const MAX_SOCKETS_PER_INBOX = 8
// Keeps a history request well under the Workers 50-subrequest limit:
// auth + isFriend + list + one bulk read for the newest page.
const MAX_HISTORY_MESSAGES = 40
const MAX_BODY_BYTES = 4096
const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
const TURNSTILE_HOSTNAME = 'polaris-client.pages.dev'
const FEEDBACK_ORIGINS = new Set(['https://polaris-client.pages.dev'])
const MIN_FEEDBACK_CHARS = 10
const MAX_FEEDBACK_CHARS = 2000
// GitHub starts returning errors around 6,800 characters for this endpoint.
// Keep a margin so a valid report fails with a clear message instead.
const MAX_FEEDBACK_URL_CHARS = 6500
// A 2,000-character Unicode message plus the Turnstile token can exceed the
// normal 4 KiB JSON cap, so the feedback endpoint gets a larger bounded read.
const MAX_FEEDBACK_BODY_BYTES = 12 * 1024

// ---------- Public Minecraft proxies ----------
const PROXY_DOMAIN = 'embermc.site'
const PROXY_MAX_ROUTES = 5
const HOSTED_MAX_ROUTES = 3
const MAX_TOTAL_ROUTES = 2000
const RELAY_HEARTBEAT_FRESH_MS = 90_000
const PROXY_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{1,22}[a-z0-9])$/
// Hosted servers are reached through an SSH reverse tunnel. The relay owns the
// gateway address and only accepts ports from this fixed range, so a hosted
// route can never point at an arbitrary service.
const HOSTED_TUNNEL_GATEWAY = '172.28.0.1'
const HOSTED_PORT_MIN = 30000
const HOSTED_PORT_MAX = 30099
const HOSTED_RETIRE_MS = 5 * 60_000
const HOSTED_KEY_RE = /^ssh-ed25519 ([A-Za-z0-9+/]{68})$/
const PROXY_HOSTNAME_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const PROXY_IPV4_RE =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/
const PROXY_BLOCKED_SUFFIXES = [
  '.local',
  '.localhost',
  '.internal',
  '.lan',
  '.home.arpa',
  '.arpa',
  '.test',
  '.invalid',
  '.example',
  '.onion',
  `.${PROXY_DOMAIN}`
]
// Keep in sync with src/shared/proxy.ts. The Worker is the authority; the
// launcher copy only makes the form fail before a round trip.
const PROXY_RESERVED_NAMES = new Set([
  'abuse', 'account', 'accounts', 'admin', 'administrator', 'api', 'app', 'apps',
  'assets', 'auth', 'backup', 'backups', 'beta', 'billing', 'blog', 'cdn',
  'cloud', 'community', 'dashboard', 'database', 'db', 'demo', 'dev', 'discord',
  'dns', 'docs', 'download', 'downloads', 'email', 'ember', 'embermc',
  'feedback', 'files', 'forum', 'ftp', 'gateway', 'git', 'grafana', 'help',
  'host', 'hosting', 'imap', 'legal', 'link', 'links', 'live', 'login', 'mail',
  'mc', 'media', 'metrics', 'minecraft', 'mobile', 'monitoring', 'mongo',
  'mysql', 'news', 'ns', 'ns1', 'ns2', 'panel', 'pay', 'payments', 'play',
  'polaris', 'pop', 'postgres', 'postmaster', 'privacy', 'prometheus', 'proxy',
  'proxies', 'redis', 'relay', 'report', 'reports', 'root', 'router',
  'security', 'server', 'servers', 'sftp', 'shop', 'smtp', 'ssh', 'staging',
  'static', 'status', 'store', 'stream', 'streams', 'support', 'teamspeak',
  'terms', 'test', 'tos', 'ts', 'ts3', 'vpn', 'vps', 'web', 'webmail',
  'webmaster', 'wiki', 'www'
])
const PROXY_BLOCKED_PORTS = new Set([
  22, 23, 25, 53, 80, 110, 143, 443, 465, 587, 993, 995, 1080, 2049, 2375,
  2376, 3306, 3389, 5432, 5900, 6379, 6443, 8080, 8443, 9200, 9300, 11211,
  25575, 27017, 27018
])


/** Per-isolate fixed-window limiter. Cloudflare's edge also rate-limits abuse. */
const buckets = new Map()

class ApiError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      ...extraHeaders
    }
  })
}

function fail(status, message) {
  return json({ ok: false, error: message }, status)
}

/** Only the public site is allowed to call the feedback endpoint. */
function corsHeaders(origin) {
  if (!origin || !FEEDBACK_ORIGINS.has(origin)) return { Vary: 'Origin' }
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin'
  }
}

function normalizeUuid(value) {
  const raw = String(value || '').trim().toLowerCase()
  if (UUID_RE.test(raw)) return raw
  if (/^[0-9a-f]{32}$/.test(raw)) {
    return raw.replace(/^(\w{8})(\w{4})(\w{4})(\w{4})(\w{12})$/, '$1-$2-$3-$4-$5')
  }
  return ''
}

function clientIp(request) {
  const raw = String(request.headers.get('CF-Connecting-IP') || '').trim()
  if (!raw || raw.length > 64) return ''
  const octet = '(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)'
  if (new RegExp(`^(${octet}\\.){3}${octet}$`).test(raw)) return raw
  if (/^[0-9a-fA-F:.]{3,64}$/.test(raw) && raw.includes(':')) return raw
  return ''
}

function normalizeCode(value) {
  const code = String(value || '').trim().toUpperCase()
  return FRIEND_CODE_RE.test(code) ? code : ''
}

/** A relay secret must be long enough to resist offline guessing. */
function relaySecret(env) {
  const secret = String(env.RELAY_SECRET || '').trim()
  return secret.length >= 32 ? secret : ''
}

/**
 * Compare the relay bearer secret without leaking length or content timing.
 * `RELAY_SECRET` is a Worker secret, never an account credential.
 */
async function isRelayRequest(request, env) {
  const expected = relaySecret(env)
  if (!expected) return false
  const header = String(request.headers.get('Authorization') || '')
  const provided = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  if (!provided || provided.length > 256) return false
  const [providedHash, expectedHash] = await Promise.all([
    sha256Hex(provided),
    sha256Hex(expected)
  ])
  return sameHex(providedHash, expectedHash)
}

/**
 * The relay heartbeat and busy-port list live in the Registry Durable Object.
 * A normal KV key would exceed the free daily write limit at a 15-second
 * heartbeat. The Worker still accepts an older KV heartbeat as a fallback so a
 * rolling deploy does not briefly mark the relay offline.
 */
async function relayStatus(kv, env) {
  if (!relaySecret(env)) return { ready: false, busyPorts: [] }
  const registry = proxyRegistry(env)
  if (registry) {
    try {
      const response = await registry.fetch('https://proxy.internal/relay-status')
      if (response.ok) {
        const data = await response.json()
        const at = Number(data?.at || 0)
        if (at > 0) {
          return {
            ready: Date.now() - at < RELAY_HEARTBEAT_FRESH_MS,
            busyPorts: Array.isArray(data?.busyPorts)
              ? data.busyPorts.filter(
                  (port) =>
                    Number.isInteger(port) &&
                    port >= HOSTED_PORT_MIN &&
                    port <= HOSTED_PORT_MAX
                )
              : []
          }
        }
      }
    } catch {
      // Fall through to the legacy KV heartbeat.
    }
  }

  let ready = false
  try {
    const raw = await kv.get('relay:heartbeat')
    if (raw) {
      const data = JSON.parse(raw)
      ready = Date.now() - Number(data?.at || 0) < RELAY_HEARTBEAT_FRESH_MS
    }
  } catch {
    ready = false
  }
  if (!ready) return { ready: false, busyPorts: [] }

  let busyPorts = []
  try {
    const raw = await kv.get('relay:busyPorts')
    if (raw) {
      const data = JSON.parse(raw)
      busyPorts = Array.isArray(data?.ports)
        ? data.ports.filter(
            (port) =>
              Number.isInteger(port) &&
              port >= HOSTED_PORT_MIN &&
              port <= HOSTED_PORT_MAX
          )
        : []
    }
  } catch {
    busyPorts = []
  }
  return { ready, busyPorts }
}

function normalizeProxyName(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(new RegExp(`\\.${PROXY_DOMAIN.replace(/\./g, '\\.')}\\.?$`), '')
    .replace(/\.$/, '')
}

function normalizeProxyHost(value) {
  return String(value || '').trim().toLowerCase().replace(/\.$/, '')
}

function isPublicIpv4(value) {
  if (!PROXY_IPV4_RE.test(value)) return false
  const [a, b, c] = value.split('.').map(Number)
  if (a === 0 || a === 10 || a === 127) return false
  if (a === 169 && b === 254) return false
  if (a === 172 && b >= 16 && b <= 31) return false
  if (a === 192 && b === 168) return false
  if (a === 100 && b >= 64 && b <= 127) return false
  if (a === 198 && (b === 18 || b === 19)) return false
  if (a === 192 && b === 0 && c === 0) return false
  if (a === 192 && b === 0 && c === 2) return false
  if (a === 198 && b === 51 && c === 100) return false
  if (a === 203 && b === 0 && c === 113) return false
  if (a >= 224) return false
  return true
}

/** Syntactic and routing safety, without the evolving reserved-name policy. */
function proxyRouteError(name, host, port) {
  if (!PROXY_NAME_RE.test(name)) return 'Invalid proxy name.'
  if (name.includes('--') || name.startsWith('xn--')) return 'Invalid proxy name.'
  if (!host) return 'Enter the server IP or hostname.'
  if (host.length > 253) return 'That hostname is too long.'
  if (host.includes('/') || host.includes(':') || /\s/.test(host)) {
    return 'Enter only the hostname or IPv4 address, without a port, path or protocol.'
  }
  if (host === 'localhost') return 'localhost cannot be used as a proxy target.'
  if (PROXY_BLOCKED_SUFFIXES.some((suffix) => host === suffix.slice(1) || host.endsWith(suffix))) {
    return 'That hostname points at a private or reserved network.'
  }
  if (PROXY_IPV4_RE.test(host)) {
    if (!isPublicIpv4(host)) return 'Private, reserved and link-local IP addresses cannot be used.'
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    return 'Enter a valid IPv4 address.'
  } else if (!PROXY_HOSTNAME_RE.test(host)) {
    return 'Enter a valid hostname or IPv4 address.'
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return 'Port must be a whole number between 1 and 65535.'
  }
  if (port < 1024) return 'Use a port above 1023.'
  if (PROXY_BLOCKED_PORTS.has(port)) return 'That port is reserved for other services.'
  return ''
}

/** Empty string when a new claim is valid, otherwise a user-facing reason. */
function proxyTargetError(name, host, port) {
  const invalid = proxyRouteError(name, host, port)
  if (invalid) return invalid
  if (PROXY_RESERVED_NAMES.has(name)) return 'That name is reserved.'
  return ''
}

/** Name-only validation for routes whose backend is supplied by the relay. */
function hostedNameSyntaxError(name) {
  if (!PROXY_NAME_RE.test(name)) return 'Invalid proxy name.'
  if (name.includes('--') || name.startsWith('xn--')) return 'Invalid proxy name.'
  return ''
}

function hostedNameError(name) {
  const invalid = hostedNameSyntaxError(name)
  if (invalid) return invalid
  if (PROXY_RESERVED_NAMES.has(name)) return 'That name is reserved.'
  return ''
}

/**
 * The launcher sends an OpenSSH ed25519 key without a comment. Validate the
 * wire format instead of trusting the prefix, so a malformed line cannot be
 * written into the relay's authorized_keys file.
 */
function normalizeHostedKey(value) {
  const key = String(value || '').trim()
  const match = HOSTED_KEY_RE.exec(key)
  if (!match) return ''
  try {
    const raw = atob(match[1])
    if (raw.length !== 51) return ''
    const algorithmLength = (raw.charCodeAt(0) << 24) | (raw.charCodeAt(1) << 16) | (raw.charCodeAt(2) << 8) | raw.charCodeAt(3)
    const keyLength = (raw.charCodeAt(15) << 24) | (raw.charCodeAt(16) << 16) | (raw.charCodeAt(17) << 8) | raw.charCodeAt(18)
    if (algorithmLength !== 11 || raw.slice(4, 15) !== 'ssh-ed25519') return ''
    if (keyLength !== 32 || raw.length !== 19 + keyLength) return ''
    return `ssh-ed25519 ${match[1]}`
  } catch {
    return ''
  }
}

function publicProxy(record) {
  const hosted = record.kind === 'hosted'
  return {
    name: record.name,
    address: `${record.name}.${PROXY_DOMAIN}`,
    ...(hosted
      ? { kind: 'hosted', remotePort: record.remotePort }
      : { host: record.host, port: record.port }),
    createdAt: record.createdAt
  }
}

/** Relay-only fields. Never send the tunnel public key to an account client. */
function relayProxy(record) {
  if (record.kind === 'hosted') {
    return {
      name: record.name,
      address: `${record.name}.${PROXY_DOMAIN}`,
      kind: 'hosted',
      remotePort: record.remotePort,
      publicKey: record.publicKey,
      createdAt: record.createdAt
    }
  }
  return publicProxy(record)
}

const MC_AUTH_KEYS_CACHE = 'mc:authkeys'
const MC_AUTH_KEYS_MAX = 8

/** Accept the legacy string array and the raw publickeys response shape. */
function normalizeAuthKeys(value) {
  const source = Array.isArray(value)
    ? value
    : Array.isArray(value?.authenticationKeys)
      ? value.authenticationKeys
      : Array.isArray(value?.keys)
        ? value.keys
        : []
  return source
    .map((entry) =>
      typeof entry === 'string'
        ? entry.trim()
        : typeof entry?.publicKey === 'string'
          ? entry.publicKey.trim()
          : ''
    )
    .filter(Boolean)
    .slice(0, MC_AUTH_KEYS_MAX)
}

function base64Bytes(value) {
  const binary = atob(String(value))
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

function base64UrlBytes(value) {
  const base64 = String(value).replace(/-/g, '+').replace(/_/g, '/')
  return base64Bytes(base64 + '='.repeat((4 - (base64.length % 4)) % 4))
}

function decodeJwtPart(value) {
  return JSON.parse(new TextDecoder().decode(base64UrlBytes(value)))
}

/**
 * The Minecraft access token is a Microsoft-signed JWT containing the verified
 * Minecraft profile. Validating it locally avoids calling the profile endpoint,
 * which rejects requests from Cloudflare's datacenter ranges.
 */
export async function verifyMinecraftToken(token, publicKeys, now = Date.now()) {
  const parts = String(token || '').split('.')
  if (parts.length !== 3) return { ok: false, reason: 'invalid' }

  let header
  let payload
  try {
    header = decodeJwtPart(parts[0])
    payload = decodeJwtPart(parts[1])
  } catch {
    return { ok: false, reason: 'invalid' }
  }

  if (header?.alg !== 'RS256') return { ok: false, reason: 'invalid' }
  if (payload?.iss !== 'authentication') return { ok: false, reason: 'invalid' }

  const expiry = payload?.exp
  if (typeof expiry !== 'number' || !Number.isFinite(expiry) || expiry * 1000 < now - 60_000) {
    return { ok: false, reason: 'expired' }
  }
  const notBefore = payload?.nbf
  if (typeof notBefore === 'number' && notBefore * 1000 > now + 60_000) {
    return { ok: false, reason: 'invalid' }
  }

  const uuid = normalizeUuid(payload?.profiles?.mc)
  if (!uuid) return { ok: false, reason: 'invalid' }

  let signature
  try {
    signature = base64UrlBytes(parts[2])
  } catch {
    return { ok: false, reason: 'invalid' }
  }

  const mcProfile = Array.isArray(payload?.pfd)
    ? payload.pfd.find((entry) => entry?.type === 'mc' && normalizeUuid(entry?.id) === uuid)
    : null
  const name = typeof mcProfile?.name === 'string' ? mcProfile.name : undefined

  const data = new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
  let imported = 0
  for (const publicKey of publicKeys) {
    try {
      const key = await crypto.subtle.importKey(
        'spki',
        base64Bytes(publicKey),
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['verify']
      )
      imported += 1
      if (await crypto.subtle.verify({ name: 'RSASSA-PKCS1-v1_5' }, key, signature, data)) {
        return { ok: true, uuid, name }
      }
    } catch {
      // Try the next authentication key.
    }
  }
  if (imported === 0) return { ok: false, reason: 'keys' }
  return { ok: false, reason: 'signature' }
}

// Cloudflare's egress is rejected by api.minecraftservices.com, so the KV
// cache is seeded out-of-band from a host that can reach the public keys.
// The fetch below remains a fallback for runtimes where it is reachable.
async function loadMinecraftAuthKeys(kv) {
  const cached = await kv.get(MC_AUTH_KEYS_CACHE)
  if (cached) {
    try {
      const keys = normalizeAuthKeys(JSON.parse(cached))
      if (keys.length > 0) return keys
    } catch {
      // Refresh a corrupt cache below.
    }
  }

  const response = await fetch('https://api.minecraftservices.com/publickeys', {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(8000)
  })
  if (!response.ok) throw new Error(`Minecraft authentication keys are unavailable (${response.status})`)
  const keys = normalizeAuthKeys(await response.json())
  if (keys.length === 0) throw new Error('Minecraft authentication keys are invalid')
  try {
    // No TTL: Cloudflare cannot refresh this cache, so an expiring trust
    // anchor would turn a key rotation into an outage.
    await kv.put(MC_AUTH_KEYS_CACHE, JSON.stringify(keys))
  } catch {
    // The fetched keys are still usable even if the cache write fails.
  }
  return keys
}

// Bidi and zero-width controls can visually reorder text ("trojan source")
// and have no place in a chat message or display name.
const BIDI_CONTROLS = /[\u00a7\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g

function cleanText(value, maxLength) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .replace(BIDI_CONTROLS, '')
    .trim()
    .slice(0, maxLength)
}

function wellFormed(value) {
  if (typeof value.toWellFormed === 'function') return value.toWellFormed()
  return value.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    ''
  )
}

function cleanMessage(value, maxLength) {
  if (typeof value !== 'string') return ''
  const text = wellFormed(value)
    .replace(/\r\n?/g, '\n')
    // Keep tab and newline; strip other C0/C1 controls.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '')
    .replace(BIDI_CONTROLS, '')
    .trim()
  // Count code points, not UTF-16 units, so a surrogate pair is never split.
  const chars = Array.from(text)
  return chars.length > maxLength ? chars.slice(0, maxLength).join('') : text
}

function rateLimit(request, name, limit, windowMs) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown'
  const key = `${name}:${ip}`
  const now = Date.now()
  let bucket = buckets.get(key)
  if (!bucket || bucket.reset <= now) {
    bucket = { count: 0, reset: now + windowMs }
    buckets.set(key, bucket)
  }
  bucket.count += 1
  if (buckets.size > 5000) {
    for (const [entry, value] of buckets) {
      if (value.reset <= now) buckets.delete(entry)
    }
  }
  return bucket.count <= limit
}

function limitOrThrow(request, name, limit, windowMs) {
  if (!rateLimit(request, name, limit, windowMs)) {
    throw new ApiError(429, 'Too many requests. Try again later.')
  }
}

async function readJson(request, maxBytes = MAX_BODY_BYTES) {
  const declared = Number(request.headers.get('Content-Length') || 0)
  if (declared > maxBytes) throw new ApiError(413, 'Request body is too large')
  const text = await request.text()
  if (text.length > maxBytes) throw new ApiError(413, 'Request body is too large')
  let body
  try {
    body = JSON.parse(text)
  } catch {
    throw new ApiError(400, 'Invalid JSON body')
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ApiError(400, 'Invalid JSON body')
  }
  return body
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

function sameHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

function parseFriend(value) {
  let parsed = value
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed)
    } catch {
      return null
    }
  }
  return parsed && typeof parsed === 'object' ? parsed : null
}

async function readFriend(kv, code) {
  return parseFriend(await kv.get(`friend:${code}`))
}

/**
 * Read many friend records with KV bulk gets (one operation per 100 keys).
 * Returns null when the binding does not implement bulk reads so the caller
 * can fall back to individual reads.
 */
async function readFriendMap(kv, codes) {
  const unique = [...new Set(codes)]
  // A bulk call for a single key is not cheaper than a direct read.
  if (unique.length < 2) return null
  const chunks = []
  for (let i = 0; i < unique.length; i += KV_BULK_LIMIT) {
    chunks.push(unique.slice(i, i + KV_BULK_LIMIT))
  }
  let results
  try {
    results = await Promise.all(
      chunks.map((chunk) => kv.get(chunk.map((code) => `friend:${code}`)))
    )
  } catch {
    return null
  }
  if (results.some((values) => !(values instanceof Map))) return null
  const friends = new Map()
  for (const values of results) {
    for (const [key, raw] of values) {
      const info = parseFriend(raw)
      if (info) friends.set(key.slice('friend:'.length), info)
    }
  }
  return friends
}

/**
 * Extract credentials and verify them against the stored secret hash.
 * Registration is the only endpoint that may bind a legacy record.
 */
async function authenticate(kv, request) {
  const code = normalizeCode(request.headers.get('X-Polaris-Code'))
  const secret = String(request.headers.get('X-Polaris-Secret') || '').trim()
  if (!code || !SECRET_RE.test(secret) || CHAT_TOKEN_RE.test(secret)) return null
  const info = await readFriend(kv, code)
  if (!info || !info.secretHash) return null
  const hash = await sha256Hex(secret)
  if (!sameHex(hash, String(info.secretHash))) return null
  return { code, secret, info }
}

/**
 * Chat may authenticate with either the account secret (launcher) or a
 * short-lived, chat-scoped token (the in-game mod). The token is stored hashed
 * and never grants access to friends or account endpoints.
 */
async function authenticateChat(kv, request) {
  const token = String(request.headers.get('X-Polaris-Chat-Token') || '').trim()
  if (token) {
    if (!CHAT_TOKEN_RE.test(token)) return null
    const digest = await sha256Hex(token)
    const raw = await kv.get(`chatToken:${digest}`)
    if (!raw) return null
    let data
    try {
      data = JSON.parse(raw)
    } catch {
      return null
    }
    const code = normalizeCode(data?.code)
    if (!code) return null
    // Older tokens may not carry expiresAt; KV TTL remains the backstop.
    if (data?.expiresAt !== undefined && Number(data.expiresAt) <= Date.now()) return null
    const info = await readFriend(kv, code)
    if (!info) return null
    return { code, secret: '', info }
  }
  return await authenticate(kv, request)
}

/**
 * Presence-scoped token. The bundled PolarisConfig build sends its secret as
 * `X-Polaris-Secret`; a `ps_` token is accepted only here, so a game process
 * never needs the master friend credential.
 */
async function authenticatePresence(kv, request) {
  const secret = String(request.headers.get('X-Polaris-Secret') || '').trim()
  if (PRESENCE_TOKEN_RE.test(secret)) {
    const digest = await sha256Hex(secret)
    const raw = await kv.get(`presenceToken:${digest}`)
    if (!raw) return null
    let data
    try {
      data = JSON.parse(raw)
    } catch {
      return null
    }
    const code = normalizeCode(data?.code)
    if (!code) return null
    if (data?.expiresAt !== undefined && Number(data.expiresAt) <= Date.now()) return null
    const info = await readFriend(kv, code)
    if (!info) return null
    return { code, secret: '', info }
  }
  return await authenticate(kv, request)
}

function chatRoom(a, b) {
  return [a, b].sort().join(':')
}

function chatInbox(env, code) {
  if (!env.CHAT) return null
  return env.CHAT.get(env.CHAT.idFromName(code))
}

function proxyRegistry(env) {
  if (!env.PROXY_REGISTRY) return null
  return env.PROXY_REGISTRY.get(env.PROXY_REGISTRY.idFromName('global'))
}

async function pushChat(env, code, payload) {
  const stub = chatInbox(env, code)
  if (!stub) return false
  try {
    const response = await stub.fetch('https://chat.internal/broadcast', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    })
    return response.ok
  } catch {
    return false
  }
}

function publicFriend(code, info) {
  return {
    code,
    name: cleanText(info?.name, 32) || code,
    uuid: normalizeUuid(info?.uuid) || undefined,
    addedAt: Number(info?.createdAt) || Date.now()
  }
}

async function readList(kv, key) {
  const raw = await kv.get(key)
  if (!raw) return []
  try {
    const value = JSON.parse(raw)
    return Array.isArray(value) ? value.filter((entry) => typeof entry === 'string') : []
  } catch {
    return []
  }
}

/**
 * Chat requires both edges of the friendship. A one-sided read made removal
 * fail open: if the second KV write was lost, the removed friend could still
 * send. Removal also writes tombstones so a partially applied remove cannot
 * be bypassed by the remaining edge.
 */
async function isMutualFriend(kv, code, friendCode) {
  if (!code || !friendCode || code === friendCode) return false
  if (await kv.get(`block:${code}:${friendCode}`)) return false
  if (await kv.get(`block:${friendCode}:${code}`)) return false
  const [mine, theirs] = await Promise.all([
    readList(kv, `friends:${code}`),
    readList(kv, `friends:${friendCode}`)
  ])
  return mine.includes(friendCode) && theirs.includes(code)
}

/**
 * Read a bounded set of keys in one KV operation. Workers KV bulk reads
 * return a Map and count as a single request; local emulators and older
 * runtimes that only accept one key keep the per-key fallback.
 */
async function readMany(kv, keys) {
  if (keys.length === 0) return []
  if (keys.length === 1) return [await kv.get(keys[0])]
  // Workers KV bulk get() accepts at most 100 keys. Chunk larger reads (the
  // friend list can hold up to MAX_FRIENDS) and merge the maps in input order.
  const unique = [...new Set(keys)]
  const chunks = []
  for (let i = 0; i < unique.length; i += KV_BULK_LIMIT) {
    chunks.push(unique.slice(i, i + KV_BULK_LIMIT))
  }
  try {
    const maps = await Promise.all(chunks.map((chunk) => kv.get(chunk)))
    if (maps.every((values) => values instanceof Map)) {
      const merged = new Map()
      for (const values of maps) {
        for (const [key, value] of values) merged.set(key, value)
      }
      return keys.map((key) => merged.get(key) ?? null)
    }
  } catch {
    // Fall through to single-key reads.
  }
  return await Promise.all(keys.map((key) => kv.get(key)))
}

async function writeList(kv, key, list) {
  const unique = [...new Set(list)].slice(0, MAX_FRIENDS)
  await kv.put(key, JSON.stringify(unique))
}

async function readRequests(kv, auth) {
  const incoming = await readList(kv, `incoming:${auth.code}`)
  const requests = []
  const keep = []
  for (const senderCode of incoming) {
    if (!FRIEND_CODE_RE.test(senderCode)) continue
    const raw = await kv.get(`request:${senderCode}:${auth.code}`)
    if (!raw) continue
    let request
    try {
      request = JSON.parse(raw)
    } catch {
      continue
    }
    if (Number(request.expiresAt) <= Date.now()) {
      await deleteRequest(kv, senderCode, auth.code)
      continue
    }
    keep.push(senderCode)
    const info = await readFriend(kv, senderCode)
    if (!info) continue
    requests.push({
      code: senderCode,
      name: cleanText(info.name, 32) || senderCode,
      uuid: normalizeUuid(info.uuid) || undefined,
      createdAt: Number(request.createdAt) || 0
    })
  }
  if (keep.length !== incoming.length) {
    await writeList(kv, `incoming:${auth.code}`, keep)
  }
  return requests
}

async function deleteRequest(kv, senderCode, recipientCode) {
  await kv.delete(`request:${senderCode}:${recipientCode}`)
  const senderPending = await readList(kv, `pending:${senderCode}`)
  await writeList(
    kv,
    `pending:${senderCode}`,
    senderPending.filter((code) => code !== recipientCode)
  )
  const recipientIncoming = await readList(kv, `incoming:${recipientCode}`)
  await writeList(
    kv,
    `incoming:${recipientCode}`,
    recipientIncoming.filter((code) => code !== senderCode)
  )
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    const path = url.pathname
    const origin = request.headers.get('Origin') || ''
    const minVersion = env.MIN_VERSION || env.CURRENT_VERSION || '0.4.2'

    if (request.method === 'OPTIONS') {
      if (path === '/v1/feedback') {
        return new Response(null, {
          status: 204,
          headers: { ...corsHeaders(origin), Allow: 'POST, OPTIONS' }
        })
      }
      // No Access-Control-Allow-Origin: the API is not a browser endpoint.
      return new Response(null, { status: 204, headers: { Allow: 'GET, POST, OPTIONS' } })
    }

    try {
      // Version metadata. The updater independently confirms the release
      // digest with GitHub; this endpoint is convenience/discovery only.
      if (path === '/v1/version' || path === '/version') {
        try {
          const ghRes = await fetch(`https://api.github.com/repos/${REPO}/releases/latest?t=${Date.now()}`, {
            headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Polaris-API' },
            cf: { cacheTtl: 0, cacheEverything: false },
            signal: AbortSignal.timeout(6000)
          })
          const gh = await ghRes.json()
          const latestVersion = String(gh.tag_name || '').replace(/^v/, '')
          const version = /^\d+\.\d+\.\d+$/.test(latestVersion)
            ? latestVersion
            : env.CURRENT_VERSION || '0.4.2'
          const directUrl = `https://github.com/${REPO}/releases/download/v${version}/Polaris-Setup-${version}.exe`
          const asset = (gh.assets || []).find((entry) => entry.name.endsWith('.exe')) || null
          const digest = typeof asset?.digest === 'string' ? asset.digest.replace(/^sha256:/i, '') : ''
          return json({
            version,
            url: asset?.browser_download_url || directUrl,
            sha256: /^[0-9a-f]{64}$/i.test(digest) ? digest.toLowerCase() : '',
            size: Number(asset?.size) || 0,
            minVersion,
            changelog: gh.body || '',
            publishedAt: gh.published_at || new Date().toISOString()
          })
        } catch {
          return json({
            version: env.CURRENT_VERSION || '0.4.2',
            url: `https://github.com/${REPO}/releases/latest`,
            sha256: '',
            size: 0,
            minVersion,
            changelog: '',
            publishedAt: new Date().toISOString()
          })
        }
      }

      if (path === '/v1/announcements' || path === '/announcements') {
        return json({ announcements: [], minVersion, killSwitch: false })
      }

      // Public bug-report gate. The message is processed transiently to build
      // a prefilled GitHub issue link; it is never stored or logged. Turnstile
      // fails closed if the secret is missing or verification is unavailable.
      if (path === '/v1/feedback') {
        if (request.method !== 'POST') {
          return json(
            { ok: false, error: 'Method not allowed' },
            405,
            { ...corsHeaders(origin), Allow: 'POST, OPTIONS' }
          )
        }
        limitOrThrow(request, 'feedback', 5, 60_000)
        const secret = String(env.TURNSTILE_SECRET || '').trim()
        if (!secret) {
          return json({ ok: false, error: 'Feedback is not configured' }, 503, corsHeaders(origin))
        }
        const body = await readJson(request, MAX_FEEDBACK_BODY_BYTES)
        const token = typeof body.token === 'string' ? body.token.trim() : ''
        const message = cleanMessage(body.message, MAX_FEEDBACK_CHARS)
        if (token.length < 1 || token.length > 2048) {
          return json({ ok: false, error: 'Invalid verification token' }, 400, corsHeaders(origin))
        }
        if (Array.from(message).length < MIN_FEEDBACK_CHARS) {
          return json(
            { ok: false, error: `Write at least ${MIN_FEEDBACK_CHARS} characters` },
            400,
            corsHeaders(origin)
          )
        }

        const form = new URLSearchParams({ secret, response: token })
        const ip = clientIp(request)
        if (ip) form.set('remoteip', ip)

        let verdict
        try {
          const verification = await fetch(TURNSTILE_VERIFY_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: form,
            signal: AbortSignal.timeout(8000)
          })
          if (!verification.ok) throw new Error('siteverify unavailable')
          verdict = await verification.json()
        } catch {
          return json(
            { ok: false, error: 'Verification is unavailable. Try again.' },
            503,
            corsHeaders(origin)
          )
        }

        if (
          !verdict ||
          verdict.success !== true ||
          verdict.action !== 'bug-report' ||
          verdict.hostname !== TURNSTILE_HOSTNAME
        ) {
          return json({ ok: false, error: 'Verification failed. Try again.' }, 403, corsHeaders(origin))
        }

        const issueBody = `${message}\n\n---\nSubmitted from https://${TURNSTILE_HOSTNAME}/#feedback`
        const issueUrl =
          `https://github.com/${REPO}/issues/new?title=` +
          encodeURIComponent('Bug report from the Polaris website') +
          '&body=' +
          encodeURIComponent(issueBody)
        if (issueUrl.length > MAX_FEEDBACK_URL_CHARS) {
          return json(
            {
              ok: false,
              error: 'Report is too long to prefill. Shorten it or open a blank issue.'
            },
            400,
            corsHeaders(origin)
          )
        }
        return json({ ok: true, url: issueUrl }, 200, corsHeaders(origin))
      }

      const kv = env.FRIENDS
      if (!kv) return fail(500, 'Service is not configured')

      // The relay runs outside Cloudflare and authenticates with a single
      // server-side secret, never an account credential. It receives only the
      // public route fields needed to build mc-router mappings.
      if (path === '/v1/proxies/relay' && request.method === 'GET') {
        limitOrThrow(request, 'proxy-relay', 120, 60_000)
        if (!relaySecret(env)) return fail(503, 'Relay is not configured')
        if (!(await isRelayRequest(request, env))) return fail(401, 'Authentication required')
        const registry = proxyRegistry(env)
        if (!registry) return fail(503, 'Proxy service is not configured')
        const snapshot = await registry.fetch('https://proxy.internal/snapshot')
        if (!snapshot.ok) return fail(502, 'Proxy registry is unavailable')
        const body = await snapshot.json()
        if (!Array.isArray(body.routes)) return fail(502, 'Proxy registry is unavailable')
        return json({ routes: body.routes })
      }

      if (path === '/v1/proxies/heartbeat' && request.method === 'POST') {
        limitOrThrow(request, 'proxy-heartbeat', 120, 60_000)
        if (!relaySecret(env)) return fail(503, 'Relay is not configured')
        if (!(await isRelayRequest(request, env))) return fail(401, 'Authentication required')
        let body = {}
        try {
          body = await readJson(request)
        } catch {
          // Older relays send no body.
        }
        const busyPorts = Array.isArray(body?.busyPorts)
          ? [
              ...new Set(
                body.busyPorts.filter(
                  (port) =>
                    Number.isInteger(port) &&
                    port >= HOSTED_PORT_MIN &&
                    port <= HOSTED_PORT_MAX
                )
              )
            ].slice(0, 100)
          : []
        const registry = proxyRegistry(env)
        if (!registry) return fail(503, 'Proxy service is not configured')
        const response = await registry.fetch('https://proxy.internal/heartbeat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ busyPorts })
        })
        if (!response.ok) return fail(502, 'Proxy registry is unavailable')
        return json({ ok: true })
      }

      // WebSocket handoff uses a short-lived ticket that is deleted on first
      // read, so the account secret never appears in a URL or handshake.
      if (path === '/v1/chat/ws' && request.method === 'GET') {
        limitOrThrow(request, 'chat-ws', 60, 60_000)
        if (!env.CHAT) return fail(503, 'Chat is not configured')
        if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
          return fail(426, 'WebSocket upgrade required')
        }
        const ticket = String(url.searchParams.get('ticket') || '').trim()
        if (!ticket) return fail(401, 'Chat ticket required')
        const raw = await kv.get(`chatTicket:${ticket}`)
        if (!raw) return fail(401, 'Chat ticket expired')
        await kv.delete(`chatTicket:${ticket}`)
        let ticketData
        try {
          ticketData = JSON.parse(raw)
        } catch {
          return fail(401, 'Invalid chat ticket')
        }
        const code = normalizeCode(ticketData?.code)
        if (!code) return fail(401, 'Invalid chat ticket')
        const stub = chatInbox(env, code)
        if (!stub) return fail(503, 'Chat is not configured')
        const headers = new Headers(request.headers)
        headers.set('X-Polaris-Code', code)
        return await stub.fetch(new Request(request, { headers }))
      }

      // ---------- Presence ----------
      if (path === '/v1/presence') {
        limitOrThrow(request, 'presence', 120, 60_000)
        const auth = await authenticatePresence(kv, request)
        if (!auth) return fail(401, 'Authentication required')

        if (request.method === 'POST') {
          const body = await readJson(request)
          const uuid = normalizeUuid(body.uuid)
          const name = cleanText(body.name, 32) || uuid
          const server = cleanText(body.server, 200).toLowerCase()
          if (!uuid || !server) return fail(400, 'uuid and server required')
          const record = JSON.stringify({
            uuid,
            name,
            server,
            code: auth.code,
            lastSeen: Date.now()
          })
          // Keying by code as well as UUID prevents another authenticated
          // account from overwriting or hiding a player's presence record.
          await kv.put(`presence:${encodeURIComponent(server)}:${auth.code}:${uuid}`, record, {
            expirationTtl: PRESENCE_TTL_SECONDS
          })
          await kv.put(`presenceUuid:${uuid}:${auth.code}`, record, {
            expirationTtl: PRESENCE_TTL_SECONDS
          })
          return json({ ok: true })
        }

        if (request.method === 'GET') {
          const server = cleanText(url.searchParams.get('server'), 200).toLowerCase()
          if (!server) return fail(400, 'server required')
          const prefix = `presence:${encodeURIComponent(server)}:`
          const listed = await kv.list({ prefix, limit: 1000 })
          const users = []
          const now = Date.now()
          for (const entry of listed.keys || []) {
            const raw = await kv.get(entry.name)
            if (!raw) continue
            let user
            try {
              user = JSON.parse(raw)
            } catch {
              continue
            }
            if (now - Number(user.lastSeen || 0) > PRESENCE_FRESH_MS) continue
            users.push({ uuid: user.uuid, name: user.name, lastSeen: user.lastSeen })
          }
          if (url.searchParams.get('format') === 'text') {
            return new Response(users.map((user) => `${user.uuid}|${user.name}`).join('\n'), {
              headers: {
                'Content-Type': 'text/plain; charset=utf-8',
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff'
              }
            })
          }
          return json({ users })
        }

        return fail(405, 'Method not allowed')
      }

      // Only return presence for UUIDs on the caller's authenticated friend
      // list. This prevents arbitrary UUID interrogation and spoofed records.
      if (path === '/v1/presence/friends' && request.method === 'GET') {
        limitOrThrow(request, 'presence-friends', 120, 60_000)
        const auth = await authenticatePresence(kv, request)
        if (!auth) return fail(401, 'Authentication required')
        const requested = new Set(
          String(url.searchParams.get('uuids') || '')
            .split(',')
            .map(normalizeUuid)
            .filter(Boolean)
        )
        if (requested.size === 0) return json({ presence: {} })
        if (requested.size > 100) return fail(400, 'too many uuids')

        const codes = await readList(kv, `friends:${auth.code}`)
        // Bulk reads replace one point read per friend in each phase.
        const profileKeys = codes.map((code) => `friend:${code}`)
        const profiles = await readMany(kv, profileKeys)
        const lookups = []
        for (let index = 0; index < codes.length; index++) {
          const info = parseFriend(profiles[index])
          const uuid = normalizeUuid(info?.uuid)
          if (!uuid || !requested.has(uuid)) continue
          lookups.push({ code: codes[index], uuid, key: `presenceUuid:${uuid}:${codes[index]}` })
        }
        const records = await readMany(kv, lookups.map((entry) => entry.key))
        const presence = {}
        const now = Date.now()
        for (let index = 0; index < lookups.length; index++) {
          const { code, uuid } = lookups[index]
          const raw = records[index]
          if (!raw) continue
          let record
          try {
            record = JSON.parse(raw)
          } catch {
            continue
          }
          if (record.code !== code) continue
          if (normalizeUuid(record.uuid) !== uuid) continue
          if (now - Number(record.lastSeen || 0) > PRESENCE_FRESH_MS) continue
          presence[uuid] = {
            server: cleanText(record.server, 200),
            lastSeen: Number(record.lastSeen) || 0
          }
        }
        return json({ presence })
      }

      // ---------- Friends ----------
      if (path === '/v1/friends/register' && request.method === 'POST') {
        limitOrThrow(request, 'register', 10, 60_000)
        const code = normalizeCode(request.headers.get('X-Polaris-Code'))
        const secret = String(request.headers.get('X-Polaris-Secret') || '').trim()
        if (!code || !SECRET_RE.test(secret) || CHAT_TOKEN_RE.test(secret)) {
          return fail(400, 'Invalid friend code or secret')
        }
        const body = await readJson(request)
        const name = cleanText(body.name, 32) || code
        const uuid = normalizeUuid(body.uuid)
        const secretHash = await sha256Hex(secret)
        const existing = await readFriend(kv, code)
        if (existing?.secretHash && !sameHex(String(existing.secretHash), secretHash)) {
          return fail(403, 'This friend code is already registered to another account')
        }
        await kv.put(
          `friend:${code}`,
          JSON.stringify({
            name,
            uuid: uuid || normalizeUuid(existing?.uuid) || undefined,
            secretHash,
            createdAt: Number(existing?.createdAt) || Date.now(),
            // A re-registration must not silently drop the verified proxy
            // identity and orphan routes the account still owns.
            proxyUuid: normalizeUuid(existing?.proxyUuid) || undefined,
            proxyVerifiedAt: Number(existing?.proxyVerifiedAt) || undefined
          })
        )
        const ip = clientIp(request)
        if (ip) {
          await kv.put(`ip:${code}`, JSON.stringify({ ip, at: Date.now() }), {
            expirationTtl: IP_TTL_SECONDS
          })
        }
        return json({ ok: true, code })
      }

      if (path === '/v1/chat/token' && request.method === 'POST') {
        limitOrThrow(request, 'chat-token', 20, 60_000)
        if (!env.CHAT) return fail(503, 'Chat is not configured')
        const master = await authenticate(kv, request)
        if (!master) return fail(401, 'Authentication required')
        const token = `pc_${crypto.randomUUID()}`
        const digest = await sha256Hex(token)
        await kv.put(`chatToken:${digest}`, JSON.stringify({
          code: master.code,
          expiresAt: Date.now() + CHAT_TOKEN_TTL_SECONDS * 1000
        }), {
          expirationTtl: CHAT_TOKEN_TTL_SECONDS
        })
        // Index the digest so the owner can revoke every live token.
        const issued = await readList(kv, `chatTokens:${master.code}`)
        await writeList(
          kv,
          `chatTokens:${master.code}`,
          [digest, ...issued.filter((value) => value !== digest)].slice(0, 32)
        )
        return json({
          token,
          code: master.code,
          expiresAt: Date.now() + CHAT_TOKEN_TTL_SECONDS * 1000
        })
      }

      if (path === '/v1/chat/revoke' && request.method === 'POST') {
        limitOrThrow(request, 'chat-revoke', 10, 60_000)
        const master = await authenticate(kv, request)
        if (!master) return fail(401, 'Authentication required')
        const chatDigests = await readList(kv, `chatTokens:${master.code}`)
        const presenceDigests = await readList(kv, `presenceTokens:${master.code}`)
        await Promise.all([
          ...chatDigests.map((digest) => kv.delete(`chatToken:${digest}`)),
          ...presenceDigests.map((digest) => kv.delete(`presenceToken:${digest}`))
        ])
        await kv.delete(`chatTokens:${master.code}`)
        await kv.delete(`presenceTokens:${master.code}`)
        return json({ revoked: chatDigests.length + presenceDigests.length })
      }

      if (path === '/v1/presence/token' && request.method === 'POST') {
        limitOrThrow(request, 'presence-token', 20, 60_000)
        const master = await authenticate(kv, request)
        if (!master) return fail(401, 'Authentication required')
        const token = `ps_${crypto.randomUUID()}`
        const digest = await sha256Hex(token)
        await kv.put(`presenceToken:${digest}`, JSON.stringify({
          code: master.code,
          expiresAt: Date.now() + PRESENCE_TOKEN_TTL_SECONDS * 1000
        }), {
          expirationTtl: PRESENCE_TOKEN_TTL_SECONDS
        })
        const issued = await readList(kv, `presenceTokens:${master.code}`)
        await writeList(
          kv,
          `presenceTokens:${master.code}`,
          [digest, ...issued.filter((value) => value !== digest)].slice(0, 32)
        )
        return json({
          token,
          code: master.code,
          expiresAt: Date.now() + PRESENCE_TOKEN_TTL_SECONDS * 1000
        })
      }

      // Chat accepts a short-lived scoped token; every other endpoint requires
      // the account secret.
      const isChatRoute = path.startsWith('/v1/chat/')
      // Bound unauthenticated churn before the token lookup hits KV.
      if (isChatRoute) limitOrThrow(request, 'chat-auth', 120, 60_000)
      if (path === '/v1/proxies' || path.startsWith('/v1/proxies/')) {
        limitOrThrow(request, 'proxy-auth', 120, 60_000)
      }
      const auth = isChatRoute ? await authenticateChat(kv, request) : await authenticate(kv, request)
      if (!auth) return fail(401, 'Authentication required')

      // ---------- Public Minecraft proxies ----------
      const proxyOwnerUuid = normalizeUuid(auth.info?.proxyUuid)

      // A self-registered friend code is not enough: proxy ownership is bound
      // to a live Minecraft profile that this Worker verified with Mojang.
      if (path === '/v1/proxies/verify' && request.method === 'POST') {
        limitOrThrow(request, 'proxy-verify', 10, 60_000)
        const body = await readJson(request)
        const token = typeof body.token === 'string' ? body.token.trim() : ''
        if (!token || token.length > 4096) return fail(400, 'Invalid Minecraft token')

        let keys
        try {
          keys = await loadMinecraftAuthKeys(kv)
        } catch {
          return fail(503, 'Minecraft verification is unavailable. Try again.')
        }
        const verified = await verifyMinecraftToken(token, keys)
        if (!verified.ok) {
          if (verified.reason === 'keys') {
            return fail(503, 'Minecraft verification is unavailable. Try again.')
          }
          return fail(401, 'Minecraft session is not valid. Sign in again.')
        }

        const uuid = verified.uuid
        if (proxyOwnerUuid && proxyOwnerUuid !== uuid) {
          return fail(409, 'This Polaris account is already linked to a different Minecraft account.')
        }
        await kv.put(
          `friend:${auth.code}`,
          JSON.stringify({
            ...(auth.info || {}),
            ...(verified.name ? { name: verified.name } : {}),
            proxyUuid: uuid,
            proxyVerifiedAt: Date.now()
          })
        )
        return json({ verified: true, uuid })
      }

      const isProxyRoute = path === '/v1/proxies' || path.startsWith('/v1/proxies/')
      if (isProxyRoute && !proxyOwnerUuid) {
        return fail(403, 'Verify your Minecraft account before creating proxy addresses.')
      }

      if (path === '/v1/proxies' && request.method === 'GET') {
        limitOrThrow(request, 'proxy-list', 120, 60_000)
        const registry = proxyRegistry(env)
        if (!registry) return fail(503, 'Proxy service is not configured')
        const response = await registry.fetch(
          `https://proxy.internal/list?ownerUuid=${encodeURIComponent(proxyOwnerUuid)}`
        )
        if (!response.ok) return fail(502, 'Proxy registry is unavailable')
        const result = await response.json()
        return json({
          routes: Array.isArray(result.routes) ? result.routes : [],
          relayReady: (await relayStatus(kv, env)).ready
        })
      }

      if (path === '/v1/proxies' && request.method === 'POST') {
        limitOrThrow(request, 'proxy-create', 20, 60 * 60 * 1000)
        // Do not hand out an address that cannot route yet. A configured
        // secret is not enough: the relay must have sent a fresh heartbeat.
        const relay = await relayStatus(kv, env)
        if (!relay.ready) {
          return fail(503, 'The relay is not online yet.')
        }
        const body = await readJson(request)
        const name = normalizeProxyName(body.name)
        const kind = body.kind === 'hosted' ? 'hosted' : 'proxy'
        let host = ''
        let port = 0
        let publicKey = ''
        if (kind === 'hosted') {
          const invalidName = hostedNameError(name)
          if (invalidName) return fail(400, invalidName)
          publicKey = normalizeHostedKey(body.publicKey)
          if (!publicKey) return fail(400, 'Invalid tunnel public key.')
        } else {
          host = normalizeProxyHost(body.host)
          port = Number(body.port)
          const invalid = proxyTargetError(name, host, port)
          if (invalid) return fail(400, invalid)
        }
        const registry = proxyRegistry(env)
        if (!registry) return fail(503, 'Proxy service is not configured')
        const busyPorts = kind === 'hosted' ? relay.busyPorts : []
        const response = await registry.fetch('https://proxy.internal/claim', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name,
            kind,
            host,
            port,
            publicKey,
            busyPorts,
            ownerUuid: proxyOwnerUuid
          })
        })
        const result = await response.json()
        if (!response.ok) return fail(response.status, result?.error || 'Could not create proxy.')
        return json({ route: result.route }, 201)
      }

      const proxyDelete = path.match(/^\/v1\/proxies\/([a-z0-9-]{1,24})$/)
      if (proxyDelete && request.method === 'DELETE') {
        limitOrThrow(request, 'proxy-delete', 30, 60_000)
        const name = normalizeProxyName(proxyDelete[1])
        if (!PROXY_NAME_RE.test(name)) return fail(400, 'Invalid proxy name')
        const registry = proxyRegistry(env)
        if (!registry) return fail(503, 'Proxy service is not configured')
        const response = await registry.fetch('https://proxy.internal/remove', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, ownerUuid: proxyOwnerUuid })
        })
        const result = await response.json()
        if (!response.ok) return fail(response.status, result?.error || 'Could not delete proxy.')
        return json({ ok: true })
      }

      if (path === '/v1/chat/friends' && request.method === 'GET') {
        limitOrThrow(request, 'chat-friends', 60, 60_000)
        const codes = (await readList(kv, `friends:${auth.code}`)).slice(0, 40)
        const friends = []
        for (const code of codes) {
          const info = await readFriend(kv, code)
          if (info) friends.push(publicFriend(code, info))
        }
        return json({ friends })
      }

      if (path === '/v1/chat/ticket' && request.method === 'POST') {
        limitOrThrow(request, 'chat-ticket', 30, 60_000)
        if (!env.CHAT) return fail(503, 'Chat is not configured')
        const ticket = crypto.randomUUID()
        await kv.put(`chatTicket:${ticket}`, JSON.stringify({ code: auth.code }), {
          expirationTtl: CHAT_TICKET_TTL_SECONDS
        })
        return json({ ticket })
      }

      if (path === '/v1/chat/history' && request.method === 'GET') {
        limitOrThrow(request, 'chat-history', 120, 60_000)
        const friendCode = normalizeCode(url.searchParams.get('friendCode'))
        if (!friendCode) return fail(400, 'Invalid friend code')
        if (!(await isMutualFriend(kv, auth.code, friendCode))) return fail(403, 'Chat is limited to friends')
        const room = chatRoom(auth.code, friendCode)
        // Keys are stored newest-first, so the first page is the newest
        // messages and older history never masks a fresh message.
        const listed = await kv.list({ prefix: `chat:${room}:`, limit: MAX_HISTORY_MESSAGES })
        // One bulk read keeps the newest page while staying at a single KV
        // request instead of one per message.
        const raws = await readMany(
          kv,
          (listed.keys || []).map((entry) => entry.name)
        )
        const messages = []
        for (const raw of raws) {
          if (!raw) continue
          try {
            const value = JSON.parse(raw)
            const from = normalizeCode(value?.from)
            const to = normalizeCode(value?.to)
            if (!value?.id || !from || !to) continue
            // Defence in depth: never surface a record from another room.
            if (from !== auth.code && from !== friendCode) continue
            if (to !== auth.code && to !== friendCode) continue
            messages.push({
              id: String(value.id),
              from,
              to,
              fromName: cleanText(value.fromName, 32),
              text: cleanMessage(value.text, MAX_CHAT_CHARS),
              createdAt: Number(value.createdAt) || 0
            })
          } catch {
            // ignore malformed messages
          }
        }
        messages.sort((a, b) => a.createdAt - b.createdAt)
        return json({ messages })
      }

      if (path === '/v1/chat/send' && request.method === 'POST') {
        limitOrThrow(request, 'chat-send', 30, 60_000)
        if (!env.CHAT) return fail(503, 'Chat is not configured')
        const body = await readJson(request)
        const friendCode = normalizeCode(body.friendCode)
        const text = cleanMessage(body.text, MAX_CHAT_CHARS)
        if (!friendCode) return fail(400, 'Invalid friend code')
        if (!text) return fail(400, 'Message is empty')
        if (!(await isMutualFriend(kv, auth.code, friendCode))) return fail(403, 'Chat is limited to friends')
        const message = {
          id: crypto.randomUUID(),
          from: auth.code,
          to: friendCode,
          fromName: cleanText(auth.info?.name, 32) || auth.code,
          text,
          createdAt: Date.now()
        }
        const room = chatRoom(auth.code, friendCode)
        // Inverted timestamp keeps the newest messages at the front of a list
        // page; history sorts the returned records back into reading order.
        const keyTime = String(9_999_999_999_999 - message.createdAt).padStart(13, '0')
        await kv.put(`chat:${room}:${keyTime}-${message.id}`, JSON.stringify(message), {
          expirationTtl: CHAT_MESSAGE_TTL_SECONDS
        })
        await Promise.all([
          pushChat(env, auth.code, { type: 'message', message }),
          pushChat(env, friendCode, { type: 'message', message })
        ])
        return json({ message })
      }

      if (path === '/v1/chat/typing' && request.method === 'POST') {
        limitOrThrow(request, 'chat-typing', 120, 60_000)
        if (!env.CHAT) return fail(503, 'Chat is not configured')
        const body = await readJson(request)
        const friendCode = normalizeCode(body.friendCode)
        if (!friendCode) return fail(400, 'Invalid friend code')
        if (!(await isMutualFriend(kv, auth.code, friendCode))) return fail(403, 'Chat is limited to friends')
        await pushChat(env, friendCode, {
          type: 'typing',
          from: auth.code,
          fromName: cleanText(auth.info?.name, 32) || auth.code
        })
        return json({ ok: true })
      }

      if (path === '/v1/friends/list' && request.method === 'GET') {
        limitOrThrow(request, 'friends-list', 120, 60_000)
        const codes = await readList(kv, `friends:${auth.code}`)
        const profiles = await readFriendMap(kv, codes)
        if (profiles) {
          return json({
            friends: codes.map((code) => publicFriend(code, profiles.get(code) || null))
          })
        }
        const friends = await Promise.all(
          codes.map(async (code) => publicFriend(code, await readFriend(kv, code)))
        )
        return json({ friends })
      }

      if (path === '/v1/friends/request' && request.method === 'POST') {
        limitOrThrow(request, 'friends-request', 20, 60_000)
        const body = await readJson(request)
        const friendCode = normalizeCode(body.friendCode)
        if (!friendCode) return fail(400, 'Invalid friend code')
        if (friendCode === auth.code) return fail(400, 'Cannot add yourself')
        const target = await readFriend(kv, friendCode)
        if (!target) return fail(404, 'No account uses that friend code')

        const friends = await readList(kv, `friends:${auth.code}`)
        if (friends.includes(friendCode)) return fail(409, 'Already friends')

        const pending = await readList(kv, `pending:${auth.code}`)
        if (pending.includes(friendCode)) return fail(409, 'Request already sent')
        if (pending.length >= MAX_PENDING) return fail(409, 'Too many outgoing requests')

        // If they already asked us, point the user at their inbox instead of
        // creating a second request edge.
        if (await kv.get(`request:${friendCode}:${auth.code}`)) {
          return fail(409, 'They already sent you a friend request')
        }

        const targetIncoming = await readList(kv, `incoming:${friendCode}`)
        if (targetIncoming.length >= MAX_PENDING) return fail(409, 'Their request inbox is full')
        const expiresAt = Date.now() + REQUEST_TTL_MS
        await kv.put(
          `request:${auth.code}:${friendCode}`,
          JSON.stringify({
            myCode: auth.code,
            friendCode,
            createdAt: Date.now(),
            expiresAt
          }),
          { expirationTtl: Math.ceil(REQUEST_TTL_MS / 1000) }
        )
        await writeList(kv, `pending:${auth.code}`, [...pending, friendCode])
        if (!targetIncoming.includes(auth.code)) {
          await writeList(kv, `incoming:${friendCode}`, [...targetIncoming, auth.code])
        }
        return json({ ok: true })
      }

      if (path === '/v1/friends/respond' && request.method === 'POST') {
        limitOrThrow(request, 'friends-respond', 20, 60_000)
        const body = await readJson(request)
        const friendCode = normalizeCode(body.friendCode)
        const action = String(body.action || '').trim().toLowerCase()
        if (!friendCode || (action !== 'accept' && action !== 'decline')) {
          return fail(400, 'friendCode and action are required')
        }
        const raw = await kv.get(`request:${friendCode}:${auth.code}`)
        if (!raw) return fail(404, 'No pending request found')
        let pendingRequest
        try {
          pendingRequest = JSON.parse(raw)
        } catch {
          await kv.delete(`request:${friendCode}:${auth.code}`)
          return fail(404, 'No pending request found')
        }
        if (Number(pendingRequest.expiresAt) <= Date.now()) {
          await deleteRequest(kv, friendCode, auth.code)
          return fail(410, 'That friend request expired')
        }

        if (action === 'accept') {
          const myFriends = await readList(kv, `friends:${auth.code}`)
          const theirFriends = await readList(kv, `friends:${friendCode}`)
          if (myFriends.length >= MAX_FRIENDS || theirFriends.length >= MAX_FRIENDS) {
            return fail(409, 'Friend list is full')
          }
          if (!myFriends.includes(friendCode)) {
            await writeList(kv, `friends:${auth.code}`, [...myFriends, friendCode])
          }
          if (!theirFriends.includes(auth.code)) {
            await writeList(kv, `friends:${friendCode}`, [...theirFriends, auth.code])
          }
          await Promise.all([
            kv.delete(`block:${auth.code}:${friendCode}`),
            kv.delete(`block:${friendCode}:${auth.code}`)
          ])
        }
        await deleteRequest(kv, friendCode, auth.code)
        return json({ ok: true, action })
      }

      if (path === '/v1/friends/remove-mutual' && request.method === 'POST') {
        limitOrThrow(request, 'friends-remove', 20, 60_000)
        const body = await readJson(request)
        const friendCode = normalizeCode(body.friendCode)
        if (!friendCode) return fail(400, 'Invalid friend code')
        if (friendCode === auth.code) return fail(400, 'Cannot remove yourself')

        const [mine, theirs] = await Promise.all([
          readList(kv, `friends:${auth.code}`),
          readList(kv, `friends:${friendCode}`)
        ])
        if (!mine.includes(friendCode) && !theirs.includes(auth.code)) {
          // Nothing to remove. Do not rewrite the other list or plant tombstones.
          return json({ ok: true, removedFromBoth: true })
        }
        // Tombstone first: if either edge write below is lost or delayed, chat
        // still fails closed for this pair. The TTL heals a delete/put race
        // where an accept lands between these writes.
        await kv.put(`block:${auth.code}:${friendCode}`, '1', { expirationTtl: 300 })
        await kv.put(`block:${friendCode}:${auth.code}`, '1', { expirationTtl: 300 })
        await writeList(
          kv,
          `friends:${auth.code}`,
          mine.filter((code) => code !== friendCode)
        )
        await writeList(
          kv,
          `friends:${friendCode}`,
          theirs.filter((code) => code !== auth.code)
        )
        await deleteRequest(kv, auth.code, friendCode)
        await deleteRequest(kv, friendCode, auth.code)
        return json({ ok: true, removedFromBoth: true })
      }

      if (path === '/v1/friends/requests' && request.method === 'GET') {
        limitOrThrow(request, 'friends-requests', 120, 60_000)
        return json({ requests: await readRequests(kv, auth) })
      }

      if (path === '/health' || path === '/') {
        return json({ status: 'ok', service: 'polaris-api' })
      }

      return fail(404, 'Not found')
    } catch (error) {
      if (path === '/v1/feedback') {
        if (error instanceof ApiError) {
          return json({ ok: false, error: error.message }, error.status, corsHeaders(origin))
        }
        console.error('Polaris feedback error')
        return json({ ok: false, error: 'Internal server error' }, 500, corsHeaders(origin))
      }
      if (error instanceof ApiError) return fail(error.status, error.message)
      console.error('Polaris API error', error)
      return fail(500, 'Internal server error')
    }
  }
}

/**
 * Single serialized registry for every public proxy route.
 *
 * KV cannot provide compare-and-swap, so check-then-put there allowed two
 * accounts to claim the same name and could orphan routes. A Durable Object
 * processes one transaction at a time, making name claims, owner limits and
 * deletes atomic. It also gives the relay one consistent snapshot.
 */
export class ProxyRegistry {
  constructor(state) {
    this.state = state
  }

  async fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === '/claim' && request.method === 'POST') return await this.claim(request)
    if (url.pathname === '/list' && request.method === 'GET') return await this.list(url)
    if (url.pathname === '/remove' && request.method === 'POST') return await this.remove(request)
    if (url.pathname === '/snapshot' && request.method === 'GET') return await this.snapshot()
    if (url.pathname === '/heartbeat' && request.method === 'POST') return await this.heartbeat(request)
    if (url.pathname === '/relay-status' && request.method === 'GET') return await this.relayStatus()
    return new Response('Not found', { status: 404 })
  }

  async heartbeat(request) {
    let body
    try {
      body = await request.json()
    } catch {
      body = {}
    }
    const busyPorts = Array.isArray(body?.busyPorts)
      ? [
          ...new Set(
            body.busyPorts.filter(
              (port) =>
                Number.isInteger(port) &&
                port >= HOSTED_PORT_MIN &&
                port <= HOSTED_PORT_MAX
            )
          )
        ].slice(0, 100)
      : []
    await this.state.storage.put('meta:relay', { at: Date.now(), busyPorts })
    return json({ ok: true })
  }

  async relayStatus() {
    const value = await this.state.storage.get('meta:relay')
    return json(value && typeof value === 'object' ? value : {})
  }

  async claim(request) {
    let body
    try {
      body = await request.json()
    } catch {
      return fail(400, 'Invalid request')
    }
    const name = normalizeProxyName(body?.name)
    const ownerUuid = normalizeUuid(body?.ownerUuid)
    const kind = body?.kind === 'hosted' ? 'hosted' : 'proxy'
    if (!ownerUuid) return fail(400, 'Invalid owner')

    let host = ''
    let port = 0
    let publicKey = ''
    if (kind === 'hosted') {
      const invalid = hostedNameError(name)
      if (invalid) return fail(400, invalid)
      publicKey = normalizeHostedKey(body?.publicKey)
      if (!publicKey) return fail(400, 'Invalid tunnel public key.')
    } else {
      host = normalizeProxyHost(body?.host)
      port = Number(body?.port)
      const invalid = proxyTargetError(name, host, port)
      if (invalid) return fail(400, invalid)
    }

    const result = await this.state.storage.transaction(async (txn) => {
      if (await txn.get(`route:${name}`)) {
        return { status: 409, error: 'That name is already taken.' }
      }

      let count = Number(await txn.get('meta:count')) || 0
      if (count >= MAX_TOTAL_ROUTES) {
        // Recompute once so a manually deleted record cannot wedge the relay
        // at capacity forever.
        const all = await txn.list({ prefix: 'route:' })
        count = all.size
        if (count >= MAX_TOTAL_ROUTES) {
          return { status: 503, error: 'The proxy relay is at capacity. Try again later.' }
        }
        await txn.put('meta:count', count)
      }

      const ownedRaw = await txn.get(`owner:${ownerUuid}`)
      const owned = Array.isArray(ownedRaw) ? ownedRaw : []
      const records = owned.length ? await txn.get(owned.map((entry) => `route:${entry}`)) : new Map()
      const live = owned.filter((entry) => {
        const record = records.get(`route:${entry}`)
        return record && record.ownerUuid === ownerUuid
      })
      if (live.length >= PROXY_MAX_ROUTES) {
        return { status: 409, error: `You can create up to ${PROXY_MAX_ROUTES} proxies.` }
      }

      let record
      if (kind === 'hosted') {
        const hostedOwned = live.filter(
          (entry) => records.get(`route:${entry}`)?.kind === 'hosted'
        )
        if (hostedOwned.length >= HOSTED_MAX_ROUTES) {
          return {
            status: 409,
            error: `You can host up to ${HOSTED_MAX_ROUTES} servers on this PC.`
          }
        }

        // One allocated port and one key per hosted route. Scanning the
        // registry (not a counter) keeps allocation correct after a delete.
        const all = await txn.list({ prefix: 'route:' })
        const usedPorts = new Set()
        for (const existing of all.values()) {
          if (existing?.kind !== 'hosted') continue
          if (existing.publicKey === publicKey) {
            return { status: 409, error: 'That tunnel key is already registered.' }
          }
          usedPorts.add(Number(existing.remotePort))
        }

        // A deleted route's SSH session can outlive the key removal. Keep its
        // port out of circulation for a cooling-off period, and also skip any
        // port the relay reports as still listening.
        const now = Date.now()
        const retired = await txn.list({ prefix: 'retired:' })
        for (const [key, at] of retired) {
          const port = Number(key.slice('retired:'.length))
          if (!Number.isInteger(port)) {
            await txn.delete(key)
            continue
          }
          if (now - Number(at) < HOSTED_RETIRE_MS) usedPorts.add(port)
          else await txn.delete(key)
        }
        const busyPorts = new Set(
          (Array.isArray(body?.busyPorts) ? body.busyPorts : []).filter(
            (port) =>
              Number.isInteger(port) && port >= HOSTED_PORT_MIN && port <= HOSTED_PORT_MAX
          )
        )

        let remotePort = 0
        for (let candidate = HOSTED_PORT_MIN; candidate <= HOSTED_PORT_MAX; candidate += 1) {
          if (!usedPorts.has(candidate) && !busyPorts.has(candidate)) {
            remotePort = candidate
            break
          }
        }
        if (!remotePort) {
          return { status: 503, error: 'No tunnel ports are available. Try again later.' }
        }
        await txn.delete(`retired:${remotePort}`)
        record = {
          name,
          kind: 'hosted',
          host: HOSTED_TUNNEL_GATEWAY,
          port: remotePort,
          remotePort,
          publicKey,
          ownerUuid,
          createdAt: Date.now()
        }
      } else {
        record = { name, kind: 'proxy', host, port, ownerUuid, createdAt: Date.now() }
      }

      await txn.put(`route:${name}`, record)
      await txn.put(`owner:${ownerUuid}`, [...live, name])
      await txn.put('meta:count', count + 1)
      return { status: 201, route: publicProxy(record) }
    })

    if (result.error) return fail(result.status, result.error)
    return json({ route: result.route }, 201)
  }

  async list(url) {
    const ownerUuid = normalizeUuid(url.searchParams.get('ownerUuid'))
    if (!ownerUuid) return fail(400, 'ownerUuid is required')
    const routes = await this.state.storage.transaction(async (txn) => {
      const ownedRaw = await txn.get(`owner:${ownerUuid}`)
      const owned = Array.isArray(ownedRaw) ? ownedRaw : []
      const records = owned.length ? await txn.get(owned.map((entry) => `route:${entry}`)) : new Map()
      const result = []
      const live = []
      for (const entry of owned) {
        const record = records.get(`route:${entry}`)
        if (!record || record.ownerUuid !== ownerUuid) continue
        live.push(entry)
        result.push(publicProxy(record))
      }
      if (live.length !== owned.length) await txn.put(`owner:${ownerUuid}`, live)
      return result
    })
    routes.sort((a, b) => a.name.localeCompare(b.name))
    return json({ routes })
  }

  async remove(request) {
    let body
    try {
      body = await request.json()
    } catch {
      return fail(400, 'Invalid request')
    }
    const name = normalizeProxyName(body?.name)
    const ownerUuid = normalizeUuid(body?.ownerUuid)
    if (!name || !ownerUuid) return fail(400, 'Invalid request')

    const result = await this.state.storage.transaction(async (txn) => {
      const record = await txn.get(`route:${name}`)
      // A non-owner gets the same answer as a missing route, so names cannot
      // be enumerated through the delete endpoint.
      if (!record || record.ownerUuid !== ownerUuid) {
        return { status: 404, error: 'No proxy with that name.' }
      }
      await txn.delete(`route:${name}`)
      if (record.kind === 'hosted' && Number.isInteger(record.remotePort)) {
        // Quarantine the port until any surviving SSH session is reaped.
        await txn.put(`retired:${record.remotePort}`, Date.now())
      }
      const ownedRaw = await txn.get(`owner:${ownerUuid}`)
      const owned = Array.isArray(ownedRaw) ? ownedRaw.filter((entry) => entry !== name) : []
      await txn.put(`owner:${ownerUuid}`, owned)
      const count = Number(await txn.get('meta:count')) || 0
      await txn.put('meta:count', Math.max(0, count - 1))
      return { status: 200 }
    })

    if (result.error) return fail(result.status, result.error)
    return json({ ok: true })
  }

  async snapshot() {
    const all = await this.state.storage.list({ prefix: 'route:' })
    const routes = []
    for (const record of all.values()) {
      if (!record) continue
      if (record.kind === 'hosted') {
        // Hosted records carry the public key the relay writes into
        // authorized_keys. Revalidate the exact target shape here so a corrupt
        // or tampered record never reaches the relay.
        if (
          hostedNameSyntaxError(record.name) ||
          !normalizeHostedKey(record.publicKey) ||
          !Number.isInteger(record.remotePort) ||
          record.remotePort < HOSTED_PORT_MIN ||
          record.remotePort > HOSTED_PORT_MAX
        ) {
          continue
        }
        routes.push(relayProxy(record))
        continue
      }
      // Reserved names are a claim-time policy; an existing route must keep
      // working when that list grows unless its target became unsafe.
      if (proxyRouteError(record.name, record.host, record.port)) continue
      routes.push(publicProxy(record))
    }
    routes.sort((a, b) => a.name.localeCompare(b.name))
    return json({ routes })
  }
}

/**
 * One Durable Object per account. WebSockets only receive broadcasts; chat
 * messages are sent through the authenticated HTTP endpoint and persisted in
 * KV for history.
 */
export class ChatInbox {
  constructor(state) {
    this.state = state
  }

  async fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === '/broadcast' && request.method === 'POST') {
      let payload
      try {
        payload = await request.json()
      } catch {
        return new Response('Invalid payload', { status: 400 })
      }
      if (!payload || (payload.type !== 'message' && payload.type !== 'typing')) {
        return new Response('Invalid payload', { status: 400 })
      }
      const data = JSON.stringify(payload)
      for (const socket of this.state.getWebSockets()) {
        try {
          socket.send(data)
        } catch {
          // A dead socket will be removed by the runtime.
        }
      }
      return new Response('ok')
    }

    if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
      return new Response('WebSocket upgrade required', { status: 426 })
    }

    // Ticket issuance is rate limited, but one account should not be able to
    // hold an unbounded number of sockets open.
    if (this.state.getWebSockets().length >= MAX_SOCKETS_PER_INBOX) {
      return new Response('Too many connections', { status: 429 })
    }

    const pair = new WebSocketPair()
    const [client, server] = Object.values(pair)
    this.state.acceptWebSocket(server)
    return new Response(null, { status: 101, webSocket: client })
  }

  async webSocketMessage(socket, message) {
    try {
      const value = JSON.parse(String(message))
      if (value?.type === 'ping') {
        socket.send(JSON.stringify({ type: 'pong' }))
      }
    } catch {
      // Ignore malformed client frames; chat sends use HTTP.
    }
  }

  async webSocketClose(socket, code, reason) {
    // Reserved codes (1005/1006) throw when echoed back to close().
    const safe = code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000
    try {
      socket.close(safe, reason)
    } catch {
      // Already closed.
    }
  }

  async webSocketError(socket) {
    try {
      socket.close(1011, 'Chat socket error')
    } catch {
      // Already closed.
    }
  }
}
