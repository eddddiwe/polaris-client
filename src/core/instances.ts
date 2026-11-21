import { randomBytes } from 'node:crypto'
import { copyFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import type { CreateInstanceInput, InstanceConfig, InstanceSummary } from '../shared/types'
import { assertSafeSegment, dirSize, ensureDir, hashFile, isSafeSegment, pathExists, readJson, writeJson } from './fsutil'
import { ensureServersDat } from './nbt'
import type { Paths } from './paths'
import type { Settings } from '../shared/types'

const POLARIS_CONFIG_INTERMEDIARY = 'polaris-config-1.2.2.jar'
const POLARIS_CONFIG_1216 = 'polaris-config-1.2.2-1216.jar'
const POLARIS_CONFIG_MODERN = 'polaris-config-1.2.2-modern.jar'
const POLARIS_CONFIG_OFFICIAL = 'polaris-config-1.2.2-official.jar'
const POLARIS_CONFIG_261 = 'polaris-config-1.2.2-261.jar'
const POLARIS_CONFIG_262 = 'polaris-config-1.2.2-262.jar'
const POLARIS_CONFIG_PATTERN = /^polaris-config-.*\.jar$/i

const POLARIS_CHAT_INTERMEDIARY = 'polaris-chat-1.0.0.jar'
const POLARIS_CHAT_1216 = 'polaris-chat-1.0.0-1216.jar'
const POLARIS_CHAT_1219 = 'polaris-chat-1.0.0-1219.jar'
const POLARIS_CHAT_MODERN = 'polaris-chat-1.0.0-modern.jar'
const POLARIS_CHAT_261 = 'polaris-chat-1.0.0-261.jar'
const POLARIS_CHAT_262 = 'polaris-chat-1.0.0-262.jar'
const POLARIS_CHAT_OFFICIAL = 'polaris-chat-1.0.0-official.jar'
const POLARIS_CHAT_PATTERN = /^polaris-chat-.*\.jar$/i

/** One-time marker so 26.1/26.2 instances gain the newly built mods once. */
const NEWLY_SUPPORTED_MARKER = '.polaris-mods-26x-sync'

/**
 * Fabric version ids are exact stable ids here; snapshots and pre-releases
 * ("26.1-snapshot-11", "1.21.11-pre1") must never be guessed into a jar.
 */
function stableVersion(mcVersion: string): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?$/.exec(mcVersion)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)]
}

function isNewlySupportedVersion(mcVersion: string): boolean {
  const parts = stableVersion(mcVersion)
  return parts !== null && parts[0] === 26 && (parts[1] === 1 || parts[1] === 2)
}

/** Cache jar hashes; the same bundled jar is compared for every instance. */
const bundledModHashes = new Map<string, { size: number; mtimeMs: number; hash: string }>()

/** Recursive instance-dir sizes, revalidated by immediate-child stamps. */
const dirBytesCache = new Map<string, { stamp: string; at: number; bytes: number }>()
const DIR_BYTES_TTL_MS = 10_000
/** Growing files (logs, saves) keep a directory's mtime, so the TTL bounds staleness. */
const INSTANCE_SUBDIRS = ['mods', 'config', 'logs', 'saves', 'resourcepacks', 'shaderpacks', 'screenshots', 'natives']

async function statStamp(path: string): Promise<string> {
  try {
    const info = await stat(path)
    return `${info.mtimeMs}:${info.size}`
  } catch {
    return '-'
  }
}

/** A directory's mtime moves when entries are added, removed or renamed. */
async function dirStamp(dir: string): Promise<string> {
  const stamps = await Promise.all(INSTANCE_SUBDIRS.map((name) => statStamp(join(dir, name))))
  return stamps.join('|')
}

async function cachedHash(path: string, info: { size: number; mtimeMs: number }): Promise<string> {
  const cached = bundledModHashes.get(path)
  if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) return cached.hash
  const hash = await hashFile(path, 'sha256')
  bundledModHashes.set(path, { size: info.size, mtimeMs: info.mtimeMs, hash })
  return hash
}

export function polarisConfigFile(mcVersion: string): string {
  const parts = stableVersion(mcVersion)
  if (parts === null) return ''
  const [major, minor, patch] = parts
  if (major === 26) {
    if (minor === 1) return POLARIS_CONFIG_261
    if (minor === 2) return POLARIS_CONFIG_262
    if (minor === 3) return POLARIS_CONFIG_OFFICIAL
    // 26.0 and 26.4+ have no verified build yet. Returning '' removes the
    // bundled jar instead of letting an untested adapter load.
    return ''
  }
  if (major !== 1 || minor !== 21 || patch < 1 || patch > 11) return ''
  // 1.21.9 changed mouse/key input to event objects; the modern screen covers
  // 1.21.9 through 1.21.11. 1.21.6 changed DrawContext text methods from int to
  // void, so 1.21.6-1.21.8 get their own build; the base jar only works up to
  // 1.21.5.
  if (patch >= 9) return POLARIS_CONFIG_MODERN
  if (patch >= 6) return POLARIS_CONFIG_1216
  return POLARIS_CONFIG_INTERMEDIARY
}

export function supportsInGameChat(mcVersion: string): boolean {
  const parts = stableVersion(mcVersion)
  if (parts === null) return false
  const [major, minor, patch] = parts
  if (major === 26) return minor >= 1 && minor <= 3
  if (major !== 1 || minor !== 21) return false
  return patch >= 1 && patch <= 11
}

export function polarisChatFile(mcVersion: string): string {
  const parts = stableVersion(mcVersion)
  if (parts === null || !supportsInGameChat(mcVersion)) return ''
  const [major, minor, patch] = parts
  if (major === 26) {
    if (minor === 1) return POLARIS_CHAT_261
    if (minor === 2) return POLARIS_CHAT_262
    if (minor === 3) return POLARIS_CHAT_OFFICIAL
    return ''
  }
  if (minor === 21 && patch >= 9 && patch <= 10) return POLARIS_CHAT_1219
  if (minor === 21 && patch >= 11) return POLARIS_CHAT_MODERN
  if (minor === 21 && patch >= 6) return POLARIS_CHAT_1216
  return POLARIS_CHAT_INTERMEDIARY
}

export class InstanceStore {
  /** Updated by AppServices when the in-game chat setting changes. */
  chatModEnabled = true
  /** Serializes read-modify-write operations per instance id. */
  private readonly locks = new Map<string, Promise<void>>()

  constructor(private readonly paths: Paths) {}

  private withLock<T>(id: string, task: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(id) ?? Promise.resolve()
    const run = previous.then(task, task)
    const tail = run.then(
      () => undefined,
      () => undefined
    )
    this.locks.set(id, tail)
    void tail.then(() => {
      if (this.locks.get(id) === tail) this.locks.delete(id)
    })
    return run
  }

  setChatModEnabled(enabled: boolean): void {
    this.chatModEnabled = enabled
  }

  dir(id: string): string {
    if (!isSafeSegment(id)) throw new Error('Invalid instance id')
    return join(this.paths.instances, id)
  }

  configPath(id: string): string {
    return join(this.dir(id), 'instance.json')
  }

  async list(isRunning: (id: string) => boolean): Promise<InstanceSummary[]> {
    let ids: string[] = []
    try {
      ids = await readdir(this.paths.instances)
    } catch {
      return []
    }
    const summaries = await Promise.all(
      ids.map(async (id): Promise<InstanceSummary | null> => {
        if (!isSafeSegment(id)) return null
        const config = await readJson<InstanceConfig | null>(this.configPath(id), null)
        if (!config) return null
        await this.syncPolarisConfig(config, false)
        const modFiles = await safeReaddir(join(this.dir(id), 'mods'))
        const [installed, diskBytes] = await Promise.all([
          this.isInstalled(config),
          this.diskBytes(id)
        ])
        return {
          ...config,
          modCount: modFiles.filter((file) => file.endsWith('.jar')).length,
          running: isRunning(id),
          installed,
          diskBytes
        }
      })
    )
    return summaries
      .filter((summary): summary is InstanceSummary => summary !== null)
      .sort((a, b) => (b.lastPlayed ?? b.createdAt) - (a.lastPlayed ?? a.createdAt))
  }

  /** Full trees are expensive to walk; reuse the last total while the layout holds. */
  private async diskBytes(id: string): Promise<number> {
    const dir = this.dir(id)
    const stamp = await dirStamp(dir)
    const cached = dirBytesCache.get(id)
    if (cached && cached.stamp === stamp && Date.now() - cached.at < DIR_BYTES_TTL_MS) return cached.bytes
    const bytes = await dirSize(dir)
    dirBytesCache.set(id, { stamp, at: Date.now(), bytes })
    return bytes
  }

  async listIds(): Promise<string[]> {
    try {
      const { readdir } = await import('node:fs/promises')
      const ids = await readdir(this.paths.instances)
      return ids.filter((id) => isSafeSegment(id))
    } catch {
      return []
    }
  }

  async get(id: string): Promise<InstanceConfig> {
    const config = await readJson<InstanceConfig | null>(this.configPath(id), null)
    if (!config) throw new Error(`Instance not found: ${id}`)
    return config
  }

  async create(input: CreateInstanceInput, settings: Settings, defaults: { memoryMb: number }): Promise<InstanceConfig> {
    assertSafeSegment(input.mcVersion, 'Minecraft version')
    if (input.loader !== 'vanilla' && input.loader !== 'fabric') throw new Error('Unsupported loader')
    const kind = input.kind === 'server' ? 'server' : 'game'
    const id = await this.uniqueId(input.name)
    const requestedMemory = Number(input.memoryMb ?? settings.memoryMb ?? defaults.memoryMb)
    const config: InstanceConfig = {
      id,
      name: input.name.trim() || (kind === 'server' ? 'New server' : 'New instance'),
      mcVersion: input.mcVersion,
      loader: input.loader,
      kind,
      createdAt: Date.now(),
      playtimeMs: 0,
      memoryMb: Math.min(32768, Math.max(1024, Math.round(Number.isFinite(requestedMemory) ? requestedMemory : defaults.memoryMb))),
      perfProfile: input.perfProfile ?? 'balanced',
      jvmPreset: 'aikar',
      customJvmArgs: '',
      width: 1280,
      height: 720,
      fullscreen: false,
      extraGameArgs: '',
      packs: input.packs ?? (kind === 'server' ? ['server'] : ['performance', 'qol']),
      autoUpdate: settings.autoUpdateMods,
      accent: pickAccent(id),
      notes: '',
      icon: input.icon,
      port: kind === 'server' ? clampPort(input.port) : undefined,
      eulaAccepted: kind === 'server' ? Boolean(input.eulaAccepted) : undefined,
      hosted: kind === 'server' ? Boolean(input.hosted) : undefined
    }
    return await this.withLock(id, async () => {
      await this.ensureLayout(id)
      await writeJson(this.configPath(id), config)
      await this.syncPolarisConfig(config, true)
      return config
    })
  }

  async update(id: string, patch: Partial<InstanceConfig>): Promise<InstanceConfig> {
    if (patch.mcVersion !== undefined) assertSafeSegment(patch.mcVersion, 'Minecraft version')
    if (patch.loaderVersion !== undefined) assertSafeSegment(patch.loaderVersion, 'Fabric loader version')
    if (patch.loader !== undefined && patch.loader !== 'vanilla' && patch.loader !== 'fabric') {
      throw new Error('Unsupported loader')
    }
    if (patch.kind !== undefined && patch.kind !== 'game' && patch.kind !== 'server') {
      throw new Error('Unsupported instance kind')
    }
    if (patch.port !== undefined) patch = { ...patch, port: clampPort(patch.port) }
    if (patch.memoryMb !== undefined) {
      patch = { ...patch, memoryMb: Math.min(32768, Math.max(1024, Math.round(Number(patch.memoryMb) || 2048))) }
    }
    return await this.withLock(id, async () => {
      const current = await this.get(id)
      const next: InstanceConfig = {
        ...current,
        ...patch,
        id: current.id,
        createdAt: current.createdAt
      }
      await writeJson(this.configPath(id), next)
      return next
    })
  }

  async remove(id: string): Promise<void> {
    await this.withLock(id, async () => {
      await rm(this.dir(id), { recursive: true, force: true })
      dirBytesCache.delete(id)
      const prefix = this.dir(id) + sep
      for (const key of bundledModHashes.keys()) {
        if (key.startsWith(prefix)) bundledModHashes.delete(key)
      }
    })
  }

  async ensureLayout(id: string): Promise<void> {
    const root = this.dir(id)
    for (const folder of ['mods', 'config', 'logs', 'saves', 'resourcepacks', 'shaderpacks', 'screenshots', 'natives']) {
      await ensureDir(join(root, folder))
    }
    await ensureServersDat(root)
  }

  /**
   * Install or migrate the bundled mods. Existing PolarisConfig installs are
   * upgraded; deleting it keeps it deleted. The chat companion follows the
   * user's in-game chat setting and is removed when that setting is off.
   */
  private async syncPolarisConfig(config: InstanceConfig, installIfMissing: boolean): Promise<void> {
    if (config.kind !== 'game' || config.loader !== 'fabric') return
    try {
      const { app } = await import('electron')
      const modsDir = join(this.dir(config.id), 'mods')
      const modFiles = await safeReaddir(modsDir)
      const configExisting = modFiles.filter((name) => POLARIS_CONFIG_PATTERN.test(name))
      // ".jar.disabled" is the launcher's per-instance mod toggle.
      const chatEntries = modFiles.filter((name) =>
        /^polaris-chat-.*\.jar(\.disabled)?$/i.test(name)
      )
      const chatExisting = chatEntries.filter((name) => !name.endsWith('.disabled'))
      const chatDisabled = chatEntries.some((name) => name.endsWith('.disabled'))
      const configDisabled = modFiles.some((name) => /^polaris-config-.*\.jar\.disabled$/i.test(name))
      const hasFabricApi = modFiles.some((name) => /^fabric-api-.*\.jar$/i.test(name))
      // 0.4.6 removed the config jar from 26.1/26.2 because no build existed.
      // Install the new adapters once for those existing instances; the marker
      // preserves the normal "deleted stays deleted" behavior afterwards.
      const marker = join(this.dir(config.id), NEWLY_SUPPORTED_MARKER)
      const migrating =
        !installIfMissing &&
        isNewlySupportedVersion(config.mcVersion) &&
        !configDisabled &&
        !(await pathExists(marker))
      const configName = polarisConfigFile(config.mcVersion)
      if (configName) {
        await this.syncBundledMod(
          app.getAppPath(),
          modsDir,
          configName,
          POLARIS_CONFIG_PATTERN,
          configExisting.length > 0 || installIfMissing || migrating
        )
        if (migrating && (await pathExists(join(modsDir, configName)))) {
          await writeFile(marker, '1')
        }
        if (installIfMissing && isNewlySupportedVersion(config.mcVersion) && (await pathExists(join(modsDir, configName)))) {
          await writeFile(marker, '1')
        }
      } else {
        // No verified build for this Minecraft version: remove the bundled
        // copy instead of leaving a jar Fabric will refuse to load.
        for (const name of configExisting) {
          await rm(join(modsDir, name), { force: true })
        }
      }

      if (
        !this.chatModEnabled ||
        !supportsInGameChat(config.mcVersion) ||
        !hasFabricApi ||
        chatDisabled
      ) {
        for (const name of chatExisting) {
          await rm(join(modsDir, name), { force: true })
        }
        return
      }

      // Instances created before 0.4.5 only carry PolarisConfig; they still
      // receive the chat companion once. Deleting both jars opts out.
      const chatBundled =
        chatExisting.length > 0 || installIfMissing || configExisting.length > 0 || migrating
      if (chatBundled) {
        await this.syncBundledMod(
          app.getAppPath(),
          modsDir,
          polarisChatFile(config.mcVersion),
          POLARIS_CHAT_PATTERN,
          true
        )
      }
    } catch {
      // Optional bundled mods; never block instance listing or creation.
    }
  }

  /** Copies the build that matches this instance and removes stale variants. */
  private async syncBundledMod(
    appPath: string,
    modsDir: string,
    sourceName: string,
    pattern: RegExp,
    installIfMissing: boolean
  ): Promise<void> {
    if (!sourceName) return
    const source = join(appPath, 'resources', 'mods', sourceName)
    if (!(await pathExists(source))) return
    const existing = (await safeReaddir(modsDir)).filter((name) => pattern.test(name))
    if (!existing.length && !installIfMissing) return

    const dest = join(modsDir, sourceName)
    const [sourceStat, destStat] = await Promise.all([
      stat(source),
      stat(dest).catch(() => null)
    ])
    let matches = false
    if (destStat && destStat.size === sourceStat.size) {
      // Cache only the immutable bundled source. The destination lives in a
      // user/mod-writable instance dir, so it is re-hashed every startup: a jar
      // replaced in place (same size/mtime) must never be trusted or keep
      // receiving a launch credential.
      matches = (await cachedHash(source, sourceStat)) === (await hashFile(dest, 'sha256'))
    }
    if (!matches) {
      await copyFile(source, dest)
    }
    for (const name of existing) {
      if (name !== sourceName) await rm(join(modsDir, name), { force: true })
    }
  }

  async isInstalled(config: InstanceConfig): Promise<boolean> {
    if (config.kind === 'server') {
      if (config.loader === 'fabric') {
        if (!config.loaderVersion) return false
        return pathExists(
          join(this.paths.versions, 'fabric-server', `fabric-server-${config.mcVersion}-${config.loaderVersion}.jar`)
        )
      }
      return pathExists(join(this.paths.versions, config.mcVersion, `${config.mcVersion}-server.jar`))
    }
    if (config.loader === 'fabric') {
      const profile = join(this.paths.versions, `fabric-loader-${config.loaderVersion ?? ''}-${config.mcVersion}`)
      return pathExists(profile)
    }
    return pathExists(join(this.paths.versions, config.mcVersion, `${config.mcVersion}.jar`))
  }

  private async uniqueId(name: string): Promise<string> {
    const base =
      name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 24) || 'instance'
    for (let attempt = 0; attempt < 10; attempt++) {
      const id = `${base}-${randomBytes(3).toString('hex')}`
      if (!(await pathExists(this.dir(id)))) return id
    }
    return `${base}-${Date.now().toString(36)}`
  }
}

async function safeReaddir(path: string): Promise<string[]> {
  try {
    return await readdir(path)
  } catch {
    return []
  }
}

const ACCENTS = ['#7c5cff', '#22d3ee', '#f472b6', '#34d399', '#fbbf24', '#fb7185']
function pickAccent(seed: string): string {
  let hash = 0
  for (const char of seed) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return ACCENTS[hash % ACCENTS.length]
}

function clampPort(value: number | undefined): number {
  const port = Math.round(Number(value ?? 25565))
  return Number.isFinite(port) && port >= 1024 && port <= 65535 ? port : 25565
}
