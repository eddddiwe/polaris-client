import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProxyService, type ProxyAuth } from '../src/core/proxies'

const auth: ProxyAuth = {
  code: 'POLARIS-AAAA-AAAA',
  secret: 'a'.repeat(43),
  token: 'minecraft-access-token'
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

function verification(): Response {
  return jsonResponse({ verified: true, uuid: '11111111-1111-4111-8111-111111111111' })
}

function verifyRequired(): Response {
  return jsonResponse({ error: 'Verify your Minecraft account before creating proxy addresses.' }, 403)
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('ProxyService.list', () => {
  it('normalizes routes and ignores malformed entries', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        relayReady: true,
        routes: [
          { name: 'beta', host: 'Play.Beta.Example', port: 25565, createdAt: 2 },
          { name: 'alpha', address: 'evil.example', host: 'alpha.example', port: 25566, createdAt: 1 },
          { name: '', host: 'broken.example', port: 25565 },
          { name: 'badport', host: 'bad.example', port: 70000 }
        ]
      })
    )
    vi.stubGlobal('fetch', fetchMock)

    const result = await new ProxyService().list(auth)

    expect(fetchMock).toHaveBeenCalledWith(
      'https://polaris-api.joykelows17.workers.dev/v1/proxies',
      expect.objectContaining({
        headers: expect.objectContaining({
          'X-Polaris-Code': auth.code,
          'X-Polaris-Secret': auth.secret
        })
      })
    )
    expect(result.relayReady).toBe(true)
    expect(result.routes).toEqual([
      {
        name: 'alpha',
        address: 'alpha.embermc.site',
        host: 'alpha.example',
        port: 25566,
        createdAt: 1
      },
      {
        name: 'beta',
        address: 'beta.embermc.site',
        host: 'play.beta.example',
        port: 25565,
        createdAt: 2
      }
    ])
  })

  it('reports a missing relay as not ready', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ routes: [] })))
    const result = await new ProxyService().list(auth)
    expect(result.relayReady).toBe(false)
  })

  it('surfaces a re-authentication error for a 401', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ error: 'nope' }, 401)))
    await expect(new ProxyService().list(auth)).rejects.toThrow(/authenticate/i)
  })

  it('uses the Worker error message for other failures', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(jsonResponse({ error: 'Proxy service is not configured' }, 503))
    )
    await expect(new ProxyService().list(auth)).rejects.toThrow('Proxy service is not configured')
  })

  it('verifies only after a 403 and retries the list', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(verifyRequired())
      .mockResolvedValueOnce(verification())
      .mockResolvedValueOnce(jsonResponse({ routes: [], relayReady: true }))
    vi.stubGlobal('fetch', fetchMock)

    const result = await new ProxyService().list(auth)

    expect(result.routes).toEqual([])
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(fetchMock.mock.calls[1]?.[0]).toContain('/v1/proxies/verify')
  })

  it('does not verify again after a successful verification', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(verifyRequired())
      .mockResolvedValueOnce(verification())
      .mockResolvedValueOnce(jsonResponse({ routes: [], relayReady: true }))
      .mockResolvedValueOnce(jsonResponse({ routes: [], relayReady: true }))
    vi.stubGlobal('fetch', fetchMock)
    const service = new ProxyService()
    await service.list(auth)
    await service.list(auth)
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('lets an already-verified account list without a token', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ routes: [], relayReady: true }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(new ProxyService().list({ ...auth, token: undefined })).resolves.toEqual({
      routes: [],
      relayReady: true
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('fails closed when verification needs a missing or invalid token', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(verifyRequired())
    vi.stubGlobal('fetch', fetchMock)
    await expect(new ProxyService().list({ ...auth, token: undefined })).rejects.toThrow(
      /Sign in again/i
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(verifyRequired())
        .mockResolvedValueOnce(jsonResponse({ error: 'Minecraft session expired' }, 401))
    )
    await expect(new ProxyService().list(auth)).rejects.toThrow('Minecraft session expired')
  })
})

describe('ProxyService.create', () => {
  it('validates locally and sends a normalized payload', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse(
        {
          route: {
            name: 'my-server',
            address: 'ignored.example',
            host: 'play.example.com',
            port: 25565,
            createdAt: 42
          }
        },
        201
      )
    )
    vi.stubGlobal('fetch', fetchMock)

    const route = await new ProxyService().create(auth, {
      name: ' My-Server.embermc.site ',
      host: 'Play.Example.com',
      port: 25565
    })

    expect(route.address).toBe('my-server.embermc.site')
    const request = fetchMock.mock.calls[0]?.[1] as RequestInit
    expect(JSON.parse(String(request.body))).toEqual({
      name: 'my-server',
      host: 'play.example.com',
      port: 25565
    })
  })

  it('does not call the Worker for a private target', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    await expect(
      new ProxyService().create(auth, { name: 'myserver', host: '10.0.0.1', port: 25565 })
    ).rejects.toThrow(/Private/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects an invalid route returned by the service', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ route: { name: '' } }, 201)))
    await expect(
      new ProxyService().create(auth, { name: 'myserver', host: 'play.example.com', port: 25565 })
    ).rejects.toThrow(/invalid route/i)
  })

  it('verifies once and retries a create for an unverified account', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(verifyRequired())
      .mockResolvedValueOnce(verification())
      .mockResolvedValueOnce(
        jsonResponse(
          {
            route: {
              name: 'myserver',
              address: 'myserver.embermc.site',
              host: 'play.example.com',
              port: 25565,
              createdAt: 1
            }
          },
          201
        )
      )
    vi.stubGlobal('fetch', fetchMock)
    const route = await new ProxyService().create(auth, {
      name: 'myserver',
      host: 'play.example.com',
      port: 25565
    })
    expect(route.name).toBe('myserver')
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })
})

describe('ProxyService.remove', () => {
  it('treats a missing route as already deleted', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ error: 'missing' }, 404)))
    await expect(new ProxyService().remove(auth, ' MyServer ')).resolves.toEqual({ deleted: false })
  })

  it('reports a confirmed delete', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ ok: true }, 200)))
    await expect(new ProxyService().remove(auth, 'myserver')).resolves.toEqual({ deleted: true })
  })

  it('throws when the Worker rejects the delete', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(jsonResponse({ error: 'Proxy registry is unavailable' }, 502))
    )
    await expect(new ProxyService().remove(auth, 'myserver')).rejects.toThrow(
      'Proxy registry is unavailable'
    )
  })
})
