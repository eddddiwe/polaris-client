import type { CreateProxyInput, ProxyList, ProxyRoute } from '../shared/types'
import { normalizeProxyName, proxyAddress, validateProxyInput } from '../shared/proxy'

const WORKER_BASE = 'https://polaris-api.joykelows17.workers.dev'
const REQUEST_TIMEOUT_MS = 10_000
const FRIEND_CODE_RE = /^POLARIS-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/
const HOSTED_KEY_RE = /^ssh-ed25519 [A-Za-z0-9+/]{68}$/

export interface ProxyAuth {
  code: string
  secret: string
  /** Minecraft access token, used only for the one-time ownership check. */
  token?: string
}

interface RouteEnvelope {
  route?: unknown
}

interface ListEnvelope {
  routes?: unknown
  relayReady?: unknown
}

async function readError(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown }
    if (typeof body.error === 'string' && body.error.trim()) return body.error.trim()
  } catch {
    // Fall through to a status-based message.
  }
  return `Proxy service returned ${response.status}.`
}

function parseRoute(value: unknown): ProxyRoute | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as {
    name?: unknown
    kind?: unknown
    host?: unknown
    port?: unknown
    remotePort?: unknown
    createdAt?: unknown
  }
  const name = normalizeProxyName(String(raw.name ?? ''))
  if (!name) return null
  const createdAt = Number(raw.createdAt) || 0
  if (raw.kind === 'hosted') {
    const remotePort = Number(raw.remotePort)
    if (!Number.isInteger(remotePort) || remotePort < 30000 || remotePort > 30099) return null
    return {
      name,
      // Never trust a server-supplied address: the public suffix is fixed here.
      address: proxyAddress(name),
      kind: 'hosted',
      remotePort,
      createdAt
    }
  }
  const host = String(raw.host ?? '').trim().toLowerCase()
  const port = Number(raw.port)
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null
  return {
    name,
    address: proxyAddress(name),
    host,
    port,
    createdAt
  }
}

export class ProxyService {
  /** Codes whose Minecraft identity this process has already verified. */
  private readonly verified = new Set<string>()
  /** Coalesce concurrent verification attempts for the same account. */
  private readonly verification = new Map<string, Promise<void>>()

  private headers(auth: ProxyAuth): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      'X-Polaris-Code': auth.code,
      'X-Polaris-Secret': auth.secret
    }
  }

  private assertAuth(auth: ProxyAuth): void {
    if (!FRIEND_CODE_RE.test(auth.code) || !auth.secret) {
      throw new Error('Sign in with a Microsoft account to manage server proxies.')
    }
  }

  /**
   * Bind the friend code to a server-verified Minecraft profile. The token is
   * sent only to Polaris over HTTPS and is never stored. This is deliberately
   * lazy: an already-verified account can list and delete routes even after
   * its short-lived Minecraft token expires or Mojang is unavailable.
   */
  private async verify(auth: ProxyAuth): Promise<void> {
    if (this.verified.has(auth.code)) return
    const existing = this.verification.get(auth.code)
    if (existing) return existing
    const run = (async (): Promise<void> => {
      if (!auth.token) {
        throw new Error('Sign in again so Polaris can verify your Minecraft account.')
      }
      const response = await fetch(`${WORKER_BASE}/v1/proxies/verify`, {
        method: 'POST',
        redirect: 'error',
        headers: this.headers(auth),
        body: JSON.stringify({ token: auth.token }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      })
      if (!response.ok) throw new Error(await readError(response))
      const data = (await response.json()) as { verified?: unknown }
      if (data.verified !== true) {
        throw new Error('Polaris could not verify this Minecraft account.')
      }
      this.verified.add(auth.code)
    })().finally(() => {
      this.verification.delete(auth.code)
    })
    this.verification.set(auth.code, run)
    return run
  }

  /**
   * The Worker answers 403 only when this account has no verified Minecraft
   * UUID. Verify once and retry; a verified account never pays the token cost.
   */
  private async withVerification(
    auth: ProxyAuth,
    request: () => Promise<Response>
  ): Promise<Response> {
    let response = await request()
    if (response.status !== 403) return response
    // The Worker may have lost the binding since this process cached it.
    this.verified.delete(auth.code)
    await this.verify(auth)
    response = await request()
    return response
  }

  async list(auth: ProxyAuth): Promise<ProxyList> {
    this.assertAuth(auth)
    const response = await this.withVerification(auth, () =>
      fetch(`${WORKER_BASE}/v1/proxies`, {
        redirect: 'error',
        headers: this.headers(auth),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      })
    )
    if (!response.ok) {
      if (response.status === 401) {
        throw new Error('Polaris could not authenticate this account. Sign in again.')
      }
      throw new Error(await readError(response))
    }
    const data = (await response.json()) as ListEnvelope
    const routes = Array.isArray(data.routes)
      ? data.routes
          .map(parseRoute)
          .filter((route): route is ProxyRoute => route !== null)
          .sort((a, b) => a.name.localeCompare(b.name))
      : []
    return { routes, relayReady: data.relayReady === true }
  }

  async create(auth: ProxyAuth, input: CreateProxyInput): Promise<ProxyRoute> {
    this.assertAuth(auth)
    const validation = validateProxyInput(input)
    if (validation) throw new Error(validation)
    const response = await this.withVerification(auth, () =>
      fetch(`${WORKER_BASE}/v1/proxies`, {
        method: 'POST',
        redirect: 'error',
        headers: this.headers(auth),
        body: JSON.stringify({
          name: normalizeProxyName(input.name),
          host: input.host.trim().toLowerCase(),
          port: input.port
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      })
    )
    if (!response.ok) throw new Error(await readError(response))
    const data = (await response.json()) as RouteEnvelope
    const route = parseRoute(data.route)
    if (!route) throw new Error('The proxy service returned an invalid route.')
    return route
  }

  /**
   * Claim a hosted address. The Worker allocates the tunnel port; the launcher
   * never chooses one, so two accounts cannot collide.
   */
  async createHosted(auth: ProxyAuth, name: string, publicKey: string): Promise<ProxyRoute> {
    this.assertAuth(auth)
    const normalized = normalizeProxyName(name)
    if (!normalized) throw new Error('Choose a subdomain for the server.')
    const key = String(publicKey || '').trim()
    if (!HOSTED_KEY_RE.test(key)) throw new Error('The tunnel key is not a valid ed25519 public key.')
    const response = await this.withVerification(auth, () =>
      fetch(`${WORKER_BASE}/v1/proxies`, {
        method: 'POST',
        redirect: 'error',
        headers: this.headers(auth),
        body: JSON.stringify({ name: normalized, kind: 'hosted', publicKey: key }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      })
    )
    if (!response.ok) throw new Error(await readError(response))
    const data = (await response.json()) as RouteEnvelope
    const route = parseRoute(data.route)
    if (!route || route.kind !== 'hosted') {
      throw new Error('The proxy service returned an invalid hosted route.')
    }
    return route
  }

  /** Delete a route. `deleted` is false when the Worker reports 404. */
  async remove(auth: ProxyAuth, name: string): Promise<{ deleted: boolean }> {
    this.assertAuth(auth)
    const normalized = normalizeProxyName(name)
    if (!normalized) throw new Error('Choose a proxy to delete.')
    const response = await this.withVerification(auth, () =>
      fetch(`${WORKER_BASE}/v1/proxies/${encodeURIComponent(normalized)}`, {
        method: 'DELETE',
        redirect: 'error',
        headers: this.headers(auth),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      })
    )
    // Deleting an already-removed route is a successful no-op.
    if (response.status === 404) return { deleted: false }
    if (!response.ok) throw new Error(await readError(response))
    return { deleted: true }
  }
}
