import { describe, expect, it } from 'vitest'
import {
  SERVER_PROPERTY_DEFAULTS,
  normalizeServerProperties,
  parseServerProperties,
  serializeServerProperties,
  supportsServerSettingsEditor
} from '../src/shared/serverProperties'

describe('server.properties editing', () => {
  it('falls back to Minecraft defaults for missing or invalid values', () => {
    expect(parseServerProperties('')).toEqual(SERVER_PROPERTY_DEFAULTS)
    expect(
      parseServerProperties('difficulty=impossible\ngamemode=chaos\nmax-players=-4\nview-distance=99')
    ).toMatchObject({
      difficulty: 'easy',
      gamemode: 'survival',
      maxPlayers: 1,
      viewDistance: 32
    })
  })

  it('clamps a submitted patch', () => {
    expect(
      normalizeServerProperties({
        motd: 'hello\nworld',
        maxPlayers: 5000,
        viewDistance: 1,
        simulationDistance: 64,
        spawnProtection: -3
      })
    ).toMatchObject({
      motd: 'hello world',
      maxPlayers: 1000,
      viewDistance: 2,
      simulationDistance: 32,
      spawnProtection: 0
    })
  })

  it('rewrites supported keys while preserving comments, unknown keys and server-ip', () => {
    const content = [
      '# my server',
      'server-ip=127.0.0.1',
      'server-port=25565',
      'motd=Old MOTD',
      'view-distance=8',
      'custom-key=keep-me',
      ''
    ].join('\n')

    const next = parseServerProperties(content)
    next.motd = 'New MOTD'
    next.onlineMode = false
    next.whiteList = true
    const serialized = serializeServerProperties(content, next)

    expect(serialized).toContain('# my server')
    expect(serialized).toContain('server-ip=127.0.0.1')
    expect(serialized).toContain('server-port=25565')
    expect(serialized).toContain('custom-key=keep-me')
    expect(serialized).toContain('motd=New MOTD')
    expect(serialized).toContain('online-mode=false')
    expect(serialized).toContain('white-list=true')
    expect(serialized).not.toContain('enforce-whitelist')
    expect(serialized).toContain('view-distance=8')
    expect(serialized.endsWith('\n')).toBe(true)
    expect(serialized).not.toContain('\n\n#')
  })

  it('escapes backslashes so a MOTD cannot consume the following property', () => {
    const serialized = serializeServerProperties('', {
      ...SERVER_PROPERTY_DEFAULTS,
      motd: 'C:\\users\\'
    })
    expect(serialized).toContain('motd=C:\\\\users\\\\')
    const parsed = parseServerProperties(serialized)
    expect(parsed.motd).toBe('C:\\users\\')
    expect(parsed.difficulty).toBe('easy')
    expect(parseServerProperties(serialized)).toEqual(parsed)
  })

  it('reads Java escapes and is case-insensitive for booleans', () => {
    const parsed = parseServerProperties(
      'motd=\\u00A7cHello\nonline-mode=True\npvp=FALSE\nmax-players=\nspawn-protection='
    )
    expect(parsed.motd).toBe('§cHello')
    expect(parsed.onlineMode).toBe(true)
    expect(parsed.pvp).toBe(false)
    expect(parsed.maxPlayers).toBe(20)
    expect(parsed.spawnProtection).toBe(16)
  })

  it('is idempotent across a second save', () => {
    const first = serializeServerProperties('motd=Hello\nserver-port=25565\n', {
      ...SERVER_PROPERTY_DEFAULTS,
      motd: 'Hello'
    })
    const second = serializeServerProperties(first, parseServerProperties(first))
    expect(second).toBe(first)
  })

  it('writes only changed keys and keeps untouched legacy values intact', () => {
    const content = [
      'difficulty=3',
      'gamemode=1',
      'max-players=2000',
      'motd=\\u00A7aHello',
      ''
    ].join('\n')
    const parsed = parseServerProperties(content)
    const serialized = serializeServerProperties(content, parsed, ['motd'])

    expect(serialized).toContain('difficulty=3')
    expect(serialized).toContain('gamemode=1')
    expect(serialized).toContain('max-players=2000')
    expect(serialized).toContain('motd=\\u00a7aHello')
    // ASCII-only MOTD works with both ISO-8859-1 and UTF-8 readers.
    expect(/^[\x20-\x7E\r\n]*$/.test(serialized)).toBe(true)
  })

  it('gates the named-enum editor to Minecraft 1.14 and newer', () => {
    expect(supportsServerSettingsEditor('1.12.2')).toBe(false)
    expect(supportsServerSettingsEditor('1.13.2')).toBe(false)
    expect(supportsServerSettingsEditor('1.14')).toBe(true)
    expect(supportsServerSettingsEditor('1.21.11')).toBe(true)
    expect(supportsServerSettingsEditor('26.3')).toBe(true)
  })

  it('keeps CRLF files CRLF', () => {
    const serialized = serializeServerProperties(
      'motd=Old\r\nserver-port=25565\r\n',
      { ...SERVER_PROPERTY_DEFAULTS, motd: 'New' }
    )
    expect(serialized).toContain('\r\n')
    expect(serialized.split('\n').every((line) => line === '' || line.endsWith('\r'))).toBe(true)
  })
})
