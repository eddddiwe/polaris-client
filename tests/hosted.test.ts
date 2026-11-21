import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HostedStore, findFreePort, hostedOwnedBy } from '../src/core/hosted'
import { TunnelService, isFatalSshError } from '../src/core/tunnel'
import { Logger } from '../src/core/logger'

const roots: string[] = []

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'polaris-hosted-'))
  roots.push(root)
  return root
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('HostedStore', () => {
  it('persists, updates and removes a hosted route', async () => {
    const file = join(await tempRoot(), 'hosted.json')
    const store = new HostedStore(file)
    expect(await store.list()).toEqual([])

    await store.add({
      name: 'leo',
      instanceId: 'instance-1',
      localPort: 25565,
      remotePort: 30000,
      ownerCode: 'POLARIS-AAAA-AAAA',
      createdAt: 1
    })
    expect(await store.get('leo')).toMatchObject({ name: 'leo', remotePort: 30000 })

    await store.update('leo', { remotePort: 30001, localPort: 25566 })
    expect(await store.get('leo')).toMatchObject({ remotePort: 30001, localPort: 25566 })

    // Re-adding the same route replaces rather than duplicates it.
    await store.add({
      name: 'leo',
      instanceId: 'instance-1',
      localPort: 25566,
      remotePort: 30001,
      ownerCode: 'POLARIS-AAAA-AAAA',
      createdAt: 1
    })
    expect(await store.list()).toHaveLength(1)

    await store.remove('leo')
    expect(await store.get('leo')).toBeNull()
  })

  it('ignores malformed records instead of failing every hosted status', async () => {
    const root = await tempRoot()
    const file = join(root, 'hosted.json')
    await import('node:fs/promises').then(({ writeFile }) =>
      writeFile(file, JSON.stringify([{ name: 'ok' }, null, { name: 'bad', localPort: 'x' }]))
    )
    const store = new HostedStore(file)
    expect(await store.list()).toEqual([])
  })

  it('reserves a usable local port', async () => {
    const port = await findFreePort()
    expect(port).toBeGreaterThanOrEqual(1024)
    expect(port).toBeLessThanOrEqual(65535)
  })

  it('prefers the stable account id over the legacy friend code', () => {
    const record = {
      name: 'leo',
      instanceId: 'instance-1',
      localPort: 25565,
      remotePort: 30000,
      ownerCode: 'POLARIS-OLD1-OLD1',
      ownerId: 'microsoft:new',
      createdAt: 1
    }
    expect(hostedOwnedBy(record, { id: 'microsoft:new', code: 'POLARIS-ROTA-TION' })).toBe(true)
    expect(hostedOwnedBy(record, { id: 'microsoft:other', code: 'POLARIS-OLD1-OLD1' })).toBe(false)
    const legacy = { ...record, ownerId: undefined }
    expect(hostedOwnedBy(legacy, { id: 'microsoft:x', code: 'POLARIS-OLD1-OLD1' })).toBe(true)
  })
})

describe('TunnelService keys', () => {
  it('generates one ed25519 key and reuses it for the same route', async () => {
    const root = await tempRoot()
    const service = new TunnelService({ root } as never, new Logger(join(root, 'logs')))
    const tools = await service.probeTools()
    if (!tools.available) return

    const first = await service.ensureKey('leo')
    expect(first.publicKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/]{68}$/)
    const second = await service.ensureKey('leo')
    expect(second.publicKey).toBe(first.publicKey)
    expect(await service.existingKey('leo')).toEqual(first)

    await service.deleteKey('leo')
    expect(await service.existingKey('leo')).toBeNull()
  })

  it('reports a stopped snapshot for an unknown route', async () => {
    const root = await tempRoot()
    const service = new TunnelService({ root } as never, new Logger(join(root, 'logs')))
    expect(service.snapshot('missing')).toEqual({ state: 'stopped' })
  })

  it('keeps a terminal tunnel error visible after retries stop', async () => {
    const root = await tempRoot()
    const service = new TunnelService({ root } as never, new Logger(join(root, 'logs')))
    ;(service as unknown as { entries: Map<string, unknown> }).entries.set('leo', {
      routeName: 'leo',
      instanceId: 'instance',
      localPort: 25565,
      remotePort: 30000,
      keyPath: 'key',
      desired: false,
      attempts: 1,
      startedAt: Date.now(),
      child: null,
      timer: null,
      healthTimer: null,
      state: 'error',
      message: 'Permission denied (publickey).',
      stderr: ''
    })
    expect(service.snapshot('leo')).toEqual({
      state: 'error',
      message: 'Permission denied (publickey).'
    })
  })

  it('gives a new outage its own retry grace and treats hard failures as fatal', () => {
    expect(isFatalSshError('Permission denied (publickey).', Date.now())).toBe(false)
    expect(
      isFatalSshError('remote port forwarding failed for listen port 30000', Date.now())
    ).toBe(false)
    expect(
      isFatalSshError(
        'Permission denied (publickey).',
        Date.now() - 121_000
      )
    ).toBe(true)
    expect(
      isFatalSshError('Host key verification failed.', Date.now() - 121_000)
    ).toBe(true)
    expect(
      isFatalSshError('Host key verification failed.', Date.now())
    ).toBe(true)
  })
})
