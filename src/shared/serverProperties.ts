import type { ServerProperties } from './types'

export const SERVER_PROPERTY_DEFAULTS: ServerProperties = {
  motd: 'A Minecraft Server',
  difficulty: 'easy',
  gamemode: 'survival',
  maxPlayers: 20,
  viewDistance: 10,
  simulationDistance: 10,
  onlineMode: true,
  pvp: true,
  whiteList: false,
  allowFlight: false,
  enableCommandBlock: false,
  spawnProtection: 16
}

const DIFFICULTIES = new Set(['peaceful', 'easy', 'normal', 'hard'])
const GAMEMODES = new Set(['survival', 'creative', 'adventure', 'spectator'])

/** Named difficulty/gamemode enums and modern properties start at 1.14. */
export function supportsServerSettingsEditor(mcVersion: string): boolean {
  const match = /^(\d+)\.(\d+)/.exec(String(mcVersion || ''))
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  return major > 1 || (major === 1 && minor >= 14)
}

function integer(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Math.round(Number(value))
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, parsed))
}

function boolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase()
    if (lower === 'true') return true
    if (lower === 'false') return false
  }
  return fallback
}

function optionalBoolean(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined
  const lower = value.trim().toLowerCase()
  if (lower === 'true') return true
  if (lower === 'false') return false
  return undefined
}

function optionalInteger(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function motd(value: unknown): string {
  // Real control characters cannot survive a properties file. Backslashes are
  // escaped on write and unescaped on read.
  return String(value ?? SERVER_PROPERTY_DEFAULTS.motd)
    .replace(/[\r\n\u0000]+/g, ' ')
    .slice(0, 256)
}

/** Escape a value for Java's properties reader (only our MOTD needs it). */
function escapePropertyValue(value: string): string {
  // Non-ASCII as \uXXXX works for both ISO-8859-1 (pre-1.20) and UTF-8
  // (1.20+) readers. Backslashes are doubled so a trailing one cannot
  // continue onto the next property line.
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/[^\x20-\x7E]/g, (char) => {
      return `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
    })
  return escaped.startsWith(' ') ? `\\${escaped}` : escaped
}

/** Reverse Java properties escaping for a value we wrote or a hand-edited MOTD. */
function unescapePropertyValue(value: string): string {
  let result = ''
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]
    if (char !== '\\') {
      result += char
      continue
    }
    const next = value[index + 1]
    if (next === undefined) {
      result += '\\'
      continue
    }
    if (next === '\\') {
      result += '\\'
      index += 1
      continue
    }
    if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(value.slice(index + 2, index + 6))) {
      result += String.fromCharCode(Number.parseInt(value.slice(index + 2, index + 6), 16))
      index += 5
      continue
    }
    if (next === 'n') {
      result += ' '
      index += 1
      continue
    }
    if (next === 't') {
      result += '\t'
      index += 1
      continue
    }
    if (next === 'r' || next === 'f') {
      result += ' '
      index += 1
      continue
    }
    // Covers "\ " and unknown escapes; Java drops the backslash.
    result += next
    index += 1
  }
  return result
}

/** Clamp an untrusted patch into the values the server actually accepts. */
export function normalizeServerProperties(
  input: Partial<ServerProperties>
): ServerProperties {
  const difficulty = String(input.difficulty ?? SERVER_PROPERTY_DEFAULTS.difficulty)
  const gamemode = String(input.gamemode ?? SERVER_PROPERTY_DEFAULTS.gamemode)
  return {
    motd: motd(input.motd ?? SERVER_PROPERTY_DEFAULTS.motd),
    difficulty: DIFFICULTIES.has(difficulty)
      ? (difficulty as ServerProperties['difficulty'])
      : SERVER_PROPERTY_DEFAULTS.difficulty,
    gamemode: GAMEMODES.has(gamemode)
      ? (gamemode as ServerProperties['gamemode'])
      : SERVER_PROPERTY_DEFAULTS.gamemode,
    maxPlayers: integer(input.maxPlayers, SERVER_PROPERTY_DEFAULTS.maxPlayers, 1, 1000),
    viewDistance: integer(input.viewDistance, SERVER_PROPERTY_DEFAULTS.viewDistance, 2, 32),
    simulationDistance: integer(
      input.simulationDistance,
      SERVER_PROPERTY_DEFAULTS.simulationDistance,
      2,
      32
    ),
    onlineMode: boolean(input.onlineMode, SERVER_PROPERTY_DEFAULTS.onlineMode),
    pvp: boolean(input.pvp, SERVER_PROPERTY_DEFAULTS.pvp),
    whiteList: boolean(input.whiteList, SERVER_PROPERTY_DEFAULTS.whiteList),
    allowFlight: boolean(input.allowFlight, SERVER_PROPERTY_DEFAULTS.allowFlight),
    enableCommandBlock: boolean(
      input.enableCommandBlock,
      SERVER_PROPERTY_DEFAULTS.enableCommandBlock
    ),
    spawnProtection: integer(
      input.spawnProtection,
      SERVER_PROPERTY_DEFAULTS.spawnProtection,
      0,
      1000
    )
  }
}

function propertyMap(content: string): Map<string, string> {
  const values = new Map<string, string>()
  for (const line of String(content || '').split(/\r?\n/)) {
    const match = /^[ \t]*([^#=\s][^=]*?)[ \t]*=(.*)$/.exec(line)
    if (!match) continue
    values.set(match[1].trim(), match[2].trim())
  }
  return values
}

/** Read the supported subset, keeping Minecraft's defaults for missing keys. */
export function parseServerProperties(content: string): ServerProperties {
  const values = propertyMap(content)
  return normalizeServerProperties({
    motd: values.has('motd') ? unescapePropertyValue(values.get('motd') || '') : undefined,
    difficulty: values.get('difficulty') as ServerProperties['difficulty'] | undefined,
    gamemode: values.get('gamemode') as ServerProperties['gamemode'] | undefined,
    maxPlayers: optionalInteger(values.get('max-players')),
    viewDistance: optionalInteger(values.get('view-distance')),
    simulationDistance: optionalInteger(values.get('simulation-distance')),
    onlineMode: optionalBoolean(values.get('online-mode')),
    pvp: optionalBoolean(values.get('pvp')),
    whiteList: optionalBoolean(values.get('white-list')),
    allowFlight: optionalBoolean(values.get('allow-flight')),
    enableCommandBlock: optionalBoolean(values.get('enable-command-block')),
    spawnProtection: optionalInteger(values.get('spawn-protection'))
  })
}

const PROPERTY_KEYS: Record<keyof ServerProperties, string> = {
  motd: 'motd',
  difficulty: 'difficulty',
  gamemode: 'gamemode',
  maxPlayers: 'max-players',
  viewDistance: 'view-distance',
  simulationDistance: 'simulation-distance',
  onlineMode: 'online-mode',
  pvp: 'pvp',
  whiteList: 'white-list',
  allowFlight: 'allow-flight',
  enableCommandBlock: 'enable-command-block',
  spawnProtection: 'spawn-protection'
}

/**
 * Rewrite only the supported keys. Comments, ordering, unknown settings and
 * `server-ip` (the hosted loopback binding) are preserved. Pass `only` to
 * update just the user's changed fields.
 */
export function serializeServerProperties(
  content: string,
  properties: ServerProperties,
  only?: (keyof ServerProperties)[]
): string {
  const normalized = normalizeServerProperties(properties)
  const allWanted: Record<string, string> = {
    motd: escapePropertyValue(normalized.motd),
    difficulty: normalized.difficulty,
    gamemode: normalized.gamemode,
    'max-players': String(normalized.maxPlayers),
    'view-distance': String(normalized.viewDistance),
    'simulation-distance': String(normalized.simulationDistance),
    'online-mode': String(normalized.onlineMode),
    pvp: String(normalized.pvp),
    'white-list': String(normalized.whiteList),
    'allow-flight': String(normalized.allowFlight),
    'enable-command-block': String(normalized.enableCommandBlock),
    'spawn-protection': String(normalized.spawnProtection)
  }
  const wanted = only
    ? Object.fromEntries(
        only
          .map((key) => PROPERTY_KEYS[key])
          .filter((key): key is string => Boolean(key) && Object.hasOwn(allWanted, key))
          .map((key) => [key, allWanted[key]])
      )
    : allWanted
  const source = String(content || '')
  const newline = source.includes('\r\n') ? '\r\n' : '\n'
  const lines = source ? source.split(/\r?\n/) : []
  const seen = new Set<string>()
  const next = lines.map((line) => {
    const match = /^([ \t]*)([^#=\s][^=]*?)[ \t]*=(.*)$/.exec(line)
    if (!match) return line
    const key = match[2].trim()
    if (!Object.hasOwn(wanted, key)) return line
    seen.add(key)
    return `${match[1]}${key}=${wanted[key]}`
  })
  while (next.length > 0 && next[next.length - 1].trim() === '') next.pop()
  for (const [key, value] of Object.entries(wanted)) {
    if (!seen.has(key)) next.push(`${key}=${value}`)
  }
  return `${next.join(newline)}${newline}`
}
