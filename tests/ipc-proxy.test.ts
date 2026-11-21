import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IPC } from '../src/shared/ipc'
import type { AppServices } from '../src/main/services'
import type { StoredAccount } from '../src/core/accounts'

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>

const { handlers } = vi.hoisted(() => ({
  handlers: new Map<string, Handler>()
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: Handler) => handlers.set(channel, fn)
  },
  BrowserWindow: { fromWebContents: () => null },
  dialog: { showOpenDialog: vi.fn() },
  shell: { openExternal: vi.fn(), openPath: vi.fn() }
}))

import { registerIpc } from '../src/main/ipc'

const accountA = {
  id: 'microsoft:a',
  type: 'microsoft',
  name: 'A',
  uuid: '11111111-1111-4111-8111-111111111111',
  accessToken: 'token-a',
  friendCode: 'POLARIS-AAAA-AAAA',
  friendSecret: 'secret-a',
  active: true
} as unknown as StoredAccount

const accountB = {
  ...accountA,
  id: 'microsoft:b',
  name: 'B',
  uuid: '22222222-2222-4222-8222-222222222222',
  accessToken: 'token-b',
  friendCode: 'POLARIS-BBBB-BBBB',
  friendSecret: 'secret-b'
} as unknown as StoredAccount

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const services = {
  logger: { warn: vi.fn() },
  accounts: {
    activeStored: vi.fn(() => accountA as StoredAccount | undefined),
    stored: vi.fn((id: string) => (id === accountA.id ? accountA : id === accountB.id ? accountB : undefined))
  },
  auth: {
    refreshIfNeeded: vi.fn(async (account: StoredAccount) => ({ ...account, accessToken: `${account.accessToken}-fresh` }))
  },
  friends: {
    register: vi.fn(async () => true),
    useAccount: vi.fn(async () => undefined)
  },
  proxies: {
    list: vi.fn(async () => ({ routes: [], relayReady: true })),
    create: vi.fn(async () => ({ name: 'test' })),
    remove: vi.fn(async () => ({ deleted: true }))
  },
  hostedStopRoute: vi.fn(async () => false),
  hostedForget: vi.fn(async () => undefined)
}

function proxyHandler(channel: string): Handler {
  const handler = handlers.get(channel)
  if (!handler) throw new Error(`missing handler ${channel}`)
  return handler
}

describe('proxy IPC account freshness', () => {
  beforeEach(() => {
    handlers.clear()
    vi.clearAllMocks()
    services.accounts.activeStored.mockReturnValue(accountA)
    services.auth.refreshIfNeeded.mockImplementation(async (account: StoredAccount) => ({
      ...account,
      accessToken: `${account.accessToken}-fresh`
    }))
    services.friends.register.mockResolvedValue(true)
    registerIpc(services as unknown as AppServices)
  })

  it('lists routes even when the best-effort registration write fails', async () => {
    services.friends.register.mockResolvedValue(false)
    const result = await proxyHandler(IPC.proxiesList)({})
    expect(result).toEqual({ routes: [], relayReady: true })
    expect(services.proxies.list).toHaveBeenCalled()
  })

  it('refreshes the token before listing and passes it to the proxy service', async () => {
    const result = await proxyHandler(IPC.proxiesList)({})

    expect(services.auth.refreshIfNeeded).toHaveBeenCalledTimes(1)
    expect(services.friends.register).toHaveBeenCalledWith(
      expect.objectContaining({ code: accountA.friendCode, secret: accountA.friendSecret }),
      accountA.name,
      accountA.uuid
    )
    expect(services.friends.useAccount).not.toHaveBeenCalled()
    expect(services.proxies.list).toHaveBeenCalledWith(
      expect.objectContaining({ token: 'token-a-fresh', code: accountA.friendCode })
    )
    expect(result).toEqual({ routes: [], relayReady: true })
  })

  it('coalesces concurrent proxy refreshes for the same account', async () => {
    const pending = deferred<StoredAccount>()
    services.auth.refreshIfNeeded.mockReturnValue(pending.promise)

    const first = proxyHandler(IPC.proxiesList)({})
    const second = proxyHandler(IPC.proxiesList)({})
    expect(services.auth.refreshIfNeeded).toHaveBeenCalledTimes(1)

    pending.resolve({ ...accountA, accessToken: 'token-a-fresh' } as StoredAccount)
    await Promise.all([first, second])

    expect(services.proxies.list).toHaveBeenCalledTimes(2)
    expect(services.proxies.list).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ token: 'token-a-fresh' })
    )
  })

  it('falls back to the stored token when refresh fails, so verified accounts can still list', async () => {
    services.auth.refreshIfNeeded.mockRejectedValue(new Error('refresh failed'))

    await expect(proxyHandler(IPC.proxiesList)({})).resolves.toEqual({ routes: [], relayReady: true })
    expect(services.proxies.list).toHaveBeenCalledWith(
      expect.objectContaining({ token: accountA.accessToken })
    )
  })

  it('refuses to act on an account that changed during refresh', async () => {
    const pending = deferred<StoredAccount>()
    services.auth.refreshIfNeeded.mockReturnValue(pending.promise)

    const request = proxyHandler(IPC.proxiesList)({})
    services.accounts.activeStored.mockReturnValue(accountB)
    pending.resolve({ ...accountA, accessToken: 'token-a-fresh' } as StoredAccount)

    await expect(request).rejects.toThrow('Account changed')
    expect(services.friends.register).not.toHaveBeenCalled()
    expect(services.proxies.list).not.toHaveBeenCalled()
  })

  it('validates create input before touching the network', async () => {
    await expect(
      proxyHandler(IPC.proxiesCreate)({}, { name: 'bad', host: '127.0.0.1', port: 25565 })
    ).rejects.toThrow(/Private/)
    expect(services.auth.refreshIfNeeded).not.toHaveBeenCalled()
    expect(services.proxies.create).not.toHaveBeenCalled()
  })

  it('validates delete names before touching the network', async () => {
    await expect(proxyHandler(IPC.proxiesRemove)({}, 'bad name')).rejects.toThrow('Invalid proxy name')
    expect(services.auth.refreshIfNeeded).not.toHaveBeenCalled()
    expect(services.proxies.remove).not.toHaveBeenCalled()
  })

  it('does not clean another account’s local hosted state on a 404', async () => {
    services.accounts.activeStored.mockReturnValue(accountB)
    services.hostedStopRoute.mockResolvedValue(false)
    services.proxies.remove.mockResolvedValue({ deleted: false })

    await proxyHandler(IPC.proxiesRemove)({}, 'someoneelse')

    expect(services.hostedStopRoute).toHaveBeenCalledWith(
      'someoneelse',
      expect.objectContaining({ id: accountB.id })
    )
    // A 404 proves only that this account cannot see the route; it must not
    // remove a local record or key that belongs to another account.
    expect(services.hostedForget).not.toHaveBeenCalled()
  })

  it('cleans local state after the Worker confirms the delete', async () => {
    services.accounts.activeStored.mockReturnValue(accountA)
    services.hostedStopRoute.mockResolvedValue(true)
    services.proxies.remove.mockResolvedValue({ deleted: true })

    await proxyHandler(IPC.proxiesRemove)({}, 'mine')

    expect(services.hostedForget).toHaveBeenCalledWith(
      'mine',
      expect.objectContaining({ id: accountA.id }),
      true
    )
  })
})
