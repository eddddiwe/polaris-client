import { contextBridge, ipcRenderer } from 'electron'
import { EVENTS, IPC } from '../shared/ipc'
import type { PolarisAPI } from '../shared/api'
import type { JavaInfo } from '../shared/types'

function subscribe<T>(channel: string, callback: (payload: T) => void): () => void {
  let handler: ((payload: T) => void) | null = callback
  const listener = (_event: Electron.IpcRendererEvent, payload: T): void => handler?.(payload)
  ipcRenderer.on(channel, listener)
  return () => {
    if (handler === null) return
    handler = null
    ipcRenderer.removeListener(channel, listener)
  }
}

const api: PolarisAPI & { platform: NodeJS.Platform } = {
  platform: process.platform,
  bootstrap: () => ipcRenderer.invoke(IPC.bootstrap),
  windowAction: (action) => ipcRenderer.invoke(IPC.windowAction, action),
  openExternal: (url) => ipcRenderer.invoke(IPC.openExternal, url),
  openRootFolder: () => ipcRenderer.invoke(IPC.openRoot),
  openInstanceFolder: (id) => ipcRenderer.invoke(IPC.openInstanceFolder, id),
  openLogsFolder: (id) => ipcRenderer.invoke(IPC.openLogs, id),
  openCrashReport: (id, name) => ipcRenderer.invoke(IPC.openCrashReport, id, name),
  listCrashReports: (id) => ipcRenderer.invoke(IPC.listCrashReports, id),
  disableAllMods: (id) => ipcRenderer.invoke(IPC.disableAllMods, id),
  versions: (includeSnapshots) => ipcRenderer.invoke(IPC.versionsList, includeSnapshots),
  fabricLoaders: (mcVersion) => ipcRenderer.invoke(IPC.fabricLoaders, mcVersion),
  fabricEnsure: (mcVersion, preferredLoader) => ipcRenderer.invoke(IPC.fabricEnsure, mcVersion, preferredLoader),
  getInstance: (id) => ipcRenderer.invoke(IPC.instanceGet, id),
  createInstance: (input) => ipcRenderer.invoke(IPC.instanceCreate, input),
  updateInstance: (id, patch) => ipcRenderer.invoke(IPC.instanceUpdate, id, patch),
  deleteInstance: (id) => ipcRenderer.invoke(IPC.instanceDelete, id),
  launch: (id) => ipcRenderer.invoke(IPC.launchStart, id),
  stop: () => ipcRenderer.invoke(IPC.launchStop),
  tailLogs: (id, lines) => ipcRenderer.invoke(IPC.launchTail, id, lines),
  listMods: (id) => ipcRenderer.invoke(IPC.modsList, id),
  searchMods: (query, type, instanceId, offset, filters) =>
    ipcRenderer.invoke(IPC.modsSearch, query, type, instanceId, offset, filters),
  installMod: (instanceId, ref) => ipcRenderer.invoke(IPC.modsInstall, instanceId, ref),
  removeMod: (instanceId, identifier) => ipcRenderer.invoke(IPC.modsRemove, instanceId, identifier),
  toggleMod: (instanceId, filename) => ipcRenderer.invoke(IPC.modsToggle, instanceId, filename),
  modUpdates: (instanceId) => ipcRenderer.invoke(IPC.modsUpdates, instanceId),
  updateMods: (instanceId, projectIds) => ipcRenderer.invoke(IPC.modsUpdateAll, instanceId, projectIds),
  modDetail: (ref) => ipcRenderer.invoke(IPC.modsDetail, ref),
  modVersions: (ref, instanceId) => ipcRenderer.invoke(IPC.modsVersions, ref, instanceId),
  installModVersion: (instanceId, versionId) => ipcRenderer.invoke(IPC.modsInstallVersion, instanceId, versionId),
  modCategories: (type) => ipcRenderer.invoke(IPC.modsCategories, type),
  packStatus: (instanceId, packId) => ipcRenderer.invoke(IPC.packsStatus, instanceId, packId),
  applyPack: (instanceId, packId) => ipcRenderer.invoke(IPC.packsApply, instanceId, packId),
  createInstanceFromPack: (input) => ipcRenderer.invoke(IPC.packsCreateFromModpack, input),
  scanPerformance: () => ipcRenderer.invoke(IPC.perfScan),
  planPerformance: (instanceId, profile, memoryMb, preset) =>
    ipcRenderer.invoke(IPC.perfPlan, instanceId, profile, memoryMb, preset),
  applyPerformance: (instanceId, profile, memoryMb, preset) =>
    ipcRenderer.invoke(IPC.perfApply, instanceId, profile, memoryMb, preset),
  serverCommand: (instanceId, command) => ipcRenderer.invoke(IPC.serverCommand, instanceId, command),
  getServerProperties: (instanceId) => ipcRenderer.invoke(IPC.serverPropertiesGet, instanceId),
  updateServerProperties: (instanceId, patch) =>
    ipcRenderer.invoke(IPC.serverPropertiesUpdate, instanceId, patch),
  gameUi: (instanceId) => ipcRenderer.invoke(IPC.gameUiGet, instanceId),
  applyGameUi: (instanceId, values) => ipcRenderer.invoke(IPC.gameUiApply, instanceId, values),
  addOfflineAccount: (name) => ipcRenderer.invoke(IPC.accountsOffline, name),
  removeAccount: (id) => ipcRenderer.invoke(IPC.accountsRemove, id),
  setActiveAccount: (id) => ipcRenderer.invoke(IPC.accountsActive, id),
  microsoftLogin: () => ipcRenderer.invoke(IPC.accountsMicrosoft),
  updateSettings: (patch) => ipcRenderer.invoke(IPC.settingsUpdate, patch),
  chooseJava: () => ipcRenderer.invoke(IPC.settingsChooseJava),
  rescanJava: () => ipcRenderer.invoke(IPC.settingsRescanJava),
  downloadJava: async (major: number): Promise<JavaInfo[]> => {
    // Main returns JavaInfo[]; also accept the older { java } envelope so a
    // preload/main version mismatch degrades instead of reporting success as [].
    const result = (await ipcRenderer.invoke(IPC.settingsDownloadJava, major)) as
      | JavaInfo[]
      | { java?: JavaInfo[] }
    return Array.isArray(result) ? result : (result?.java ?? [])
  },
  settingsSnapshot: () => ipcRenderer.invoke(IPC.settingsSnapshot),
  friendsList: () => ipcRenderer.invoke(IPC.friendsList),
  friendsRemoveMutual: (friendCode: string) => ipcRenderer.invoke(IPC.friendsRemoveMutual, friendCode),
  friendsRequest: (code: string) => ipcRenderer.invoke(IPC.friendsRequest, code),
  friendsRespond: (friendCode: string, action: 'accept' | 'decline') =>
    ipcRenderer.invoke(IPC.friendsRespond, friendCode, action),
  friendsGetRequests: () => ipcRenderer.invoke(IPC.friendsGetRequests),
  friendsPresence: (uuids: string[]) => ipcRenderer.invoke(IPC.friendsPresence, uuids),
  chatStart: () => ipcRenderer.invoke(IPC.chatStart),
  chatStop: () => ipcRenderer.invoke(IPC.chatStop),
  chatHistory: (friendCode: string) => ipcRenderer.invoke(IPC.chatHistory, friendCode),
  chatSend: (friendCode: string, text: string) => ipcRenderer.invoke(IPC.chatSend, friendCode, text),
  chatTyping: (friendCode: string) => ipcRenderer.invoke(IPC.chatTyping, friendCode),
  checkForUpdates: () => ipcRenderer.invoke(IPC.checkForUpdates),
  installUpdate: () => ipcRenderer.invoke(IPC.installUpdate),
  importMrpack: () => ipcRenderer.invoke(IPC.importMrpack),
  proxiesList: () => ipcRenderer.invoke(IPC.proxiesList),
  proxiesCreate: (input) => ipcRenderer.invoke(IPC.proxiesCreate, input),
  proxiesRemove: (name) => ipcRenderer.invoke(IPC.proxiesRemove, name),
  hostedTools: () => ipcRenderer.invoke(IPC.hostedTools),
  hostedStatus: () => ipcRenderer.invoke(IPC.hostedStatus),
  hostedCreate: (input) => ipcRenderer.invoke(IPC.hostedCreate, input),
  hostedStart: (name) => ipcRenderer.invoke(IPC.hostedStart, name),
  hostedStop: (instanceId) => ipcRenderer.invoke(IPC.hostedStop, instanceId),
  onProgress: (cb) => subscribe(EVENTS.progress, cb),
  onLaunchState: (cb) => subscribe(EVENTS.launchState, cb),
  onGameLog: (cb) => subscribe(EVENTS.gameLog, cb),
  onGameState: (cb) => subscribe(EVENTS.gameState, cb),
  onAccountChanged: (cb) => subscribe(EVENTS.accountChanged, cb),
  onAccountError: (cb) => subscribe(EVENTS.accountError, cb),
  onDeviceCode: (cb) => subscribe(EVENTS.deviceCode, cb),
  onChatMessage: (cb) => subscribe(EVENTS.chatMessage, cb),
  onChatTyping: (cb) => subscribe(EVENTS.chatTyping, cb),
  onChatState: (cb) => subscribe(EVENTS.chatState, cb)
}

contextBridge.exposeInMainWorld('polaris', api)
