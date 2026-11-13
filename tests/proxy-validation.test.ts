import { describe, expect, it } from 'vitest'
import {
  PROXY_DOMAIN,
  isPublicIpv4,
  normalizeProxyName,
  proxyAddress,
  validateProxyHost,
  validateProxyInput,
  validateProxyName,
  validateProxyPort
} from '../src/shared/proxy'

describe('proxy names', () => {
  it('accepts lowercase labels and strips a pasted public suffix', () => {
    expect(validateProxyName('myserver')).toBeNull()
    expect(validateProxyName('a-b')).toBeNull()
    expect(normalizeProxyName('  MyServer.EmberMC.site. ')).toBe('myserver')
    expect(proxyAddress('MyServer')).toBe(`myserver.${PROXY_DOMAIN}`)
  })

  it('rejects short, long, malformed, punycode and reserved names', () => {
    expect(validateProxyName('ab')).toMatch(/3-24/)
    expect(validateProxyName('a'.repeat(25))).toMatch(/3-24/)
    expect(validateProxyName('-server')).not.toBeNull()
    expect(validateProxyName('server-')).not.toBeNull()
    expect(validateProxyName('my--server')).not.toBeNull()
    expect(validateProxyName('xn--server')).not.toBeNull()
    expect(validateProxyName('admin')).toMatch(/reserved/)
    expect(validateProxyName('www')).toMatch(/reserved/)
  })
})

describe('proxy hosts', () => {
  it('accepts public IPv4 addresses and DNS hostnames', () => {
    expect(validateProxyHost('1.1.1.1')).toBeNull()
    expect(validateProxyHost('play.example.com')).toBeNull()
    expect(validateProxyHost('mc.example.co.uk.')).toBeNull()
  })

  it('rejects private, reserved, local and malformed targets', () => {
    for (const host of [
      'localhost',
      '127.0.0.1',
      '10.0.0.5',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.10',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      'server.internal',
      'router.local',
      'printer.lan',
      'example.test',
      'foo.embermc.site'
    ]) {
      expect(validateProxyHost(host), host).not.toBeNull()
    }
    expect(validateProxyHost('play.example.com:25565')).not.toBeNull()
    expect(validateProxyHost('https://play.example.com')).not.toBeNull()
    expect(validateProxyHost('2001:db8::1')).not.toBeNull()
    expect(validateProxyHost('not a host')).not.toBeNull()
    expect(validateProxyHost('999.1.1.1')).not.toBeNull()
    expect(validateProxyHost('192.168.1.256')).not.toBeNull()
  })

  it('classifies IPv4 ranges without trusting the regex alone', () => {
    expect(isPublicIpv4('8.8.8.8')).toBe(true)
    expect(isPublicIpv4('172.32.0.1')).toBe(true)
    expect(isPublicIpv4('172.15.0.1')).toBe(true)
    expect(isPublicIpv4('100.128.0.1')).toBe(true)
    expect(isPublicIpv4('192.169.0.1')).toBe(true)
    expect(isPublicIpv4('192.0.1.1')).toBe(true)
    expect(isPublicIpv4('198.20.0.1')).toBe(true)
    expect(isPublicIpv4('198.51.101.1')).toBe(true)
    expect(isPublicIpv4('203.0.114.1')).toBe(true)
    expect(isPublicIpv4('999.1.1.1')).toBe(false)
  })
})

describe('proxy ports and full input', () => {
  it('accepts normal Minecraft ports and rejects privileged or reserved ones', () => {
    expect(validateProxyPort(25565)).toBeNull()
    expect(validateProxyPort(25566)).toBeNull()
    expect(validateProxyPort(65535)).toBeNull()
    expect(validateProxyPort(22)).not.toBeNull()
    expect(validateProxyPort(80)).not.toBeNull()
    expect(validateProxyPort(3306)).not.toBeNull()
    expect(validateProxyPort(1023)).not.toBeNull()
    expect(validateProxyPort(65536)).not.toBeNull()
    expect(validateProxyPort(25565.5)).not.toBeNull()
  })

  it('returns the first error from the complete create input', () => {
    expect(
      validateProxyInput({ name: 'myserver', host: 'play.example.com', port: 25565 })
    ).toBeNull()
    expect(validateProxyInput({ name: 'admin', host: 'play.example.com', port: 25565 })).toMatch(
      /reserved/
    )
    expect(validateProxyInput({ name: 'myserver', host: '10.0.0.1', port: 25565 })).toMatch(
      /Private/
    )
    expect(validateProxyInput({ name: 'myserver', host: 'play.example.com', port: 80 })).toMatch(
      /above 1023/
    )
  })
})
