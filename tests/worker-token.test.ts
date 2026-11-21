import { describe, expect, it } from 'vitest'
// @ts-ignore The Worker is a plain ESM module, intentionally outside the app tsconfig.
import { verifyMinecraftToken } from '../website/api/worker.js'

const MC_UUID = '0ddfba13-36f3-4b1b-8aee-0e6b0bdae974'

function base64url(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url')
}

async function signedToken(
  privateKey: CryptoKey,
  patch: Record<string, unknown> = {}
): Promise<string> {
  const header = base64url(JSON.stringify({ alg: 'RS256', kid: 'test' }))
  const payload = base64url(
    JSON.stringify({
      iss: 'authentication',
      exp: Math.floor(Date.now() / 1000) + 3600,
      nbf: Math.floor(Date.now() / 1000) - 60,
      profiles: { mc: MC_UUID },
      pfd: [{ type: 'mc', id: MC_UUID, name: 'Ledrinkoss' }],
      ...patch
    })
  )
  const data = new TextEncoder().encode(`${header}.${payload}`)
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, data)
  return `${header}.${payload}.${Buffer.from(signature).toString('base64url')}`
}

describe('verifyMinecraftToken', () => {
  it('accepts a signed token and extracts the Minecraft profile', async () => {
    const pair = await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256'
      },
      true,
      ['sign', 'verify']
    )
    const spki = Buffer.from(await crypto.subtle.exportKey('spki', pair.publicKey)).toString('base64')
    const token = await signedToken(pair.privateKey)

    expect(await verifyMinecraftToken(token, [spki])).toEqual({
      ok: true,
      uuid: MC_UUID,
      name: 'Ledrinkoss'
    })
  })

  it('rejects a token signed by a different key', async () => {
    const pair = await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256'
      },
      true,
      ['sign', 'verify']
    )
    const other = await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256'
      },
      true,
      ['sign', 'verify']
    )
    const spki = Buffer.from(await crypto.subtle.exportKey('spki', other.publicKey)).toString('base64')
    const token = await signedToken(pair.privateKey)

    expect(await verifyMinecraftToken(token, [spki])).toEqual({ ok: false, reason: 'signature' })
  })

  it('rejects expired and malformed tokens', async () => {
    const pair = await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256'
      },
      true,
      ['sign', 'verify']
    )
    const spki = Buffer.from(await crypto.subtle.exportKey('spki', pair.publicKey)).toString('base64')
    const expired = await signedToken(pair.privateKey, { exp: Math.floor(Date.now() / 1000) - 120 })
    const wrongIssuer = await signedToken(pair.privateKey, { iss: 'other' })
    const noProfile = await signedToken(pair.privateKey, { profiles: {} })
    const stringExpiry = await signedToken(pair.privateKey, { exp: String(Math.floor(Date.now() / 1000) + 3600) })
    const malformedSignature = `${(await signedToken(pair.privateKey)).split('.').slice(0, 2).join('.')}.!!!`

    expect(await verifyMinecraftToken(expired, [spki])).toEqual({ ok: false, reason: 'expired' })
    expect(await verifyMinecraftToken(wrongIssuer, [spki])).toEqual({ ok: false, reason: 'invalid' })
    expect(await verifyMinecraftToken(noProfile, [spki])).toEqual({ ok: false, reason: 'invalid' })
    expect(await verifyMinecraftToken(stringExpiry, [spki])).toEqual({ ok: false, reason: 'expired' })
    expect(await verifyMinecraftToken(malformedSignature, [spki])).toEqual({ ok: false, reason: 'invalid' })
    expect(await verifyMinecraftToken('not-a-token', [spki])).toEqual({ ok: false, reason: 'invalid' })
  })

  it('reports unusable keys separately from a bad signature', async () => {
    const pair = await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256'
      },
      true,
      ['sign', 'verify']
    )
    const token = await signedToken(pair.privateKey)
    expect(await verifyMinecraftToken(token, ['not-a-public-key'])).toEqual({ ok: false, reason: 'keys' })
  })

  it('uses the matching Minecraft profile entry for the display name', async () => {
    const pair = await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256'
      },
      true,
      ['sign', 'verify']
    )
    const spki = Buffer.from(await crypto.subtle.exportKey('spki', pair.publicKey)).toString('base64')
    const token = await signedToken(pair.privateKey, {
      pfd: [
        { type: 'xbl', id: '00000000-0000-4000-8000-000000000000', name: 'Gamertag' },
        { type: 'mc', id: MC_UUID, name: 'Ledrinkoss' }
      ]
    })

    expect(await verifyMinecraftToken(token, [spki])).toMatchObject({ ok: true, name: 'Ledrinkoss' })
  })
})
