import dns from 'node:dns/promises'
import net from 'node:net'

export const PROXY_DOMAIN = 'embermc.site'
export const PROXY_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{1,22}[a-z0-9])$/
export const TUNNEL_GATEWAY = '172.28.0.1'
export const TUNNEL_PORT_MIN = 30000
export const TUNNEL_PORT_MAX = 30099
const HOSTED_KEY_RE = /^ssh-ed25519 ([A-Za-z0-9+/]{68})$/

// Mirrors the Worker's denylist. The Worker validates first; this keeps a
// corrupt or compromised feed from registering a non-Minecraft service.
const PROXY_BLOCKED_PORTS = new Set([
  22, 23, 25, 53, 80, 110, 143, 443, 465, 587, 993, 995, 1080, 2049, 2375,
  2376, 3306, 3389, 5432, 5900, 6379, 6443, 8080, 8443, 9200, 9300, 11211,
  25575, 27017, 27018
])

const BLOCKED_SUFFIXES = [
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

const IPV4_RE =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/
const HOSTNAME_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

/**
 * Ranges that must never be reachable from the relay. This is the last line of
 * defence against DNS rebinding: the Worker validates the hostname at claim
 * time, but only the relay can resolve it and pin the resulting address.
 */
// Keep IPv4 and IPv6 ranges in separate BlockLists. Mixing them makes Node's
// IPv4 checks match IPv6 special-use entries through the mapped-address space,
// which would block every public IPv4 target.
const blockedV4 = new net.BlockList()
const blockedV6 = new net.BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4]
]) {
  blockedV4.addSubnet(network, prefix, 'ipv4')
}
for (const [network, prefix] of [
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 32],
  ['2001:2::', 48],
  ['2001:10::', 28],
  ['2001:20::', 28],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
  ['5f00::', 16],
  ['fec0::', 10],
  ['::ffff:0:0:0', 96]
]) {
  blockedV6.addSubnet(network, prefix, 'ipv6')
}
blockedV6.addAddress('::', 'ipv6')
blockedV6.addAddress('::1', 'ipv6')
// IPv4-compatible and IPv4-mapped forms are handled explicitly before this
// check, so blocking the whole special prefix is safe.
blockedV6.addSubnet('::', 96, 'ipv6')
blockedV6.addSubnet('::ffff:0:0', 96, 'ipv6')

/** Expand an IPv4-mapped IPv6 literal to its dotted IPv4 form. */
export function mappedIpv4(address) {
  const lower = String(address).toLowerCase()
  const dotted = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
  if (dotted) return dotted[1]
  const hex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
  if (!hex) return ''
  const high = Number.parseInt(hex[1], 16)
  const low = Number.parseInt(hex[2], 16)
  if (!Number.isFinite(high) || !Number.isFinite(low)) return ''
  return [high >> 8, high & 255, low >> 8, low & 255].join('.')
}

/** Expand a valid IPv6 address to eight lowercase groups. */
export function canonicalIpv6(address) {
  const clean = String(address).toLowerCase().split('%')[0]
  if (net.isIP(clean) !== 6) return ''
  const halves = clean.split('::')
  if (halves.length > 2) return ''
  const [head, tail] = halves
  const parsePart = (part) => {
    if (!part) return []
    const groups = []
    for (const value of part.split(':')) {
      if (value.includes('.')) {
        const octets = value.split('.').map(Number)
        if (
          octets.length !== 4 ||
          octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)
        ) {
          return null
        }
        groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3])
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(value)) return null
        groups.push(Number.parseInt(value, 16))
      }
    }
    return groups
  }
  const headGroups = parsePart(head)
  const tailGroups = parsePart(tail)
  if (!headGroups || !tailGroups) return ''
  const missing = 8 - headGroups.length - tailGroups.length
  if (missing < 0) return ''
  if (halves.length === 1 && missing !== 0) return ''
  const groups = [...headGroups, ...Array(missing).fill(0), ...tailGroups]
  if (groups.length !== 8) return ''
  return groups.map((group) => group.toString(16)).join(':')
}

/** Canonical form used for self-target comparisons and backend literals. */
export function canonicalAddress(address) {
  const mapped = mappedIpv4(address)
  if (mapped) return mapped
  if (net.isIP(address) === 6) return canonicalIpv6(address) || String(address).toLowerCase()
  return String(address).toLowerCase()
}

/** Parse the relay's own public addresses; hostnames are not accepted. */
export function parsePublicAddresses(value) {
  const addresses = []
  const invalid = []
  for (const entry of String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)) {
    const canonical = canonicalAddress(entry)
    if (!net.isIP(canonical) || !isPublicAddress(canonical)) {
      invalid.push(entry)
      continue
    }
    addresses.push(canonical)
  }
  return { addresses: [...new Set(addresses)], invalid }
}

export function isPublicAddress(address) {
  const mapped = mappedIpv4(address)
  if (mapped) return isPublicAddress(mapped)
  const family = net.isIP(address)
  if (family === 4) return !blockedV4.check(address, 'ipv4')
  if (family === 6) return !blockedV6.check(address, 'ipv6')
  return false
}

export function normalizeRoute(value) {
  if (!value || typeof value !== 'object') return null
  const name = String(value.name ?? '')
    .trim()
    .toLowerCase()
  const host = String(value.host ?? '')
    .trim()
    .toLowerCase()
    .replace(/\.$/, '')
  const port = Number(value.port)
  if (!PROXY_NAME_RE.test(name) || name.includes('--')) return null
  if (!host || host.length > 253 || host.includes('/') || host.includes(':') || /\s/.test(host)) {
    return null
  }
  if (BLOCKED_SUFFIXES.some((suffix) => host === suffix.slice(1) || host.endsWith(suffix))) {
    return null
  }
  if (!IPV4_RE.test(host)) {
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return null
    if (!HOSTNAME_RE.test(host)) return null
  }
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return null
  if (PROXY_BLOCKED_PORTS.has(port)) return null
  return { name, host, port }
}

/** Resolve once and pin the address, so mc-router never re-resolves a name. */
export async function resolveHost(host) {
  if (net.isIP(host)) return [host]
  const results = await dns.lookup(host, { all: true, verbatim: true })
  return results.map((entry) => entry.address)
}

/**
 * A hosted route is supplied by the relay, not by the target. It may only
 * point at one allocated port on the fixed tunnel gateway, and it must carry
 * a valid ed25519 key. `host`/`port` from the feed are intentionally ignored.
 */
export function normalizeHostedRoute(value) {
  if (!value || typeof value !== 'object') return null
  const name = String(value.name ?? '')
    .trim()
    .toLowerCase()
  const publicKey = String(value.publicKey ?? '').trim()
  const remotePort = Number(value.remotePort)
  if (!PROXY_NAME_RE.test(name) || name.includes('--')) return null
  if (!HOSTED_KEY_RE.test(publicKey)) return null
  if (
    !Number.isInteger(remotePort) ||
    remotePort < TUNNEL_PORT_MIN ||
    remotePort > TUNNEL_PORT_MAX
  ) {
    return null
  }
  return { name, publicKey, remotePort }
}

/**
 * One authorized_keys line can bind exactly one remote port. `restrict`
 * cannot be combined with `permitlisten` because it disables forwarding
 * entirely, so the individual restrictions are listed instead. Local and
 * dynamic forwarding are disabled for the tunnel user in sshd_config.
 */
export function authorizedKeysLine(route, gateway = TUNNEL_GATEWAY) {
  return (
    'no-agent-forwarding,no-pty,no-user-rc,no-X11-forwarding,' +
    `permitlisten="${gateway}:${route.remotePort}" ` +
    `${route.publicKey} polaris-${route.name}`
  )
}

/** Reject a lookup that hangs; the underlying resolver cannot be cancelled. */
export function withTimeout(promise, ms, label = 'timeout') {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}-timeout`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/**
 * Compare desired mappings with mc-router's current routes. Only addresses
 * under the public suffix are deleted, so a manually-added route is untouched.
 * `keep` protects routes whose DNS lookup failed transiently.
 */
export function diffRoutes(mappings, current, keep = new Set()) {
  const additions = []
  for (const [address, backend] of Object.entries(mappings)) {
    if (current.get(address) !== backend) additions.push({ address, backend })
  }
  const removals = []
  for (const address of current.keys()) {
    if (!address.endsWith(`.${PROXY_DOMAIN}`)) continue
    if (Object.hasOwn(mappings, address)) continue
    if (keep.has(address)) continue
    removals.push(address)
  }
  return { additions, removals }
}

/**
 * Turn Worker routes into mc-router mappings. Every proxy backend is a literal
 * public address, which prevents a DNS rebind between this sync and connect.
 * Hosted routes are mapped only to the fixed tunnel gateway and return the
 * authorized_keys entries the relay must install.
 */
export async function buildMappings(routes, resolve = resolveHost, options = {}) {
  const items = (Array.isArray(routes) ? routes : []).map((value) => ({
    value,
    route: value?.kind === 'hosted' ? null : normalizeRoute(value)
  }))
  const mappings = {}
  const tunnelKeys = []
  const skipped = []
  const blockedAddresses = new Set(
    [...(options.blockedAddresses instanceof Set ? options.blockedAddresses : [])].map(
      canonicalAddress
    )
  )
  const resolveTimeoutMs = options.resolveTimeoutMs ?? 3000
  const concurrency = Math.max(1, Math.min(16, options.concurrency ?? 8))
  const deadline = options.deadline ?? Date.now() + 8000
  const results = new Array(items.length)
  const handled = new Set()

  // Hosted routes need no DNS lookup and are processed first so duplicate
  // keys/ports are rejected deterministically before the async pool runs.
  const gateway = String(options.tunnelGateway || TUNNEL_GATEWAY)
  const hostedGateway = net.isIP(gateway) === 4 ? gateway : ''
  const seenKeys = new Set()
  const seenPorts = new Set()
  for (let index = 0; index < items.length; index += 1) {
    const value = items[index].value
    if (value?.kind !== 'hosted') continue
    handled.add(index)
    const name = String(value?.name ?? '')
    if (!hostedGateway) {
      results[index] = { skipped: { name, reason: 'gateway' } }
      continue
    }
    const route = normalizeHostedRoute(value)
    if (!route) {
      results[index] = { skipped: { name, reason: 'invalid' } }
      continue
    }
    if (seenKeys.has(route.publicKey)) {
      results[index] = { skipped: { name, reason: 'duplicate-key' } }
      continue
    }
    if (seenPorts.has(route.remotePort)) {
      results[index] = { skipped: { name, reason: 'duplicate-port' } }
      continue
    }
    seenKeys.add(route.publicKey)
    seenPorts.add(route.remotePort)
    mappings[`${route.name}.${PROXY_DOMAIN}`] = `${hostedGateway}:${route.remotePort}`
    tunnelKeys.push(route)
  }

  let next = 0

  const worker = async () => {
    while (true) {
      const index = next
      next += 1
      if (index >= items.length) return
      if (handled.has(index)) continue
      const { value, route } = items[index]
      if (!route) {
        results[index] = { skipped: { name: String(value?.name ?? ''), reason: 'invalid' } }
        continue
      }
      if (Date.now() > deadline) {
        results[index] = { skipped: { name: route.name, reason: 'timeout' } }
        continue
      }
      let addresses
      try {
        addresses = await withTimeout(resolve(route.host), resolveTimeoutMs, 'dns')
      } catch (error) {
        const reason = error instanceof Error && error.message === 'dns-timeout' ? 'timeout' : 'dns'
        results[index] = { skipped: { name: route.name, reason } }
        continue
      }
      const publicAddresses = addresses.filter(isPublicAddress)
      const allowedAddresses = publicAddresses.filter(
        (address) => !blockedAddresses.has(canonicalAddress(address))
      )
      if (allowedAddresses.length === 0) {
        results[index] = {
          skipped: {
            name: route.name,
            reason: publicAddresses.length > 0 ? 'self-address' : 'private-address'
          }
        }
        continue
      }
      const ipv4 = allowedAddresses.find(
        (address) => net.isIP(canonicalAddress(address)) === 4
      )
      if (!ipv4 && options.allowIpv6 !== true) {
        // Docker's default bridge has no IPv6 route. Silently writing a dead
        // AAAA-only backend is worse than reporting it as skipped.
        results[index] = { skipped: { name: route.name, reason: 'ipv6-only' } }
        continue
      }
      const chosen = ipv4 ?? allowedAddresses[0]
      const literal = canonicalAddress(chosen)
      const backend =
        net.isIP(literal) === 6 ? `[${literal}]:${route.port}` : `${literal}:${route.port}`
      results[index] = { address: `${route.name}.${PROXY_DOMAIN}`, backend }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker))
  for (const result of results) {
    if (!result) continue
    if (result.address) mappings[result.address] = result.backend
    else if (result.skipped) skipped.push(result.skipped)
  }
  return { mappings, skipped, tunnelKeys }
}
