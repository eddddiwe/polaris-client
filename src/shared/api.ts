import type {
  AccountSnapshot,
  Bootstrap,
  ChatMessage,
  ChatTyping,
  Friend,
  FriendSnapshot,
  CreateFromPackInput,
  CreateHostedServerInput,
  CreateInstanceInput,
  CreateProxyInput,
  DeviceCodeInfo,
  GameUiApplyResult,
  GameUiOptions,
  GameUiSnapshot,
  HostedServerStatus,
  HostedTools,
  InstanceConfig,
  InstanceDetail,
  InstanceSummary,
  InstalledMod,
  JavaInfo,
  JvmPresetId,
  LaunchState,
  LogChunk,
  ModCategory,
  ModDetail,
  ModInstallResult,
  ModSearchFilters,
  ModSearchResult,
  ModUpdateInfo,
  ModUpdateResult,
  ModVersionEntry,
  ModrinthSearchHit,
  InstallUpdateResult,
  PackApplyResult,
  PackModStatus,
  PerfApplyResult,
  PerfPlan,
  PerfProfileId,
  PerfScanResult,
  ProgressEvent,
  ProxyList,
  ProxyRoute,
  ServerProperties,
  Settings,
  UpdateInfo,
  VersionSummary
} from './types'

export interface PolarisAPI {
  platform: NodeJS.Platform
  bootstrap(): Promise<Bootstrap>
  windowAction(action: 'minimize' | 'maximize' | 'close' | 'show'): Promise<void>
  openExternal(url: string): Promise<void>
  openRootFolder(): Promise<void>
  openInstanceFolder(id: string): Promise<void>
  openLogsFolder(id: string): Promise<void>
  openCrashReport(id: string, name: string): Promise<void>
  listCrashReports(id: string): Promise<{ name: string; path: string; size: number; modified: number }[]>
  disableAllMods(id: string): Promise<{ disabled: number }>

  versions(includeSnapshots: boolean): Promise<VersionSummary[]>
  fabricLoaders(mcVersion: string): Promise<{ version: string; stable: boolean }[]>
  fabricEnsure(mcVersion: string, preferredLoader?: string): Promise<{ versionId: string; loaderVersion: string }>
  getInstance(id: string): Promise<InstanceDetail>
  createInstance(input: CreateInstanceInput): Promise<InstanceSummary>
  updateInstance(id: string, patch: Partial<InstanceConfig>): Promise<InstanceSummary>
  deleteInstance(id: string): Promise<void>

  launch(id: string): Promise<LaunchState>
  stop(): Promise<void>
  tailLogs(id: string, lines?: number): Promise<string[]>

  listMods(id: string): Promise<InstalledMod[]>
  searchMods(
    query: string,
    type: 'mod' | 'modpack',
    instanceId: string | null,
    offset?: number,
    filters?: ModSearchFilters
  ): Promise<ModSearchResult>
  installMod(instanceId: string, ref: string): Promise<ModInstallResult>
  removeMod(instanceId: string, identifier: string): Promise<void>
  toggleMod(instanceId: string, filename: string): Promise<void>
  /** Installed files that have a newer compatible version on Modrinth. */
  modUpdates(instanceId: string): Promise<ModUpdateInfo[]>
  updateMods(instanceId: string, projectIds?: string[]): Promise<ModUpdateResult>
  modDetail(ref: string): Promise<ModDetail>
  modVersions(ref: string, instanceId: string | null): Promise<ModVersionEntry[]>
  installModVersion(instanceId: string, versionId: string): Promise<ModInstallResult>
  modCategories(type?: 'mod' | 'modpack'): Promise<ModCategory[]>

  packStatus(instanceId: string, packId: string): Promise<PackModStatus[]>
  applyPack(instanceId: string, packId: string): Promise<PackApplyResult>
  createInstanceFromPack(input: CreateFromPackInput): Promise<InstanceSummary>

  scanPerformance(): Promise<PerfScanResult>
  planPerformance(
    instanceId: string,
    profile: PerfProfileId,
    memoryMb?: number,
    preset?: JvmPresetId
  ): Promise<PerfPlan>
  applyPerformance(
    instanceId: string,
    profile: PerfProfileId,
    memoryMb?: number,
    preset?: JvmPresetId
  ): Promise<PerfApplyResult>

  serverCommand(instanceId: string, command: string): Promise<void>
  getServerProperties(instanceId: string): Promise<ServerProperties>
  updateServerProperties(
    instanceId: string,
    patch: Partial<ServerProperties>
  ): Promise<ServerProperties>
  gameUi(instanceId: string): Promise<GameUiSnapshot>
  applyGameUi(instanceId: string, values: Partial<GameUiOptions>): Promise<GameUiApplyResult>

  addOfflineAccount(name: string): Promise<AccountSnapshot>
  removeAccount(id: string): Promise<AccountSnapshot>
  setActiveAccount(id: string): Promise<AccountSnapshot>
  microsoftLogin(): Promise<DeviceCodeInfo>

  updateSettings(patch: Partial<Settings>): Promise<Settings>
  chooseJava(): Promise<{ path: string; java: JavaInfo[] }>
  rescanJava(): Promise<JavaInfo[]>
  downloadJava(major: number): Promise<JavaInfo[]>
  settingsSnapshot(): Promise<Settings>
  friendsList(): Promise<Friend[]>
  friendsRemoveMutual(friendCode: string): Promise<{ friends: Friend[]; synced: boolean }>
  friendsRequest(code: string): Promise<Array<{ code: string; name: string; uuid?: string; createdAt: number }>>
  friendsRespond(friendCode: string, action: 'accept' | 'decline'): Promise<Array<{ code: string; name: string; uuid?: string; createdAt: number }>>
  friendsGetRequests(): Promise<Array<{ code: string; name: string; uuid?: string; createdAt: number }>>
  friendsPresence(
    uuids: string[]
  ): Promise<Record<string, { server: string; lastSeen: number }> | null>
  chatStart(): Promise<void>
  chatStop(): Promise<void>
  chatHistory(friendCode: string): Promise<ChatMessage[]>
  chatSend(friendCode: string, text: string): Promise<ChatMessage>
  chatTyping(friendCode: string): Promise<void>
  checkForUpdates(): Promise<UpdateInfo>
  installUpdate(): Promise<InstallUpdateResult>
  importMrpack(): Promise<InstanceSummary>

  proxiesList(): Promise<ProxyList>
  proxiesCreate(input: CreateProxyInput): Promise<ProxyRoute>
  proxiesRemove(name: string): Promise<void>
  hostedTools(): Promise<HostedTools>
  hostedStatus(): Promise<HostedServerStatus[]>
  hostedCreate(input: CreateHostedServerInput): Promise<HostedServerStatus>
  hostedStart(name: string): Promise<HostedServerStatus>
  hostedStop(instanceId: string): Promise<void>

  onProgress(cb: (event: ProgressEvent) => void): () => void
  onLaunchState(cb: (state: LaunchState) => void): () => void
  onGameLog(cb: (chunk: LogChunk) => void): () => void
  onGameState(cb: (state: { running: boolean; instanceId: string | null }) => void): () => void
  onAccountChanged(cb: (snapshot: AccountSnapshot) => void): () => void
  onAccountError(cb: (message: string) => void): () => void
  onDeviceCode(cb: (info: DeviceCodeInfo) => void): () => void
  onChatMessage(cb: (message: ChatMessage) => void): () => void
  onChatTyping(cb: (typing: ChatTyping) => void): () => void
  onChatState(cb: (state: 'connecting' | 'connected' | 'disconnected') => void): () => void
}

export type { ModrinthSearchHit }
