import { describe, expect, it } from 'vitest'
import { ACCENTS, accentInk, hexRgb } from '../src/shared/appearance'

function relLuma(hex: string): number {
  const m = /^#([0-9a-fA-F]{6})$/.exec(hex)
  if (!m) return 0
  const n = Number.parseInt(m[1], 16)
  return [((n >> 16) & 255), ((n >> 8) & 255), (n & 255)]
    .map((v) => v / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
    .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0)
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [relLuma(a), relLuma(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

describe('appearance ink math', () => {
  it('hexRgb maps every palette accent to the tint rail', () => {
    expect(hexRgb('#7c5cff')).toBe('124, 92, 255')
    expect(hexRgb('#8b5cf6')).toBe('139, 92, 246')
    expect(hexRgb('#22d3ee')).toBe('34, 211, 238')
    expect(hexRgb('#fbbf24')).toBe('251, 191, 36')
  })

  it('hexRgb falls back to the default tint for malformed values', () => {
    expect(hexRgb('not-a-color')).toBe('124, 92, 255')
    expect(hexRgb('')).toBe('124, 92, 255')
    expect(hexRgb('#abc')).toBe('124, 92, 255')
    expect(hexRgb('#7c5cffgg')).toBe('124, 92, 255')
  })

  it('accentInk meets AA contrast for every shipped accent and the default', () => {
    for (const accent of [...ACCENTS, '#7c5cff']) {
      expect(accentInk(accent)).toBe('#05070c')
      expect(contrast(accentInk(accent), accent)).toBeGreaterThanOrEqual(4.5)
    }
  })
})
