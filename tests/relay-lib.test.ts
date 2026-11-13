import { describe, expect, it } from 'vitest'
import {
  buildMappings,
  canonicalAddress,
  canonicalIpv6,
  diffRoutes,
  isPublicAddress,
  mappedIpv4,
  normalizeRoute,
  parsePublicAddresses,
  withTimeout
} from '../website/relay/lib.mjs'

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
