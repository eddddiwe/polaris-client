import { describe, expect, it } from 'vitest'
import {
  authorizedKeysLine,
  buildMappings,
  canonicalAddress,
  canonicalIpv6,
  diffRoutes,
  isPublicAddress,
  mappedIpv4,
  normalizeHostedRoute,
  normalizeRoute,
  parsePublicAddresses,
  withTimeout
} from '../website/relay/lib.mjs'

const ED25519_A =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEL8Uket6u64L2nAWXWCGWNI/b0le3wxkxzIILEmDoDP'
const ED25519_B =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKaE1C2kJO31P9D3WbqDvnBP7uLJmsXQiBejiJlgdRHH'

describe('relay address filtering', () => {
  it('accepts public addresses and rejects every reserved family', () => {
    expect(isPublicAddress('8.8.8.8')).toBe(true)
    expect(isPublicAddress('1.1.1.1')).toBe(true)
    expect(isPublicAddress('2606:4700:4700::1111')).toBe(true)

    for (const address of [
      '0.0.0.0',
      '10.0.0.1',
      '100.64.0.1',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.0.2.10',
      '192.168.1.1',
      '198.18.0.1',
      '198.51.100.1',
      '203.0.113.1',
      '224.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'ff02::1',
      '64:ff9b::7f00:1',
      '64:ff9b:1::a9fe:a9fe',
      '2001::1',
      '2001:db8::1',
      '2002::1',
      'fec0::1',
      '5f00::1',
      '::127.0.0.1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:192.168.1.1',
      '::ffff:0:127.0.0.1'
    ]) {
      expect(isPublicAddress(address), address).toBe(false)
    }
  })

  it('expands IPv4-mapped IPv6 literals before filtering', () => {
    expect(mappedIpv4('::ffff:127.0.0.1')).toBe('127.0.0.1')
    expect(mappedIpv4('::ffff:7f00:1')).toBe('127.0.0.1')
    expect(mappedIpv4('::ffff:0808:0808')).toBe('8.8.8.8')
    expect(mappedIpv4('2606:4700::1111')).toBe('')
  })

  it('canonicalizes equivalent IPv6 forms for self-target checks', () => {
    expect(canonicalIpv6('2606:4700:4700::1111')).toBe('2606:4700:4700:0:0:0:0:1111')
    expect(canonicalIpv6('2606:4700:4700:0:0:0:0:1111')).toBe(
      '2606:4700:4700:0:0:0:0:1111'
    )
    expect(canonicalAddress('::ffff:8.8.8.8')).toBe('8.8.8.8')
    expect(canonicalAddress('::ffff:808:808')).toBe('8.8.8.8')
    expect(canonicalAddress('2606:4700:4700::1111')).toBe(
      '2606:4700:4700:0:0:0:0:1111'
    )
    expect(isPublicAddress('::ffff:0:127.0.0.1')).toBe(false)
  })
})

describe('relay public address parsing', () => {
  it('canonicalizes literals and rejects hostnames', () => {
    expect(
      parsePublicAddresses('9.9.9.9, ::ffff:8.8.8.8, 2606:4700:4700::1111')
    ).toEqual({
      addresses: [
        '9.9.9.9',
        '8.8.8.8',
        '2606:4700:4700:0:0:0:0:1111'
      ],
      invalid: []
    })
    expect(parsePublicAddresses('mc.example.com, 1.1.1.1, 10.0.0.1')).toEqual({
      addresses: ['1.1.1.1'],
      invalid: ['mc.example.com', '10.0.0.1']
    })
  })
})

describe('relay route normalization', () => {
  it('rejects invalid names, hostnames and ports', () => {
    expect(normalizeRoute({ name: 'myserver', host: 'play.example.com', port: 25565 })).toEqual({
      name: 'myserver',
      host: 'play.example.com',
      port: 25565
    })
    expect(normalizeRoute({ name: 'my--server', host: 'play.example.com', port: 25565 })).toBeNull()
    expect(normalizeRoute({ name: 'myserver', host: 'localhost', port: 25565 })).toBeNull()
    expect(normalizeRoute({ name: 'myserver', host: 'play.example.com', port: 80 })).toBeNull()
    expect(normalizeRoute({ name: 'myserver', host: 'play.example.com', port: 70000 })).toBeNull()
    expect(normalizeRoute({ name: 'myserver', host: 'play.example.com:25565', port: 25565 })).toBeNull()
    expect(normalizeRoute({ name: 'myserver', host: '999.1.1.1', port: 25565 })).toBeNull()
    expect(normalizeRoute({ name: 'myserver', host: '192.168.1.256', port: 25565 })).toBeNull()
  })
})

describe('relay mapping build', () => {
  it('pins a public literal address and skips private or broken targets', async () => {
    const resolver = async (host: string): Promise<string[]> => {
      if (host === 'ipv4.example.com') return ['192.0.2.10', '8.8.8.8']
      if (host === 'ipv6.example.com') return ['2606:4700:4700::1111']
      if (host === 'private.example.com') return ['10.0.0.5']
      if (host === 'broken.example.com') throw new Error('dns')
      return [host]
    }

    const { mappings, skipped } = await buildMappings(
      [
        { name: 'alpha', host: 'ipv4.example.com', port: 25565 },
        { name: 'beta', host: 'ipv6.example.com', port: 25566 },
        { name: 'literal', host: '1.1.1.1', port: 25565 },
        { name: 'private', host: 'private.example.com', port: 25565 },
        { name: 'broken', host: 'broken.example.com', port: 25565 },
        { name: 'bad--name', host: '1.1.1.1', port: 25565 }
      ],
      resolver,
      { allowIpv6: true }
    )

    expect(mappings).toEqual({
      'alpha.embermc.site': '8.8.8.8:25565',
      'beta.embermc.site': '[2606:4700:4700:0:0:0:0:1111]:25566',
      'literal.embermc.site': '1.1.1.1:25565'
    })
    expect(skipped).toEqual([
      { name: 'private', reason: 'private-address' },
      { name: 'broken', reason: 'dns' },
      { name: 'bad--name', reason: 'invalid' }
    ])
  })

  it('returns an empty mapping set for a malformed feed', async () => {
    const { mappings, skipped } = await buildMappings(null, async () => ['8.8.8.8'])
    expect(mappings).toEqual({})
    expect(skipped).toEqual([])
  })

  it('skips the relay public address and DNS lookups that exceed the timeout', async () => {
    const resolver = async (host: string): Promise<string[]> => {
      if (host === 'relay.example.com') return ['8.8.8.8']
      if (host === 'slow.example.com') return new Promise(() => undefined)
      return ['1.1.1.1']
    }

    const { mappings, skipped } = await buildMappings(
      [
        { name: 'self', host: 'relay.example.com', port: 25565 },
        { name: 'slow', host: 'slow.example.com', port: 25565 },
        { name: 'okserver', host: 'ok.example.com', port: 25565 }
      ],
      resolver,
      { blockedAddresses: new Set(['8.8.8.8']), resolveTimeoutMs: 10 }
    )

    expect(mappings).toEqual({ 'okserver.embermc.site': '1.1.1.1:25565' })
    expect(skipped).toEqual([
      { name: 'self', reason: 'self-address' },
      { name: 'slow', reason: 'timeout' }
    ])
  })

  it('skips AAAA-only targets unless IPv6 is explicitly enabled', async () => {
    const resolver = async (): Promise<string[]> => ['2606:4700:4700::1111']
    const off = await buildMappings(
      [{ name: 'v6only', host: 'v6.example.com', port: 25565 }],
      resolver
    )
    expect(off.mappings).toEqual({})
    expect(off.skipped).toEqual([{ name: 'v6only', reason: 'ipv6-only' }])

    const on = await buildMappings(
      [{ name: 'v6only', host: 'v6.example.com', port: 25565 }],
      resolver,
      { allowIpv6: true }
    )
    expect(on.mappings).toEqual({
      'v6only.embermc.site': '[2606:4700:4700:0:0:0:0:1111]:25565'
    })
  })

  it('blocks mapped and expanded forms of the relay public address', async () => {
    const resolver = async (host: string): Promise<string[]> => {
      if (host === 'mapped.example.com') return ['::ffff:8.8.8.8']
      if (host === 'expanded.example.com') return ['2606:4700:4700:0:0:0:0:1111']
      return ['1.1.1.1']
    }
    const { mappings, skipped } = await buildMappings(
      [
        { name: 'mapped', host: 'mapped.example.com', port: 25565 },
        { name: 'expanded', host: 'expanded.example.com', port: 25565 }
      ],
      resolver,
      {
        blockedAddresses: new Set(['8.8.8.8', '2606:4700:4700::1111'])
      }
    )
    expect(mappings).toEqual({})
    expect(skipped).toEqual([
      { name: 'mapped', reason: 'self-address' },
      { name: 'expanded', reason: 'self-address' }
    ])
  })

  it('rejects a lookup that never settles', async () => {
    await expect(withTimeout(new Promise(() => undefined), 10, 'dns')).rejects.toThrow(
      'dns-timeout'
    )
  })
})

describe('relay route diff', () => {
  it('adds new or changed routes and removes only owned stale routes', () => {
    const desired = {
      'alpha.embermc.site': '8.8.8.8:25565',
      'beta.embermc.site': '1.1.1.1:25566',
      'new.embermc.site': '9.9.9.9:25565'
    }
    const current = new Map([
      ['alpha.embermc.site', '8.8.8.8:25565'],
      ['beta.embermc.site', '2.2.2.2:25566'],
      ['old.embermc.site', '3.3.3.3:25565'],
      ['manual.example.com', '4.4.4.4:25565']
    ])

    const { additions, removals } = diffRoutes(desired, current)

    expect(additions).toEqual([
      { address: 'beta.embermc.site', backend: '1.1.1.1:25566' },
      { address: 'new.embermc.site', backend: '9.9.9.9:25565' }
    ])
    expect(removals).toEqual(['old.embermc.site'])
  })

  it('keeps routes whose DNS lookup failed transiently', () => {
    const desired = {}
    const current = new Map([['kept.embermc.site', '8.8.8.8:25565']])
    const { removals } = diffRoutes(desired, current, new Set(['kept.embermc.site']))
    expect(removals).toEqual([])
  })
})

describe('relay hosted routes', () => {
  it('accepts only an allocated tunnel port and a valid ed25519 key', () => {
    expect(
      normalizeHostedRoute({ name: 'leo', publicKey: ED25519_A, remotePort: 30000 })
    ).toEqual({ name: 'leo', publicKey: ED25519_A, remotePort: 30000 })

    for (const route of [
      { name: 'leo', publicKey: ED25519_A, remotePort: 29999 },
      { name: 'leo', publicKey: ED25519_A, remotePort: 30100 },
      { name: 'leo', publicKey: ED25519_A, remotePort: 30000.5 },
      { name: 'leo', publicKey: 'ssh-rsa AAAAB3NzaC1yc2E=', remotePort: 30000 },
      { name: 'leo', publicKey: `${ED25519_A}\nssh-ed25519 breakout`, remotePort: 30000 },
      { name: 'bad--name', publicKey: ED25519_A, remotePort: 30000 }
    ]) {
      expect(normalizeHostedRoute(route)).toBeNull()
    }
  })

  it('maps hosted routes to the fixed tunnel gateway without DNS', async () => {
    let resolutions = 0
    const { mappings, skipped, tunnelKeys } = await buildMappings(
      [
        { name: 'leo', kind: 'hosted', publicKey: ED25519_A, remotePort: 30000 },
        { name: 'ada', kind: 'hosted', publicKey: ED25519_B, remotePort: 30001 },
        { name: 'proxy', host: '1.1.1.1', port: 25565 }
      ],
      async (host) => {
        resolutions += 1
        return [host]
      }
    )

    expect(resolutions).toBe(1)
    expect(mappings).toEqual({
      'leo.embermc.site': '172.28.0.1:30000',
      'ada.embermc.site': '172.28.0.1:30001',
      'proxy.embermc.site': '1.1.1.1:25565'
    })
    expect(skipped).toEqual([])
    expect(tunnelKeys).toEqual([
      { name: 'leo', publicKey: ED25519_A, remotePort: 30000 },
      { name: 'ada', publicKey: ED25519_B, remotePort: 30001 }
    ])
  })

  it('rejects duplicate keys and ports instead of writing ambiguous access', async () => {
    const { mappings, skipped, tunnelKeys } = await buildMappings(
      [
        { name: 'one', kind: 'hosted', publicKey: ED25519_A, remotePort: 30000 },
        { name: 'two', kind: 'hosted', publicKey: ED25519_A, remotePort: 30001 },
        { name: 'three', kind: 'hosted', publicKey: ED25519_B, remotePort: 30000 },
        { name: 'four', kind: 'hosted', publicKey: ED25519_B, remotePort: 30002 }
      ],
      async () => []
    )

    expect(mappings).toEqual({
      'one.embermc.site': '172.28.0.1:30000',
      'four.embermc.site': '172.28.0.1:30002'
    })
    expect(tunnelKeys.map((key) => key.name)).toEqual(['one', 'four'])
    expect(skipped).toEqual([
      { name: 'two', reason: 'duplicate-key' },
      { name: 'three', reason: 'duplicate-port' }
    ])
  })

  it('writes one restricted authorized_keys line per tunnel', () => {
    const line = authorizedKeysLine({ name: 'leo', publicKey: ED25519_A, remotePort: 30000 })
    expect(line).toBe(
      `no-agent-forwarding,no-pty,no-user-rc,no-X11-forwarding,permitlisten="172.28.0.1:30000" ${ED25519_A} polaris-leo`
    )
    expect(line).not.toContain('\n')
    expect(line).not.toContain('restrict')
  })
})
