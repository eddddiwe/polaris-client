#!/usr/bin/env node
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import {
  authorizedKeysLine,
  buildMappings,
  diffRoutes,
  parsePublicAddresses,
  PROXY_DOMAIN,
  resolveHost,
  TUNNEL_GATEWAY,
  TUNNEL_PORT_MAX,
  TUNNEL_PORT_MIN
} from './lib.mjs'

const API_BASE = (process.env.POLARIS_API || 'https://polaris-api.joykelows17.workers.dev').replace(
  /\/+$/,
  ''
)
const RELAY_SECRET = String(process.env.POLARIS_RELAY_SECRET || '').trim()
const ROUTER_URL = (process.env.POLARIS_ROUTER_URL || 'http://router:8080').replace(/\/+$/, '')
const ROUTER_KEY = String(process.env.POLARIS_ROUTER_KEY || '').trim()
const SYNC_INTERVAL_MS = Math.max(5_000, Number(process.env.SYNC_INTERVAL_MS) || 15_000)
const REQUEST_TIMEOUT_MS = 10_000
const MAX_FEED_ROUTES = 2000
const DNS_CACHE_TTL_MS = 5 * 60_000
const MAX_PUBLIC_ADDRESSES = 8

// The relay must never be pointed at itself. Set both the public IPv4 and any
// public IPv6 address. Hostnames are rejected so a typo cannot disable this.
const parsedAddresses = parsePublicAddresses(
  process.env.POLARIS_RELAY_PUBLIC_IPS || process.env.POLARIS_RELAY_PUBLIC_IP || ''
)
const PUBLIC_ADDRESSES = new Set(parsedAddresses.addresses)
const ALLOW_IPV6 = process.env.POLARIS_RELAY_ENABLE_IPV6 === 'true'
const TUNNEL_AUTH_KEYS = String(process.env.POLARIS_TUNNEL_AUTH_KEYS || '').trim()
const TUNNEL_GATEWAY_ADDRESS = String(
  process.env.POLARIS_TUNNEL_GATEWAY || TUNNEL_GATEWAY
).trim()
const TUNNEL_ACTIVE_PORTS = TUNNEL_AUTH_KEYS
  ? join(dirname(TUNNEL_AUTH_KEYS), 'active_ports')
  : ''
const PORT_PROBE_TIMEOUT_MS = 250
const PORT_PROBE_CONCURRENCY = 16

const dnsCache = new Map()
let stopping = false

function log(message) {
  console.log(`[${new Date().toISOString()}] ${message}`)
}

async function fetchRoutes() {
  const response = await fetch(`${API_BASE}/v1/proxies/relay`, {
    redirect: 'error',
    headers: {
      Authorization: `Bearer ${RELAY_SECRET}`,
      Accept: 'application/json'
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  })
  if (!response.ok) {
    let detail = ''
    try {
      const body = await response.json()
      if (typeof body?.error === 'string') detail = `: ${body.error}`
    } catch {
      // Keep the status-only message.
    }
    throw new Error(`route feed returned ${response.status}${detail}`)
  }
  const body = await response.json()
  if (!Array.isArray(body?.routes)) throw new Error('route feed returned an invalid body')
  if (body.routes.length > MAX_FEED_ROUTES) throw new Error('route feed returned too many routes')
  return body.routes
}

async function routerFetch(pathname, options = {}) {
  const response = await fetch(`${ROUTER_URL}${pathname}`, {
    ...options,
    redirect: 'error',
    headers: {
      Accept: 'application/json',
      'X-API-KEY': ROUTER_KEY,
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {})
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  })
  if (!response.ok) throw new Error(`mc-router returned ${response.status} for ${pathname}`)
  return response
}

async function readRouterRoutes() {
  const response = await routerFetch('/routes')
  const body = await response.json()
  const current = new Map()
  for (const [address, value] of Object.entries(body || {})) {
    const backend =
      typeof value === 'string' ? value : typeof value?.backend === 'string' ? value.backend : ''
    if (backend) current.set(address, backend)
  }
  return current
}

async function addRoute(address, backend) {
  await routerFetch('/routes', {
    method: 'POST',
    body: JSON.stringify({ serverAddress: address, backend })
  })
}

async function deleteRoute(address) {
  await routerFetch(`/routes/${encodeURIComponent(address)}`, { method: 'DELETE' })
}

async function sendHeartbeat(busyPorts = []) {
  const response = await fetch(`${API_BASE}/v1/proxies/heartbeat`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      Authorization: `Bearer ${RELAY_SECRET}`,
      Accept: 'application/json',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ busyPorts }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  })
  if (!response.ok) throw new Error(`heartbeat returned ${response.status}`)
}

async function resolveForRelay(host) {
  try {
    const addresses = (await resolveHost(host)).slice(0, MAX_PUBLIC_ADDRESSES)
    dnsCache.set(host, { addresses, at: Date.now() })
    return addresses
  } catch (error) {
    // A transient resolver failure must not revoke a working route. Keep the
    // last public answer for five minutes; the next sync retries DNS.
    const cached = dnsCache.get(host)
    if (cached && Date.now() - cached.at < DNS_CACHE_TTL_MS) return cached.addresses
    throw error
  }
}

/**
 * Reconcile the tunnel user's authorized_keys with the hosted routes in the
 * feed. The file is rewritten atomically so sshd never reads a partial key,
 * and a fetched feed with no hosted routes intentionally clears stale keys.
 */
async function writeAtomic(path, content) {
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`
  try {
    await writeFile(temp, content, { mode: 0o600, flag: 'wx' })
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
}

async function syncAuthorizedKeys(tunnelKeys) {
  if (!TUNNEL_AUTH_KEYS) {
    if (tunnelKeys.length > 0) {
      throw new Error('POLARIS_TUNNEL_AUTH_KEYS is required when hosted routes exist')
    }
    return { changed: false, count: 0 }
  }
  const lines = [...tunnelKeys]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((route) => authorizedKeysLine(route, TUNNEL_GATEWAY_ADDRESS))
  const header = '# Managed by the Polaris relay from the Worker feed. Do not edit.\n'
  const content = `${header}${lines.map((line) => `${line}\n`).join('')}`

  // Publish the active set before the key that can bind a port. The reaper
  // then never sees an authorized listener that is not yet marked active.
  if (TUNNEL_ACTIVE_PORTS) {
    await mkdir(dirname(TUNNEL_ACTIVE_PORTS), { recursive: true, mode: 0o700 })
    const ports = [...tunnelKeys]
      .map((route) => route.remotePort)
      .sort((a, b) => a - b)
      .join('\n')
    await writeAtomic(TUNNEL_ACTIVE_PORTS, ports ? `${ports}\n` : '')
  }

  let current = ''
  try {
    current = await readFile(TUNNEL_AUTH_KEYS, 'utf8')
  } catch {
    // The first sync creates the file.
  }
  const changed = current !== content
  if (changed) {
    await mkdir(dirname(TUNNEL_AUTH_KEYS), { recursive: true, mode: 0o700 })
    await writeAtomic(TUNNEL_AUTH_KEYS, content)
  }

  return { changed, count: tunnelKeys.length }
}

function probePort(port) {
  return new Promise((resolve) => {
    let settled = false
    const socket = net.connect({ host: TUNNEL_GATEWAY_ADDRESS, port })
    const finish = (busy) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(busy)
    }
    socket.setTimeout(PORT_PROBE_TIMEOUT_MS, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

/**
 * Probe only ports that are not assigned to a current route. An assigned port
 * belongs to a live Minecraft server and must not receive idle probe sockets.
 */
export async function probeBusyPorts(exclude = new Set()) {
  const candidates = []
  for (let port = TUNNEL_PORT_MIN; port <= TUNNEL_PORT_MAX; port += 1) {
    if (!exclude.has(port)) candidates.push(port)
  }
  const busy = []
  let next = 0
  const worker = async () => {
    while (true) {
      const index = next
      next += 1
      if (index >= candidates.length) return
      const port = candidates[index]
      if (await probePort(port)) busy.push(port)
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(PORT_PROBE_CONCURRENCY, candidates.length) }, worker)
  )
  return busy.sort((a, b) => a - b)
}

export async function syncOnce() {
  const routes = await fetchRoutes()
  const { mappings, skipped, tunnelKeys } = await buildMappings(routes, resolveForRelay, {
    blockedAddresses: PUBLIC_ADDRESSES,
    allowIpv6: ALLOW_IPV6,
    tunnelGateway: TUNNEL_GATEWAY_ADDRESS,
    deadline: Date.now() + 10_000
  })

  // A non-empty feed that parses as entirely invalid indicates a version or
  // protocol problem, not a mass deletion request.
  if (
    routes.length > 0 &&
    Object.keys(mappings).length === 0 &&
    skipped.every((entry) => entry.reason === 'invalid')
  ) {
    throw new Error('route feed contained no valid routes')
  }

  // Install the tunnel keys before advertising new hosted backends. A key
  // write failure must not suppress removals: a deleted public name has to go
  // away even when the tunnel directory is broken. Continue the router sync,
  // skip hosted additions, then fail the cycle so the heartbeat stays stale.
  let keyError = null
  let keys = { changed: false, count: 0 }
  try {
    keys = await syncAuthorizedKeys(tunnelKeys)
  } catch (error) {
    keyError = error
    log(`tunnel key sync failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (keys.changed) log(`tunnel keys updated: ${keys.count}`)

  const current = await readRouterRoutes()

  // Keep a last-known backend only while the DNS cache that produced it is
  // still fresh. After five minutes without a successful lookup, fail closed.
  const routeByName = new Map(
    routes.map((route) => [String(route?.name ?? '').toLowerCase(), route])
  )
  const keep = new Set()
  for (const entry of skipped) {
    if (entry.reason !== 'dns' && entry.reason !== 'timeout') continue
    const route = routeByName.get(entry.name)
    const host = String(route?.host ?? '')
      .trim()
      .toLowerCase()
      .replace(/\.$/, '')
    const cached = host ? dnsCache.get(host) : undefined
    if (cached && Date.now() - cached.at < DNS_CACHE_TTL_MS) {
      keep.add(`${entry.name}.${PROXY_DOMAIN}`)
    }
  }
  const { additions, removals } = diffRoutes(mappings, current, keep)

  // Without keys, advertising a hosted backend would hand players a dead
  // address. Proxy backends have no such dependency and still apply.
  const hostedBackends = new Set(
    tunnelKeys.map((route) => `${TUNNEL_GATEWAY_ADDRESS}:${route.remotePort}`)
  )
  const applicableAdditions = keyError
    ? additions.filter((entry) => !hostedBackends.has(entry.backend))
    : additions

  // If a hosted name currently points at an old backend (port changed after a
  // key failure), take it offline rather than serving the wrong server.
  const staleHostedRemovals = keyError
    ? tunnelKeys
        .map((route) => `${route.name}.${PROXY_DOMAIN}`)
        .filter(
          (address) =>
            current.has(address) && current.get(address) !== mappings[address]
        )
    : []
  const allRemovals = [...new Set([...removals, ...staleHostedRemovals])]

  let updateErrors = 0
  for (const entry of applicableAdditions) {
    try {
      await addRoute(entry.address, entry.backend)
    } catch (error) {
      updateErrors += 1
      log(
        `could not add ${entry.address}: ${error instanceof Error ? error.message : String(error)}`
      )
    }
  }
  for (const address of allRemovals) {
    try {
      await deleteRoute(address)
    } catch (error) {
      updateErrors += 1
      log(`could not remove ${address}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (updateErrors > 0) throw new Error(`${updateErrors} route update(s) failed`)

  if (applicableAdditions.length || allRemovals.length) {
    log(`routes updated: +${applicableAdditions.length} -${allRemovals.length}`)
  }
  if (skipped.length > 0) {
    // Names only: a target address could be private and should not be logged.
    log(
      `skipped ${skipped.length} route${skipped.length === 1 ? '' : 's'}: ` +
        skipped.map((entry) => `${entry.name || '?'} (${entry.reason})`).join(', ')
    )
  }
  if (keyError) throw keyError
  const busyPorts = await probeBusyPorts(
    new Set(tunnelKeys.map((route) => route.remotePort))
  )
  return {
    added: applicableAdditions.length,
    removed: allRemovals.length,
    skipped,
    kept: keep.size,
    busyPorts
  }
}

async function main() {
  if (!RELAY_SECRET) {
    console.error('POLARIS_RELAY_SECRET is required')
    process.exit(1)
  }
  if (!ROUTER_KEY) {
    console.error('POLARIS_ROUTER_KEY is required')
    process.exit(1)
  }
  if (RELAY_SECRET.length < 32 || ROUTER_KEY.length < 32) {
    console.error('Both relay secrets must be at least 32 characters')
    process.exit(1)
  }
  if (parsedAddresses.invalid.length > 0) {
    console.error(
      'POLARIS_RELAY_PUBLIC_IPS must contain literal IPs; invalid: ' +
        parsedAddresses.invalid.join(', ')
    )
    process.exit(1)
  }
  if (PUBLIC_ADDRESSES.size === 0) {
    console.error('POLARIS_RELAY_PUBLIC_IPS is required for self-target protection')
    process.exit(1)
  }
  if (net.isIP(TUNNEL_GATEWAY_ADDRESS) !== 4) {
    console.error('POLARIS_TUNNEL_GATEWAY must be a literal IPv4 address')
    process.exit(1)
  }
  if (!/^https:\/\//.test(API_BASE) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(API_BASE)) {
    console.error('POLARIS_API must use HTTPS')
    process.exit(1)
  }
  log(`syncing ${API_BASE} to ${ROUTER_URL} every ${SYNC_INTERVAL_MS}ms`)
  while (!stopping) {
    try {
      const result = await syncOnce()
      // Only a relay that successfully read the feed and updated mc-router is
      // healthy enough to accept new addresses.
      await sendHeartbeat(result.busyPorts)
    } catch (error) {
      // Keep the router's current routes: a transient Worker or router failure
      // must not take every address offline. The next interval retries.
      log(`sync failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (!stopping) await delay(SYNC_INTERVAL_MS)
  }
  log('stopped')
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    stopping = true
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error)
    process.exit(1)
  })
}
