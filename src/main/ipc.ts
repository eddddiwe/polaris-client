import { BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { basename, join, resolve, sep } from 'node:path'
import { readdir, rename } from 'node:fs/promises'
import { IPC } from '../shared/ipc'

import { ensureDir } from '../core/fsutil'
import type { StoredAccount } from '../core/accounts'
import type { AppServices } from './services'
import type { CreateHostedServerInput, CreateProxyInput, GameUiOptions, JvmPresetId, PerfProfileId, ServerProperties } from '../shared/types'
import { PROXY_NAME_RE, normalizeProxyName, validateProxyInput } from '../shared/proxy'

export function registerIpc(services: AppServices): void {
  const handle = <T>(channel: string, fn: (...args: never[]) => Promise<T> | T): void => {
    ipcMain.handle(channel, async (_event, ...args: unknown[]) => {
      try {
        return await fn(...(args as never[]))
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        services.logger.warn(`IPC ${channel} failed: ${message}`)
        throw new Error(message)
      }
    })
  }

  handle(IPC.bootstrap, async () => services.bootstrap())
  handle(IPC.settingsSnapshot, async () => services.settingsStore.get())

  const activeFriendAccount = (): {
    code: string
    secret: string
    name: string
    uuid: string
    token: string
  } | null => {
    const account = services.accounts.activeStored()
    return account?.friendCode && account.friendSecret
      ? {
          code: account.friendCode,
          secret: account.friendSecret,
          name: account.name,
          uuid: account.uuid,
          token: account.accessToken
        }
      : null
  }

  const registeredAccounts = new Set<string>()
  const registerFriendAccount = async (
    account: {
      code: string
      secret: string
      name: string
      uuid: string
    },
    useLocal = true,
    bestEffort = false
  ): Promise<void> => {
    if (!registeredAccounts.has(account.code)) {
      const registered = await services.friends.register(account, account.name, account.uuid)
      if (!registered && !bestEffort) {
        throw new Error('Could not authenticate with the Polaris API. Check your connection and try again.')
      }
      if (registered) registeredAccounts.add(account.code)
    }
    // Proxy calls only need the Worker-side profile. Switching the single
    // local friend cache here would overwrite the newly selected account's
    // friends if the user changes accounts during the network call.
    if (useLocal) await services.friends.useAccount(account.code)
  }

  handle(IPC.friendsList, async () => {
    const account = activeFriendAccount()
    if (account) {
      try {
        await registerFriendAccount(account)
        await services.friends.syncFromServer(account)
      } catch {
        // Offline (or the API rejected the session): show only this
        // account's cache, never another account's friends.
        await services.friends.useAccount(account.code)
      }
    } else {
      const stored = services.accounts.activeStored()
      if (stored?.friendCode) await services.friends.useAccount(stored.friendCode)
      else await services.friends.clear()
    }
    return services.friends.list()
  })
  handle(IPC.friendsRemoveMutual, async (friendCode: string) => {
    const account = activeFriendAccount()
    if (!account) throw new Error('Sign in to remove friends.')
    try {
      await registerFriendAccount(account)
    } catch {
      // Offline removal is supported. Use this account's cache, then let
      // removeMutual decide whether the server error must be shown.
      await services.friends.useAccount(account.code)
    }
    const result = await services.friends.removeMutual(account, friendCode)
    if (result.synced) await services.friends.syncFromServer(account)
    return { friends: services.friends.list(), synced: result.synced }
  })
  handle(IPC.friendsRequest, async (code: string) => {
    const account = activeFriendAccount()
    if (!account) throw new Error('Sign in to send friend request.')
    await registerFriendAccount(account)
    await services.friends.sendRequest(account, code)
    await services.friends.syncFromServer(account)
    return services.friends.getRequests(account)
  })
  handle(IPC.friendsRespond, async (friendCode: string, action: 'accept' | 'decline') => {
    const account = activeFriendAccount()
    if (!account) throw new Error('Sign in to respond to friend request.')
    await registerFriendAccount(account)
    await services.friends.respondRequest(account, friendCode, action)
    await services.friends.syncFromServer(account)
    return services.friends.getRequests(account)
  })
  handle(IPC.friendsGetRequests, async () => {
    const account = activeFriendAccount()
    if (!account) return []
    await registerFriendAccount(account)
    return services.friends.getRequests(account)
  })
  handle(IPC.friendsPresence, async (uuids: string[]) => {
    const account = activeFriendAccount()
    if (!account) return null
    try {
      await registerFriendAccount(account)
    } catch {
      // Presence is optional; an offline check must not break the friend list.
      return null
    }
    return services.friends.presence(account, uuids)
  })
  // Proxy routes are keyed to the Worker's verified Minecraft UUID. A live
  // token is needed only when the Worker asks for ownership verification, so a
  // refresh failure must not block list/delete for an already-verified account.
  let proxyRefresh: { id: string; promise: Promise<StoredAccount> } | null = null
  const assertActiveAccount = (id: string): void => {
    if (services.accounts.activeStored()?.id !== id) {
      throw new Error('Account changed. Try again.')
    }
  }
  const proxyAccount = async (): Promise<{
    id: string
    code: string
    secret: string
    name: string
    uuid: string
    token: string
  }> => {
    const stored = services.accounts.activeStored()
    if (!stored || stored.type !== 'microsoft') {
      throw new Error('Sign in with a Microsoft account to manage server proxies.')
    }
    let account = stored
    try {
      if (!proxyRefresh || proxyRefresh.id !== stored.id) {
        const promise = services.auth.refreshIfNeeded(stored).finally(() => {
          if (proxyRefresh?.promise === promise) proxyRefresh = null
        })
        proxyRefresh = { id: stored.id, promise }
      }
      account = await proxyRefresh.promise
    } catch {
      // Keep the stored account. ProxyService only needs the token if the
      // Worker returns 403; that path will surface the sign-in error.
      account = stored
    }
    assertActiveAccount(stored.id)
    if (!account.friendCode || !account.friendSecret) {
      throw new Error('Could not authenticate with the Polaris API. Sign in with Microsoft again.')
    }
    return {
      id: account.id,
      code: account.friendCode,
      secret: account.friendSecret,
      name: account.name,
      uuid: account.uuid,
      token: account.accessToken
    }
  }

  handle(IPC.proxiesList, async () => {
    const account = await proxyAccount()
    await registerFriendAccount(account, false, true)
    assertActiveAccount(account.id)
    return services.proxies.list(account)
  })
  handle(IPC.proxiesCreate, async (input: CreateProxyInput) => {
    const name = normalizeProxyName(String(input?.name ?? ''))
    const host = String(input?.host ?? '').trim().toLowerCase()
    const port = Number(input?.port)
    const validation = validateProxyInput({ name, host, port })
    if (validation) throw new Error(validation)
    const account = await proxyAccount()
    await registerFriendAccount(account, false, true)
    assertActiveAccount(account.id)
    return services.proxies.create(account, { name, host, port })
  })
  handle(IPC.proxiesRemove, async (name: string) => {
    const normalized = normalizeProxyName(String(name ?? ''))
    // Delete only checks the format, never the current reserved-name policy:
    // a route created before a policy change must still be removable.
    if (!PROXY_NAME_RE.test(normalized)) throw new Error('Invalid proxy name.')
    const account = await proxyAccount()
    await registerFriendAccount(account, false, true)
    assertActiveAccount(account.id)
    const owner = { id: account.id, code: account.code }
    // Close a locally owned SSH process before the public name disappears.
    // Never touch another local account's record just because it guessed the
    // public name; only a Worker-confirmed delete may force cleanup.
    const localOwned = await services.hostedStopRoute(normalized, owner)
    const { deleted } = await services.proxies.remove(account, normalized)
    if (deleted) {
      await services.hostedForget(normalized, owner, true)
    } else if (localOwned) {
      // The route is already gone from the Worker; this is a stale local
      // record that the user asked to clean up.
      await services.hostedForget(normalized, owner)
    }
  })

  handle(IPC.hostedTools, async () => services.hostedTools())

  handle(IPC.hostedStatus, async () => {
    // Local tunnel state needs no Worker round trip, so polling does not
    // refresh or depend on the Minecraft token.
    const stored = services.accounts.activeStored()
    if (!stored || stored.type !== 'microsoft' || !stored.friendCode) {
      throw new Error('Sign in with a Microsoft account to manage hosted servers.')
    }
    assertActiveAccount(stored.id)
    return await services.hostedStatus({ id: stored.id, code: stored.friendCode })
  })

  handle(IPC.hostedCreate, async (input: CreateHostedServerInput) => {
    const account = await proxyAccount()
    await registerFriendAccount(account, false, true)
    assertActiveAccount(account.id)
    const result = await services.hostedCreate(account, input)
    assertActiveAccount(account.id)
    return result
  })

  handle(IPC.hostedStart, async (name: string) => {
    const normalized = normalizeProxyName(String(name ?? ''))
    if (!PROXY_NAME_RE.test(normalized)) throw new Error('Invalid proxy name.')
    const account = await proxyAccount()
    await registerFriendAccount(account, false, true)
    assertActiveAccount(account.id)
    const result = await services.hostedStart(account, normalized)
    assertActiveAccount(account.id)
    return result
  })

  handle(IPC.hostedStop, async (instanceId: string) => {
    // A stop is local state only; still require the active account so an
    // arbitrary renderer message cannot stop another account's server.
    const stored = services.accounts.activeStored()
    if (!stored || stored.type !== 'microsoft' || !stored.friendCode) {
      throw new Error('Sign in with a Microsoft account to manage hosted servers.')
    }
    assertActiveAccount(stored.id)
    await services.hostedStop({ id: stored.id, code: stored.friendCode }, String(instanceId ?? ''))
  })

  handle(IPC.chatStart, async () => {
    const account = activeFriendAccount()
    if (!account) throw new Error('Sign in to use chat.')
    try {
      // The ticket endpoint needs a registered profile. A failure here is not
      // fatal: chat retries with backoff and registers again next time.
      await registerFriendAccount(account)
    } catch {
      // Offline or a transient API error; let the socket retry.
    }
    services.chatStart()
  })
  handle(IPC.chatStop, async () => services.chatStop())
  handle(IPC.chatHistory, async (friendCode: string) => services.chatHistory(friendCode))
  handle(IPC.chatSend, async (friendCode: string, text: string) =>
    services.chatSend(friendCode, text)
  )
  handle(IPC.chatTyping, async (friendCode: string) => services.chatTyping(friendCode))

  ipcMain.handle(IPC.windowAction, (event, action: 'minimize' | 'maximize' | 'close' | 'show') => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return
    if (action === 'minimize') win.minimize()
    else if (action === 'maximize') {
      win.show()
      if (win.isMinimized()) win.restore()
      if (win.isMaximized()) win.unmaximize()
      else win.maximize()
    } else if (action === 'show') {
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
    } else win.close()
  })

  ipcMain.handle(IPC.openExternal, async (_event, url: string) => {
    if (!/^https?:\/\//i.test(url)) throw new Error('Only http(s) links can be opened.')
    await shell.openExternal(url)
  })

  handle(IPC.openRoot, async () => {
    await shell.openPath(services.paths.root)
  })

  handle(IPC.openInstanceFolder, async (id: string) => {
    await services.instances.get(id)
    await shell.openPath(join(services.paths.instances, id))
  })

  handle(IPC.openLogs, async (id: string) => {
    await services.instances.get(id)
    await shell.openPath(join(services.paths.instances, id, 'logs'))
  })

  handle(IPC.openCrashReport, async (id: string, name: string) => {
    await services.instances.get(id)
    const dir = resolve(services.paths.instances, id, 'crash-reports')
    const safe = basename(name)
    if (safe !== name || !safe.toLowerCase().endsWith('.txt')) {
      throw new Error('Invalid crash report name')
    }
    const target = resolve(dir, safe)
    if (!target.startsWith(dir + sep)) throw new Error('Invalid crash report path')
    const error = await shell.openPath(target)
    if (error) throw new Error(error)
  })

  handle(IPC.listCrashReports, async (id: string) => {
    await services.instances.get(id)
    const crashDir = join(services.paths.instances, id, 'crash-reports')
    try {
      const files = await readdir(crashDir)
      const reports = []
      for (const file of files) {
        if (!file.endsWith('.txt')) continue
        const fullPath = join(crashDir, file)
        const stat = await (await import('node:fs/promises')).stat(fullPath)
        reports.push({ name: file, path: fullPath, size: stat.size, modified: stat.mtimeMs })
      }
      return reports.sort((a, b) => b.modified - a.modified)
    } catch {
      return []
    }
  })

  handle(IPC.disableAllMods, async (id: string) => {
    const instance = await services.instances.get(id)
    const modsDir = join(services.paths.instances, id, 'mods')
    try {
      const files = await readdir(modsDir)
      for (const file of files) {
        if (file.endsWith('.jar') && !file.endsWith('.disabled')) {
          await rename(join(modsDir, file), join(modsDir, `${file}.disabled`))
        }
      }
      return { disabled: files.filter(f => f.endsWith('.jar') && !f.endsWith('.disabled')).length }
    } catch {
      return { disabled: 0 }
    }
  })

  handle(IPC.versionsList, async (includeSnapshots: boolean) => services.listVersions(Boolean(includeSnapshots)))
  handle(IPC.instanceGet, async (id: string) => services.instanceDetail(id))
  handle(IPC.instanceCreate, async (input) => services.createInstance(input))
  handle(IPC.instanceUpdate, async (id: string, patch) => services.updateInstance(id, patch))
  handle(IPC.instanceDelete, async (id: string) => {
    if (services.launcher.isRunning(id) || services.launcher.isPreparing(id)) {
      throw new Error('Wait for the launch to finish or stop the game before deleting this instance.')
    }
    await services.instances.remove(id)
  })

  handle(IPC.launchStart, async (id: string) => services.launch(id))
  handle(IPC.launchStop, async () => {
    await services.launcher.stop()
  })
  handle(IPC.launchTail, async (id: string, lines?: number) => services.launcher.tailLogs(id, lines ?? 250))

  handle(IPC.modsList, async (id: string) => services.listMods(id))
  handle(
    IPC.modsSearch,
    async (
      query: string,
      type: 'mod' | 'modpack',
      instanceId: string | null,
      offset?: number,
      filters?: import('../shared/types').ModSearchFilters
    ) => services.searchMods(query, type, instanceId, offset ?? 0, filters ?? {})
  )
  handle(IPC.modsInstall, async (instanceId: string, ref: string) => services.installMod(instanceId, ref))
  handle(IPC.modsDetail, async (ref: string) => services.modDetail(ref))
  handle(IPC.modsVersions, async (ref: string, instanceId: string | null) => services.modVersions(ref, instanceId))
  handle(IPC.modsInstallVersion, async (instanceId: string, versionId: string) =>
    services.installModVersion(instanceId, versionId)
  )
  handle(IPC.modsCategories, async (type?: 'mod' | 'modpack') => services.modCategories(type ?? 'mod'))
  handle(IPC.modsRemove, async (instanceId: string, identifier: string) => {
    const instance = await services.instances.get(instanceId)
    await services.mods.remove(instance, identifier)
  })
  handle(IPC.modsToggle, async (instanceId: string, filename: string) => {
    const instance = await services.instances.get(instanceId)
    await services.mods.toggle(instance, filename)
  })
  handle(IPC.modsUpdates, async (instanceId: string) => services.checkModUpdates(instanceId))
  handle(IPC.modsUpdateAll, async (instanceId: string, projectIds?: string[]) =>
    services.updateMods(instanceId, projectIds)
  )

  handle(IPC.packsStatus, async (instanceId: string, packId: string) => services.packStatus(instanceId, packId))
  handle(IPC.packsApply, async (instanceId: string, packId: string) => services.applyPack(instanceId, packId))
  handle(IPC.packsCreateFromModpack, async (input) => services.createInstanceFromPack(input))

  handle(IPC.perfScan, async () => services.scanPerformance())
  handle(IPC.perfPlan, async (instanceId: string, profile: PerfProfileId, memoryMb?: number, preset?: JvmPresetId) =>
    services.planPerformance(instanceId, profile, memoryMb, preset)
  )
  handle(IPC.perfApply, async (instanceId: string, profile: PerfProfileId, memoryMb?: number, preset?: JvmPresetId) =>
    services.applyPerformance(instanceId, profile, memoryMb, preset)
  )

  handle(IPC.serverCommand, async (instanceId: string, command: string) =>
    services.serverCommand(instanceId, command)
  )
  handle(IPC.serverPropertiesGet, async (instanceId: string) =>
    services.getServerProperties(instanceId)
  )
  handle(
    IPC.serverPropertiesUpdate,
    async (instanceId: string, patch: Partial<ServerProperties>) =>
      services.updateServerProperties(instanceId, patch ?? {})
  )
  handle(IPC.gameUiGet, async (instanceId: string) => services.getGameUi(instanceId))
  handle(IPC.gameUiApply, async (instanceId: string, values: Partial<GameUiOptions>) =>
    services.applyGameUi(instanceId, values)
  )

  handle(IPC.accountsOffline, async (name: string) => services.addOffline(name))
  handle(IPC.accountsRemove, async (id: string) => services.removeAccount(id))
  handle(IPC.accountsActive, async (id: string) => services.setActiveAccount(id))
  handle(IPC.accountsMicrosoft, async () => services.beginMicrosoftLogin())

  handle(IPC.settingsUpdate, async (patch) => services.updateSettings(patch))

  handle(IPC.fabricLoaders, async (mcVersion: string) => services.fabricLoaders(mcVersion))
  handle(IPC.fabricEnsure, async (mcVersion: string, preferredLoader?: string) => services.fabricEnsure(mcVersion, preferredLoader))
  handle(IPC.installUpdate, async () => services.installUpdate())
  handle(IPC.checkForUpdates, async () => services.checkForUpdates())
  handle(IPC.importMrpack, async () => services.importMrpack())

  ipcMain.handle(IPC.settingsChooseJava, async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const options: Electron.OpenDialogOptions = {
      title: 'Select a Java runtime',
      properties: ['openFile'],
      filters:
        process.platform === 'win32'
          ? [
              { name: 'Java runtime', extensions: ['exe'] },
              { name: 'All files', extensions: ['*'] }
            ]
          : [{ name: 'All files', extensions: ['*'] }]
    }
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    if (result.canceled || result.filePaths.length === 0) {
      return { path: '', java: services.java }
    }
    const java = await services.setJavaPath(result.filePaths[0])
    return { path: result.filePaths[0], java }
  })

  handle(IPC.settingsRescanJava, async () => services.rescanJava())
  // PolarisAPI.downloadJava (src/shared/api.ts) returns JavaInfo[]; wrapping the
  // list in an object made the renderer report a successful install as failed.
  handle(IPC.settingsDownloadJava, async (major: number) => services.downloadJava(major))
}
