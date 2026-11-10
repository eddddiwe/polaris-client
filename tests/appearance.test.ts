import { describe, expect, it } from 'vitest'
import { ACCENTS, accentInk, hexRgb } from '../src/shared/appearance'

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

  it('accentInk picks dark ink on bright accents', () => {
    for (const bright of ['#22d3ee', '#fbbf24', '#34d399']) {
      expect(accentInk(bright)).toBe('#0c0f16')
    }
  })

  it('accentInk pins dark ink for every shipped accent and the default', () => {
    // The gradients are built for dark ink; a white-ink accent would regress
    // the primary CTA below AA.
    for (const accent of [...ACCENTS, '#7c5cff']) {
      expect(accentInk(accent)).toBe('#0c0f16')
    }
  })
})
