import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
// @ts-ignore The Worker is a plain ESM module, intentionally outside the app tsconfig.
import worker, { ProxyRegistry } from '../website/api/worker.js'

class FakeKV {
  readonly values = new Map<string, string>()
  readonly puts: { key: string; options?: { expirationTtl?: number } }[] = []
  /** Toggle to exercise the per-key fallback used by local/older runtimes. */
  bulk = true
  bulkGets = 0

  async get(key: string | string[]): Promise<string | Map<string, string | null> | null> {
    if (Array.isArray(key)) {
      if (!this.bulk) return null
      this.bulkGets += 1
      return new Map(key.map((name) => [name, this.values.get(name) ?? null]))
    }
    return this.values.get(key) ?? null
  }

  async put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void> {
    this.puts.push({ key, options })
    this.values.set(key, value)
  }

  async delete(key: string): Promise<void> {
    this.values.delete(key)
  }

  async list(options: { prefix?: string; limit?: number }): Promise<{ keys: { name: string }[] }> {
    const prefix = options.prefix ?? ''
    return {
      keys: [...this.values.keys()]
        .filter((key) => key.startsWith(prefix))
        .slice(0, options.limit ?? 1000)
        .map((name) => ({ name }))
    }
  }
}

const kv = new FakeKV()
class FakeStorage {
  readonly values = new Map<string, unknown>()
  private queue: Promise<unknown> = Promise.resolve()

  async get(key: string | string[]): Promise<unknown> {
    if (Array.isArray(key)) {
      return new Map(key.map((name) => [name, this.values.get(name) ?? null]))
    }
    return this.values.get(key) ?? null
  }

  async put(key: string, value: unknown): Promise<void> {
    this.values.set(key, value)
  }

  async delete(key: string): Promise<void> {
    this.values.delete(key)
  }

  async list(options: { prefix?: string } = {}): Promise<Map<string, unknown>> {
    const prefix = options.prefix ?? ''
    return new Map(
      [...this.values.entries()].filter(([key]) => key.startsWith(prefix))
    )
  }

  /** Serialize transactions like a Durable Object's single-threaded storage. */
  transaction<T>(fn: (txn: FakeStorage) => Promise<T>): Promise<T> {
    const run = this.queue.then(() => fn(this))
    this.queue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }
}

const proxyStorage = new FakeStorage()
const proxyRegistry = new ProxyRegistry({ storage: proxyStorage } as unknown as never)
const proxyBinding = {
  idFromName: (name: string) => name,
  get: () => ({
    fetch: (input: string, init?: RequestInit) => proxyRegistry.fetch(new Request(input, init))
  })
}

const RELAY_SECRET = 'r'.repeat(43)
const env = {
  FRIENDS: kv,
  PROXY_REGISTRY: proxyBinding,
  CURRENT_VERSION: '0.4.2',
  MIN_VERSION: '0.4.2',
  TURNSTILE_SECRET: 'test-turnstile-secret',
  RELAY_SECRET
}
let ipCounter = 0

afterEach(() => {
  vi.unstubAllGlobals()
})

async function call(
  path: string,
  options: {
    method?: string
    code?: string
    secret?: string
    body?: unknown
    origin?: string
    ip?: string
    headers?: Record<string, string>
    env?: Record<string, unknown>
  } = {}
): Promise<Response> {
  const headers: Record<string, string> = {
    'CF-Connecting-IP': options.ip ?? `203.0.113.${++ipCounter % 250}`
  }
  if (options.code) headers['X-Polaris-Code'] = options.code
  if (options.secret) headers['X-Polaris-Secret'] = options.secret
  if (options.origin) headers.Origin = options.origin
  if (options.headers) Object.assign(headers, options.headers)
  if (options.body !== undefined) headers['Content-Type'] = 'application/json'
  const request = new Request(`https://polaris.test${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  })
  return await (worker as any).fetch(request, { ...env, ...options.env })
}

const ALICE = 'POLARIS-AAAA-AAAA'
const BOB = 'POLARIS-BBBB-BBBB'
const MALLORY = 'POLARIS-CCCC-CCCC'
const ALICE_SECRET = 'a'.repeat(43)
const BOB_SECRET = 'b'.repeat(43)
const MALLORY_SECRET = 'c'.repeat(43)
const ALICE_UUID = '11111111-1111-4111-8111-111111111111'
const BOB_UUID = '22222222-2222-4222-8222-222222222222'
const CAROL = 'POLARIS-DDDD-DDDD'
const CAROL_SECRET = 'd'.repeat(43)
const CAROL_UUID = '44444444-4444-4444-8444-444444444444'

async function register(code: string, secret: string, name: string, uuid: string): Promise<void> {
  const response = await call('/v1/friends/register', {
    method: 'POST',
    code,
    secret,
    body: { name, uuid }
  })
  expect(response.status).toBe(200)
}

describe('Polaris Worker auth', () => {
  it('binds a code to the first secret and rejects a takeover', async () => {
    await register(ALICE, ALICE_SECRET, 'Alice', ALICE_UUID)
    const takeover = await call('/v1/friends/register', {
      method: 'POST',
      code: ALICE,
      secret: MALLORY_SECRET,
      body: { name: 'Mallory', uuid: ALICE_UUID }
    })
    expect(takeover.status).toBe(403)

    const wrong = await call('/v1/friends/list', { code: ALICE, secret: MALLORY_SECRET })
    expect(wrong.status).toBe(401)
    const right = await call('/v1/friends/list', { code: ALICE, secret: ALICE_SECRET })
    expect(right.status).toBe(200)
    expect(await right.json()).toEqual({ friends: [] })
  })

  it('stores only the last authenticated IP for a profile', async () => {
    await register(ALICE, ALICE_SECRET, 'Alice', ALICE_UUID)
    const raw = kv.values.get(`ip:${ALICE}`)
    expect(raw).toBeTruthy()
    const record = JSON.parse(String(raw))
    expect(record.ip).toMatch(/^203\.0\.113\.\d+$/)
    expect(record.at).toBeGreaterThan(0)
    const write = [...kv.puts].reverse().find((entry) => entry.key === `ip:${ALICE}`)
    expect(write?.options?.expirationTtl).toBe(30 * 24 * 60 * 60)
  })

  it('does not grant browser CORS and never accepts a code in the query string', async () => {
    const preflight = await call('/v1/friends/list', { method: 'OPTIONS' })
    expect(preflight.headers.get('access-control-allow-origin')).toBeNull()

    const queryOnly = await call(`/v1/friends/list?code=${ALICE}`)
    expect(queryOnly.status).toBe(401)
  })

  it('requires both sides to accept a friend request', async () => {
    await register(BOB, BOB_SECRET, 'Bob', BOB_UUID)
    const request = await call('/v1/friends/request', {
      method: 'POST',
      code: ALICE,
      secret: ALICE_SECRET,
      body: { friendCode: BOB }
    })
    expect(request.status).toBe(200)

    const bobRequests = await (await call('/v1/friends/requests', {
      code: BOB,
      secret: BOB_SECRET
    })).json()
    expect(bobRequests.requests.map((entry: { code: string }) => entry.code)).toEqual([ALICE])

    const accept = await call('/v1/friends/respond', {
      method: 'POST',
      code: BOB,
      secret: BOB_SECRET,
      body: { friendCode: ALICE, action: 'accept' }
    })
    expect(accept.status).toBe(200)

    const aliceList = await (await call('/v1/friends/list', {
      code: ALICE,
      secret: ALICE_SECRET
    })).json()
    const bobList = await (await call('/v1/friends/list', {
      code: BOB,
      secret: BOB_SECRET
    })).json()
    expect(aliceList.friends.map((entry: { code: string }) => entry.code)).toEqual([BOB])
    expect(bobList.friends.map((entry: { code: string }) => entry.code)).toEqual([ALICE])
  })

  it('returns presence only for the caller’s friends and blocks spoofing', async () => {
    await register(MALLORY, MALLORY_SECRET, 'Mallory', '33333333-3333-4333-8333-333333333333')
    const post = await call('/v1/presence', {
      method: 'POST',
      code: ALICE,
      secret: ALICE_SECRET,
      body: { uuid: ALICE_UUID, name: 'Alice', server: 'play.example.org' }
    })
    expect(post.status).toBe(200)

    const spoof = await call('/v1/presence', {
      method: 'POST',
      code: MALLORY,
      secret: MALLORY_SECRET,
      body: { uuid: ALICE_UUID, name: 'Alice', server: 'evil.example.org' }
    })
    expect(spoof.status).toBe(200)

    const friendPresence = await (await call(
      `/v1/presence/friends?uuids=${ALICE_UUID}`,
      { code: BOB, secret: BOB_SECRET }
    )).json()
    expect(friendPresence.presence[ALICE_UUID]?.server).toBe('play.example.org')

    const strangerPresence = await (await call(
      `/v1/presence/friends?uuids=${BOB_UUID}`,
      { code: ALICE, secret: ALICE_SECRET }
    )).json()
    expect(strangerPresence.presence).toEqual({})
  })

  it('returns identical lists and presence with KV bulk reads and the per-key fallback', async () => {
    // Bulk reads only engage with two or more keys, so add a second friend for
    // this check and remove it again before the friendship-removal test.
    await register(CAROL, CAROL_SECRET, 'Carol', CAROL_UUID)
    await call('/v1/friends/request', {
      method: 'POST',
      code: ALICE,
      secret: ALICE_SECRET,
      body: { friendCode: CAROL }
    })
    await call('/v1/friends/respond', {
      method: 'POST',
      code: CAROL,
      secret: CAROL_SECRET,
      body: { friendCode: ALICE, action: 'accept' }
    })
    const presenceQuery = `uuids=${BOB_UUID},${CAROL_UUID}`
    try {
      const bulkCalls = kv.bulkGets
      const bulkList = await (await call('/v1/friends/list', { code: ALICE, secret: ALICE_SECRET })).json()
      const bulkPresence = await (await call(`/v1/presence/friends?${presenceQuery}`, {
        code: ALICE,
        secret: ALICE_SECRET
      })).json()
      expect(bulkList.friends.map((entry: { code: string }) => entry.code)).toEqual([BOB, CAROL])
      expect(kv.bulkGets).toBeGreaterThan(bulkCalls)

      kv.bulk = false
      const fallbackCalls = kv.bulkGets
      const pointList = await (await call('/v1/friends/list', { code: ALICE, secret: ALICE_SECRET })).json()
      const pointPresence = await (await call(`/v1/presence/friends?${presenceQuery}`, {
        code: ALICE,
        secret: ALICE_SECRET
      })).json()
      expect(pointList).toEqual(bulkList)
      expect(pointPresence).toEqual(bulkPresence)
      expect(kv.bulkGets).toBe(fallbackCalls)
    } finally {
      kv.bulk = true
      await call('/v1/friends/remove-mutual', {
        method: 'POST',
        code: ALICE,
        secret: ALICE_SECRET,
        body: { friendCode: CAROL }
      })
    }
  })

  it('does not serve the retired shard routes', async () => {
    const pending = await call('/v1/shards/pending', {
      code: ALICE,
      secret: ALICE_SECRET
    })
    expect(pending.status).toBe(404)

    const ack = await call('/v1/shards/ack', {
      method: 'POST',
      code: ALICE,
      secret: ALICE_SECRET,
      body: { ids: [] }
    })
    expect(ack.status).toBe(404)
  })

  it('removes a friendship from both lists when authenticated', async () => {
    const remove = await call('/v1/friends/remove-mutual', {
      method: 'POST',
      code: ALICE,
      secret: ALICE_SECRET,
      body: { friendCode: BOB }
    })
    expect(remove.status).toBe(200)
    const aliceList = await (await call('/v1/friends/list', {
      code: ALICE,
      secret: ALICE_SECRET
    })).json()
    const bobList = await (await call('/v1/friends/list', {
      code: BOB,
      secret: BOB_SECRET
    })).json()
    expect(aliceList.friends).toEqual([])
    expect(bobList.friends).toEqual([])
  })

  it('rejects unauthenticated presence reads and writes', async () => {
    const post = await call('/v1/presence', {
      method: 'POST',
      body: { uuid: ALICE_UUID, name: 'Alice', server: 'play.example.org' }
    })
    expect(post.status).toBe(401)
    const read = await call('/v1/presence?server=play.example.org')
    expect(read.status).toBe(401)
  })
})

describe('feedback endpoint', () => {
  it('rejects when Turnstile is not configured', async () => {
    const response = await call('/v1/feedback', {
      method: 'POST',
      body: { token: 'turnstile-token', message: 'A valid bug report message.' },
      env: { TURNSTILE_SECRET: '' }
    })
    expect(response.status).toBe(503)
    expect((await response.json()).ok).toBe(false)
  })

  it('returns a prefilled GitHub issue URL for a verified report', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          action: 'bug-report',
          hostname: 'polaris-client.pages.dev'
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    )
    vi.stubGlobal('fetch', fetchMock)

    const response = await call('/v1/feedback', {
      method: 'POST',
      origin: 'https://polaris-client.pages.dev',
      body: {
        token: 'turnstile-token',
        message: 'The launcher crashes when I open the mods tab.'
      }
    })

    expect(response.status).toBe(200)
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(
      'https://polaris-client.pages.dev'
    )
    const payload = await response.json()
    expect(payload.ok).toBe(true)
    expect(payload.url).toContain('https://github.com/eddddiwe/polaris-client/issues/new?')
    expect(payload.url).toContain('The%20launcher%20crashes')

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://challenges.cloudflare.com/turnstile/v0/siteverify')
    const form = new URLSearchParams(String(init.body))
    expect(form.get('secret')).toBe('test-turnstile-secret')
    expect(form.get('response')).toBe('turnstile-token')
    expect(form.get('message')).toBeNull()
  })

  it('rejects a token with the wrong action', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            success: true,
            action: 'other',
            hostname: 'polaris-client.pages.dev'
          }),
          { status: 200 }
        )
      )
    )
    const response = await call('/v1/feedback', {
      method: 'POST',
      body: { token: 'turnstile-token', message: 'A valid bug report message.' }
    })
    expect(response.status).toBe(403)
  })

  it('rejects a token from the wrong hostname', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            success: true,
            action: 'bug-report',
            hostname: 'evil.example'
          }),
          { status: 200 }
        )
      )
    )
    const response = await call('/v1/feedback', {
      method: 'POST',
      body: { token: 'turnstile-token', message: 'A valid bug report message.' }
    })
    expect(response.status).toBe(403)
  })

  it('rejects a too-short report', async () => {
    const response = await call('/v1/feedback', {
      method: 'POST',
      body: { token: 'turnstile-token', message: 'short' }
    })
    expect(response.status).toBe(400)
  })

  it('rejects missing and oversized tokens', async () => {
    const missing = await call('/v1/feedback', {
      method: 'POST',
      body: { message: 'A valid bug report message.' }
    })
    expect(missing.status).toBe(400)

    const oversized = await call('/v1/feedback', {
      method: 'POST',
      body: { token: 'x'.repeat(2049), message: 'A valid bug report message.' }
    })
    expect(oversized.status).toBe(400)
  })

  it('returns 405 with an Allow header for non-POST requests', async () => {
    const response = await call('/v1/feedback')
    expect(response.status).toBe(405)
    expect(response.headers.get('Allow')).toContain('POST')
  })

  it('does not crash on an unpaired surrogate or oversized body', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          action: 'bug-report',
          hostname: 'polaris-client.pages.dev'
        }),
        { status: 200 }
      )
    )
    vi.stubGlobal('fetch', fetchMock)

    const surrogate = await call('/v1/feedback', {
      method: 'POST',
      body: {
        token: 'turnstile-token',
        message: `${'a'.repeat(1999)}\uD83D${'b'}`
      }
    })
    expect(surrogate.status).toBe(200)
    const payload = await surrogate.json()
    expect(() => new URL(payload.url)).not.toThrow()

    const oversized = await call('/v1/feedback', {
      method: 'POST',
      body: { token: 'turnstile-token', message: 'a'.repeat(13000) }
    })
    expect(oversized.status).toBe(413)
  })

  it('keeps CORS headers on verification failures', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ success: false }), { status: 200 })
      )
    )
    const response = await call('/v1/feedback', {
      method: 'POST',
      origin: 'https://polaris-client.pages.dev',
      body: { token: 'turnstile-token', message: 'A valid bug report message.' }
    })
    expect(response.status).toBe(403)
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(
      'https://polaris-client.pages.dev'
    )
  })

  it('keeps the GitHub URL under the safe length boundary', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              success: true,
              action: 'bug-report',
              hostname: 'polaris-client.pages.dev'
            }),
            { status: 200 }
          )
        )
      )
    )
    const accepted = await call('/v1/feedback', {
      method: 'POST',
      body: { token: 'turnstile-token', message: '😀'.repeat(520) }
    })
    expect(accepted.status).toBe(200)

    const rejected = await call('/v1/feedback', {
      method: 'POST',
      body: { token: 'turnstile-token', message: '😀'.repeat(550) }
    })
    expect(rejected.status).toBe(400)
    expect((await rejected.json()).error).toMatch(/too long/i)
  })

  it('counts the minimum message length in characters, not UTF-16 units', async () => {
    const response = await call('/v1/feedback', {
      method: 'POST',
      body: { token: 'turnstile-token', message: '😀😀😀😀😀' }
    })
    expect(response.status).toBe(400)
  })

  it('rate-limits repeated feedback attempts from one IP', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              success: true,
              action: 'bug-report',
              hostname: 'polaris-client.pages.dev'
            }),
            { status: 200 }
          )
        )
      )
    )
    const ip = '198.51.100.42'
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await call('/v1/feedback', {
        method: 'POST',
        ip,
        body: { token: 'turnstile-token', message: 'A valid bug report message.' }
      })
      expect(response.status).toBe(200)
    }
    const limited = await call('/v1/feedback', {
      method: 'POST',
      ip,
      body: { token: 'turnstile-token', message: 'A valid bug report message.' }
    })
    expect(limited.status).toBe(429)
  })

  it('handles CORS preflight only for the site origin', async () => {
    const allowed = await call('/v1/feedback', {
      method: 'OPTIONS',
      origin: 'https://polaris-client.pages.dev'
    })
    expect(allowed.status).toBe(204)
    expect(allowed.headers.get('Access-Control-Allow-Origin')).toBe(
      'https://polaris-client.pages.dev'
    )

    const denied = await call('/v1/feedback', {
      method: 'OPTIONS',
      origin: 'https://evil.example'
    })
    expect(denied.status).toBe(204)
    expect(denied.headers.get('Access-Control-Allow-Origin')).toBeNull()
  })

  it('fails closed when siteverify is unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 503 })))
    const response = await call('/v1/feedback', {
      method: 'POST',
      body: { token: 'turnstile-token', message: 'A valid bug report message.' }
    })
    expect(response.status).toBe(503)
  })
})

const PROXY_USER = 'POLARIS-EEEE-EEEE'
const PROXY_SECRET = 'e'.repeat(43)
const PROXY_UUID = '55555555-5555-4555-8555-555555555555'
const OTHER_USER = 'POLARIS-FFFF-FFFF'
const OTHER_SECRET = 'f'.repeat(43)
const OTHER_UUID = '66666666-6666-4666-8666-666666666666'
const UNVERIFIED_USER = 'POLARIS-GGGG-GGGG'
const UNVERIFIED_SECRET = 'g'.repeat(43)
const UNVERIFIED_UUID = '77777777-7777-4777-8777-777777777777'
const VERIFY_USER = 'POLARIS-HHHH-HHHH'
const VERIFY_SECRET = 'h'.repeat(43)
const VERIFY_UUID = '88888888-8888-4888-8888-888888888888'
const HOSTED_KEY_A =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEL8Uket6u64L2nAWXWCGWNI/b0le3wxkxzIILEmDoDP'
const HOSTED_KEY_B =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKaE1C2kJO31P9D3WbqDvnBP7uLJmsXQiBejiJlgdRHH'
const HOSTED_KEY_C =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKmer3hZe5muLXnkdDsC5Eo28cugPY5tBoNGbRwnC4tV'
const HOSTED_KEY_D =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGkolr7bq2V7mdvvHwu6XulAJWhkaQlxsDsFPZOg7KH1'

/** Simulate the Worker writing `proxyUuid` after a live Mojang check. */
function markVerified(code: string, uuid: string): void {
  const raw = kv.values.get(`friend:${code}`)
  const info = raw ? JSON.parse(raw) : {}
  kv.values.set(
    `friend:${code}`,
    JSON.stringify({ ...info, proxyUuid: uuid, proxyVerifiedAt: Date.now() })
  )
}

let verifyPrivateKey: CryptoKey
let verifyPublicKey: string

async function signMinecraftToken(mcUuid: string): Promise<string> {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'test' })).toString('base64url')
  const payload = Buffer.from(
    JSON.stringify({
      iss: 'authentication',
      exp: Math.floor(Date.now() / 1000) + 3600,
      nbf: Math.floor(Date.now() / 1000) - 60,
      profiles: { mc: mcUuid },
      pfd: [{ type: 'mc', id: mcUuid, name: 'Verify User' }]
    })
  ).toString('base64url')
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    verifyPrivateKey,
    new TextEncoder().encode(`${header}.${payload}`)
  )
  return `${header}.${payload}.${Buffer.from(signature).toString('base64url')}`
}

function authKeysResponse(): Response {
  return new Response(JSON.stringify({ authenticationKeys: [{ publicKey: verifyPublicKey }] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  })
}

describe('Polaris Worker proxies', () => {
  beforeAll(async () => {
    const pair = (await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256'
      },
      true,
      ['sign', 'verify']
    )) as CryptoKeyPair
    verifyPrivateKey = pair.privateKey
    verifyPublicKey = Buffer.from(await crypto.subtle.exportKey('spki', pair.publicKey)).toString('base64')

    await register(PROXY_USER, PROXY_SECRET, 'Proxy User', PROXY_UUID)
    markVerified(PROXY_USER, PROXY_UUID)
    await register(OTHER_USER, OTHER_SECRET, 'Other User', OTHER_UUID)
    markVerified(OTHER_USER, OTHER_UUID)
    await register(UNVERIFIED_USER, UNVERIFIED_SECRET, 'Unverified User', UNVERIFIED_UUID)
    await register(VERIFY_USER, VERIFY_SECRET, 'Verify User', VERIFY_UUID)
  })

  beforeEach(() => {
    // Routes live in the Durable Object, not the friend KV. Reset them so one
    // test cannot affect the five-route limit or the relay snapshot.
    proxyStorage.values.clear()
    kv.values.delete('mc:authkeys')
    kv.values.delete('relay:heartbeat')
    kv.values.delete('relay:busyPorts')
    // A fresh relay heartbeat is what makes the feature "ready".
    proxyStorage.values.set('meta:relay', { at: Date.now(), busyPorts: [] })
  })

  it('requires account authentication to list or create', async () => {
    const list = await call('/v1/proxies')
    expect(list.status).toBe(401)
    const create = await call('/v1/proxies', {
      method: 'POST',
      body: { name: 'proxytest', host: 'play.example.com', port: 25565 }
    })
    expect(create.status).toBe(401)
  })

  it('requires a verified Minecraft profile, not just a friend code', async () => {
    const list = await call('/v1/proxies', {
      code: UNVERIFIED_USER,
      secret: UNVERIFIED_SECRET
    })
    expect(list.status).toBe(403)
    expect((await list.json()).error).toMatch(/verify your Minecraft/i)

    const create = await call('/v1/proxies', {
      method: 'POST',
      code: UNVERIFIED_USER,
      secret: UNVERIFIED_SECRET,
      body: { name: 'unverified', host: 'play.example.com', port: 25565 }
    })
    expect(create.status).toBe(403)
  })

  it('verifies a live Minecraft profile and preserves it on re-registration', async () => {
    const profileId = '99999999-9999-9999-9999-999999999999'
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(authKeysResponse()))

    const verified = await call('/v1/proxies/verify', {
      method: 'POST',
      code: VERIFY_USER,
      secret: VERIFY_SECRET,
      body: { token: await signMinecraftToken(profileId) }
    })
    expect(verified.status).toBe(200)
    expect(await verified.json()).toEqual({ verified: true, uuid: profileId })

    const stored = JSON.parse(kv.values.get(`friend:${VERIFY_USER}`) || '{}')
    expect(stored.proxyUuid).toBe(profileId)

    // Signing in again calls friends/register. It must not drop proxyUuid.
    await register(VERIFY_USER, VERIFY_SECRET, 'Verify User', VERIFY_UUID)
    const list = await call('/v1/proxies', { code: VERIFY_USER, secret: VERIFY_SECRET })
    expect(list.status).toBe(200)

    // The same account cannot silently switch to a different Minecraft UUID.
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(authKeysResponse()))
    const switched = await call('/v1/proxies/verify', {
      method: 'POST',
      code: VERIFY_USER,
      secret: VERIFY_SECRET,
      body: { token: await signMinecraftToken('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa') }
    })
    expect(switched.status).toBe(409)
  })

  it('rejects an invalid Minecraft token', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(authKeysResponse()))
    const response = await call('/v1/proxies/verify', {
      method: 'POST',
      code: UNVERIFIED_USER,
      secret: UNVERIFIED_SECRET,
      body: { token: 'expired-token' }
    })
    expect(response.status).toBe(401)
    expect((await response.json()).error).toMatch(/not valid/i)
  })

  it('rejects a malformed signature as a session error, not a server error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(authKeysResponse()))
    const valid = await signMinecraftToken('99999999-9999-9999-9999-999999999999')
    const malformed = `${valid.split('.').slice(0, 2).join('.')}.!!!`
    const response = await call('/v1/proxies/verify', {
      method: 'POST',
      code: UNVERIFIED_USER,
      secret: UNVERIFIED_SECRET,
      body: { token: malformed }
    })
    expect(response.status).toBe(401)
  })

  it('accepts the raw publickeys cache shape', async () => {
    kv.values.set(
      'mc:authkeys',
      JSON.stringify({ authenticationKeys: [{ publicKey: verifyPublicKey }] })
    )
    const response = await call('/v1/proxies/verify', {
      method: 'POST',
      code: VERIFY_USER,
      secret: VERIFY_SECRET,
      body: { token: await signMinecraftToken('99999999-9999-9999-9999-999999999999') }
    })
    expect(response.status).toBe(200)
  })

  it('reports unusable cached keys as an outage, not a bad session', async () => {
    kv.values.set('mc:authkeys', JSON.stringify([123]))
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 403 })))
    const response = await call('/v1/proxies/verify', {
      method: 'POST',
      code: UNVERIFIED_USER,
      secret: UNVERIFIED_SECRET,
      body: { token: 'anything' }
    })
    expect(response.status).toBe(503)
    expect((await response.json()).error).toMatch(/unavailable/i)
  })

  it('does not report a key-service outage as an invalid session', async () => {
    kv.values.delete('mc:authkeys')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 500 })))
    const response = await call('/v1/proxies/verify', {
      method: 'POST',
      code: UNVERIFIED_USER,
      secret: UNVERIFIED_SECRET,
      body: { token: 'valid-token' }
    })
    expect(response.status).toBe(503)
    expect((await response.json()).error).toMatch(/unavailable/i)
  })

  it('creates, lists, isolates and deletes a route', async () => {
    const created = await call('/v1/proxies', {
      method: 'POST',
      code: PROXY_USER,
      secret: PROXY_SECRET,
      body: { name: 'ProxyTest.embermc.site', host: 'Play.Example.com', port: 25565 }
    })
    expect(created.status).toBe(201)
    const createdBody = await created.json()
    expect(createdBody.route).toEqual({
      name: 'proxytest',
      address: 'proxytest.embermc.site',
      host: 'play.example.com',
      port: 25565,
      createdAt: expect.any(Number)
    })

    const mine = await call('/v1/proxies', { code: PROXY_USER, secret: PROXY_SECRET })
    expect(mine.status).toBe(200)
    const mineBody = await mine.json()
    expect(mineBody.routes).toHaveLength(1)
    expect(mineBody.relayReady).toBe(true)

    // Another account cannot see or delete it, and the delete endpoint does not
    // reveal that the name exists.
    const theirs = await call('/v1/proxies', { code: OTHER_USER, secret: OTHER_SECRET })
    expect((await theirs.json()).routes).toEqual([])
    const denied = await call('/v1/proxies/proxytest', {
      method: 'DELETE',
      code: OTHER_USER,
      secret: OTHER_SECRET
    })
    expect(denied.status).toBe(404)

    const duplicate = await call('/v1/proxies', {
      method: 'POST',
      code: OTHER_USER,
      secret: OTHER_SECRET,
      body: { name: 'proxytest', host: 'other.example.com', port: 25565 }
    })
    expect(duplicate.status).toBe(409)

    const removed = await call('/v1/proxies/proxytest', {
      method: 'DELETE',
      code: PROXY_USER,
      secret: PROXY_SECRET
    })
    expect(removed.status).toBe(200)
    const after = await call('/v1/proxies', { code: PROXY_USER, secret: PROXY_SECRET })
    expect((await after.json()).routes).toEqual([])
  })

  it('creates hosted routes with allocated tunnel ports and relay keys', async () => {
    const first = await call('/v1/proxies', {
      method: 'POST',
      code: PROXY_USER,
      secret: PROXY_SECRET,
      body: { name: 'HostOne', kind: 'hosted', publicKey: HOSTED_KEY_A, host: '10.0.0.5', port: 22 }
    })
    expect(first.status).toBe(201)
    expect((await first.json()).route).toEqual({
      name: 'hostone',
      address: 'hostone.embermc.site',
      kind: 'hosted',
      remotePort: 30000,
      createdAt: expect.any(Number)
    })

    const second = await call('/v1/proxies', {
      method: 'POST',
      code: PROXY_USER,
      secret: PROXY_SECRET,
      body: { name: 'hosttwo', kind: 'hosted', publicKey: HOSTED_KEY_B }
    })
    expect(second.status).toBe(201)
    expect((await second.json()).route.remotePort).toBe(30001)

    const list = await call('/v1/proxies', { code: PROXY_USER, secret: PROXY_SECRET })
    const listBody = await list.json()
    expect(listBody.routes).toEqual([
      {
        name: 'hostone',
        address: 'hostone.embermc.site',
        kind: 'hosted',
        remotePort: 30000,
        createdAt: expect.any(Number)
      },
      {
        name: 'hosttwo',
        address: 'hosttwo.embermc.site',
        kind: 'hosted',
        remotePort: 30001,
        createdAt: expect.any(Number)
      }
    ])

    // The account view never includes the tunnel key; the relay feed does.
    expect(JSON.stringify(listBody)).not.toContain('ssh-ed25519')
    const feed = await call('/v1/proxies/relay', {
      headers: { Authorization: `Bearer ${RELAY_SECRET}` }
    })
    const feedBody = await feed.json()
    expect(feedBody.routes).toEqual([
      {
        name: 'hostone',
        address: 'hostone.embermc.site',
        kind: 'hosted',
        remotePort: 30000,
        publicKey: HOSTED_KEY_A,
        createdAt: expect.any(Number)
      },
      {
        name: 'hosttwo',
        address: 'hosttwo.embermc.site',
        kind: 'hosted',
        remotePort: 30001,
        publicKey: HOSTED_KEY_B,
        createdAt: expect.any(Number)
      }
    ])
  })

  it('rejects malformed, reused and over-limit hosted routes', async () => {
    const invalid = await call('/v1/proxies', {
      method: 'POST',
      code: PROXY_USER,
      secret: PROXY_SECRET,
      body: { name: 'badkey', kind: 'hosted', publicKey: 'ssh-rsa AAAAB3NzaC1yc2E=' }
    })
    expect(invalid.status).toBe(400)

    const first = await call('/v1/proxies', {
      method: 'POST',
      code: PROXY_USER,
      secret: PROXY_SECRET,
      body: { name: 'hostone', kind: 'hosted', publicKey: HOSTED_KEY_A }
    })
    expect(first.status).toBe(201)

    const reused = await call('/v1/proxies', {
      method: 'POST',
      code: PROXY_USER,
      secret: PROXY_SECRET,
      body: { name: 'hosttwo', kind: 'hosted', publicKey: HOSTED_KEY_A }
    })
    expect(reused.status).toBe(409)
    expect((await reused.json()).error).toMatch(/key is already/i)

    for (const [name, publicKey] of [
      ['hosttwo', HOSTED_KEY_B],
      ['hostthree', HOSTED_KEY_C]
    ]) {
      const created = await call('/v1/proxies', {
        method: 'POST',
        code: PROXY_USER,
        secret: PROXY_SECRET,
        body: { name, kind: 'hosted', publicKey }
      })
      expect(created.status, name).toBe(201)
    }

    const fourth = await call('/v1/proxies', {
      method: 'POST',
      code: PROXY_USER,
      secret: PROXY_SECRET,
      body: { name: 'hostfour', kind: 'hosted', publicKey: HOSTED_KEY_D }
    })
    expect(fourth.status).toBe(409)
    expect((await fourth.json()).error).toMatch(/up to 3/i)
  })

  it('quarantines a hosted tunnel port after deletion', async () => {
    const first = await call('/v1/proxies', {
      method: 'POST',
      code: PROXY_USER,
      secret: PROXY_SECRET,
      body: { name: 'hostone', kind: 'hosted', publicKey: HOSTED_KEY_A }
    })
    expect((await first.json()).route.remotePort).toBe(30000)

    const removed = await call('/v1/proxies/hostone', {
      method: 'DELETE',
      code: PROXY_USER,
      secret: PROXY_SECRET
    })
    expect(removed.status).toBe(200)

    const recreated = await call('/v1/proxies', {
      method: 'POST',
      code: PROXY_USER,
      secret: PROXY_SECRET,
      body: { name: 'hostnew', kind: 'hosted', publicKey: HOSTED_KEY_B }
    })
    expect((await recreated.json()).route.remotePort).toBe(30001)
  })

  it('skips a port the relay still reports as listening', async () => {
    proxyStorage.values.set('meta:relay', {
      at: Date.now(),
      busyPorts: [30000, 30001]
    })
    const created = await call('/v1/proxies', {
      method: 'POST',
      code: PROXY_USER,
      secret: PROXY_SECRET,
      body: { name: 'hostone', kind: 'hosted', publicKey: HOSTED_KEY_A }
    })
    expect(created.status).toBe(201)
    expect((await created.json()).route.remotePort).toBe(30002)
  })

  it('reports relayReady false and refuses creates without a relay secret', async () => {
    const response = await call('/v1/proxies', {
      code: PROXY_USER,
      secret: PROXY_SECRET,
      env: { RELAY_SECRET: '' }
    })
    expect(response.status).toBe(200)
    expect((await response.json()).relayReady).toBe(false)

    const create = await call('/v1/proxies', {
      method: 'POST',
      code: PROXY_USER,
      secret: PROXY_SECRET,
      env: { RELAY_SECRET: '' },
      body: { name: 'norelay', host: 'play.example.com', port: 25565 }
    })
    expect(create.status).toBe(503)
    expect((await create.json()).error).toMatch(/not online/i)
  })

  it('reports relayReady false when the heartbeat is stale', async () => {
    proxyStorage.values.set('meta:relay', { at: Date.now() - 120_000, busyPorts: [] })
    const response = await call('/v1/proxies', {
      code: PROXY_USER,
      secret: PROXY_SECRET
    })
    expect(response.status).toBe(200)
    expect((await response.json()).relayReady).toBe(false)

    const create = await call('/v1/proxies', {
      method: 'POST',
      code: PROXY_USER,
      secret: PROXY_SECRET,
      body: { name: 'staleheartbeat', host: 'play.example.com', port: 25565 }
    })
    expect(create.status).toBe(503)
  })

  it('accepts a relay heartbeat only with the relay secret', async () => {
    const missing = await call('/v1/proxies/heartbeat', { method: 'POST' })
    expect(missing.status).toBe(401)
    const wrong = await call('/v1/proxies/heartbeat', {
      method: 'POST',
      headers: { Authorization: `Bearer ${'w'.repeat(43)}` }
    })
    expect(wrong.status).toBe(401)
    const accepted = await call('/v1/proxies/heartbeat', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RELAY_SECRET}` },
      body: { busyPorts: [30000, 99999, 'x', 30000] }
    })
    expect(accepted.status).toBe(200)
    expect(proxyStorage.values.get('meta:relay')).toMatchObject({ busyPorts: [30000] })
    expect(kv.puts.some((entry) => entry.key.startsWith('relay:'))).toBe(false)
  })

  it('serializes concurrent claims so a name has exactly one owner', async () => {
    const [first, second] = await Promise.all([
      call('/v1/proxies', {
        method: 'POST',
        code: PROXY_USER,
        secret: PROXY_SECRET,
        body: { name: 'raceclaim', host: 'play.example.com', port: 25565 }
      }),
      call('/v1/proxies', {
        method: 'POST',
        code: OTHER_USER,
        secret: OTHER_SECRET,
        body: { name: 'raceclaim', host: 'other.example.com', port: 25565 }
      })
    ])
    expect([first.status, second.status].sort()).toEqual([201, 409])
  })

  it('rejects reserved names, private targets, bad ports and punycode', async () => {
    const cases = [
      { name: 'admin', host: 'play.example.com', port: 25565, message: /reserved/i },
      { name: 'my--server', host: 'play.example.com', port: 25565, message: /Invalid/i },
      { name: 'xn--server', host: 'play.example.com', port: 25565, message: /Invalid/i },
      { name: 'proxytest', host: '10.0.0.1', port: 25565, message: /Private/i },
      { name: 'proxytest', host: 'localhost', port: 25565, message: /localhost/i },
      { name: 'proxytest', host: 'play.example.com', port: 80, message: /above 1023/i },
      { name: 'proxytest', host: 'play.example.com:25565', port: 25565, message: /without a port/i },
      { name: 'proxytest', host: '999.1.1.1', port: 25565, message: /valid IPv4/i },
      { name: 'proxytest', host: '192.168.1.256', port: 25565, message: /valid IPv4/i }
    ]
    for (const testCase of cases) {
      const response = await call('/v1/proxies', {
        method: 'POST',
        code: PROXY_USER,
        secret: PROXY_SECRET,
        body: { name: testCase.name, host: testCase.host, port: testCase.port }
      })
      expect(response.status, testCase.host).toBe(400)
      expect((await response.json()).error).toMatch(testCase.message)
    }
  })

  it('enforces the five-route account limit', async () => {
    for (let index = 1; index <= 5; index += 1) {
      const response = await call('/v1/proxies', {
        method: 'POST',
        code: PROXY_USER,
        secret: PROXY_SECRET,
        body: { name: `limit${index}`, host: 'play.example.com', port: 25565 }
      })
      expect(response.status).toBe(201)
    }
    const over = await call('/v1/proxies', {
      method: 'POST',
      code: PROXY_USER,
      secret: PROXY_SECRET,
      body: { name: 'limit6', host: 'play.example.com', port: 25565 }
    })
    expect(over.status).toBe(409)
    expect((await over.json()).error).toMatch(/up to 5/i)

    const list = await call('/v1/proxies', { code: PROXY_USER, secret: PROXY_SECRET })
    for (const route of (await list.json()).routes) {
      await call(`/v1/proxies/${route.name}`, {
        method: 'DELETE',
        code: PROXY_USER,
        secret: PROXY_SECRET
      })
    }
  })

  it('feeds the relay only with a server secret and omits owners', async () => {
    const created = await call('/v1/proxies', {
      method: 'POST',
      code: PROXY_USER,
      secret: PROXY_SECRET,
      body: { name: 'relaytest', host: 'play.example.com', port: 25565 }
    })
    expect(created.status).toBe(201)

    const missing = await call('/v1/proxies/relay')
    expect(missing.status).toBe(401)
    const wrong = await call('/v1/proxies/relay', {
      headers: { Authorization: `Bearer ${'w'.repeat(43)}` }
    })
    expect(wrong.status).toBe(401)

    const request = new Request('https://polaris.test/v1/proxies/relay', {
      headers: { Authorization: `Bearer ${RELAY_SECRET}` }
    })
    const response = await (worker as any).fetch(request, env)
    expect(response.status).toBe(200)
    const body = await response.json()
    const route = body.routes.find((entry: { name: string }) => entry.name === 'relaytest')
    expect(route).toEqual({
      name: 'relaytest',
      address: 'relaytest.embermc.site',
      host: 'play.example.com',
      port: 25565,
      createdAt: expect.any(Number)
    })
    expect(route.owner).toBeUndefined()

    await call('/v1/proxies/relaytest', {
      method: 'DELETE',
      code: PROXY_USER,
      secret: PROXY_SECRET
    })
  })
})
