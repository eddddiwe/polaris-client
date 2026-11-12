import { afterEach, describe, expect, it, vi } from 'vitest'
// @ts-ignore The Worker is a plain ESM module, intentionally outside the app tsconfig.
import worker from '../website/api/worker.js'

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
const env = {
  FRIENDS: kv,
  CURRENT_VERSION: '0.4.2',
  MIN_VERSION: '0.4.2',
  TURNSTILE_SECRET: 'test-turnstile-secret'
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
    env?: Record<string, unknown>
  } = {}
): Promise<Response> {
  const headers: Record<string, string> = {
    'CF-Connecting-IP': options.ip ?? `203.0.113.${++ipCounter % 250}`
  }
  if (options.code) headers['X-Polaris-Code'] = options.code
  if (options.secret) headers['X-Polaris-Secret'] = options.secret
  if (options.origin) headers.Origin = options.origin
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
