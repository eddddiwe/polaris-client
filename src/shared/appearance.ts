import type { WallpaperPreset } from './types'

export interface WallpaperOption {
  id: WallpaperPreset
  name: string
  blurb: string
}

export const WALLPAPERS: WallpaperOption[] = [
  { id: 'aurora', name: 'Aurora', blurb: 'Slow polar light over deep space.' },
  { id: 'nebula', name: 'Nebula', blurb: 'A violet and cyan cloud lit from within.' },
  { id: 'starfield', name: 'Starfield', blurb: 'Quiet drift through a dense star field.' },
  { id: 'grid', name: 'Night Grid', blurb: 'Synthwave horizon over a neon grid.' },
  { id: 'custom', name: 'Your media', blurb: 'A direct GIF, WebP or MP4 link.' },
  { id: 'none', name: 'None', blurb: 'Keep the original midnight gradient.' }
]

export const ACCENTS = ['#8b5cf6', '#22d3ee', '#f472b6', '#34d399', '#fbbf24', '#fb7185']

export const ACCENT_LABELS: Record<string, string> = {
  '#8b5cf6': 'Nebula',
  '#22d3ee': 'Ion',
  '#f472b6': 'Nova',
  '#34d399': 'Aurora',
  '#fbbf24': 'Solar',
  '#fb7185': 'Ember'
}

/** "#7c5cff" -> "124, 92, 255" for use in rgba(var(--tint-rgb), a) rails. */
export function hexRgb(hex: string): string {
  const m = /^#([0-9a-fA-F]{6})$/.exec(hex.trim())
  if (!m) return '124, 92, 255'
  const n = Number.parseInt(m[1], 16)
  return `${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}`
}

/**
 * WCAG-aware ink for accent fills: gamma-linearize the channels, then pick
 * whichever candidate (white or near-black) has the higher contrast against
 * the accent surface.
 */
export function accentInk(accent: string): string {
  const linear = hexRgb(accent)
    .split(',')
    .map((part) => Number(part) / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)))
  const luma = 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]
  const contrast = (l1: number, l2: number): number =>
    (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
  const onWhite = contrast(luma, 1)
  const onInk = contrast(luma, 0.002108)
  return onInk > onWhite ? '#05070c' : '#ffffff'
}

export function wallpaperLabel(id: WallpaperPreset): string {
  return WALLPAPERS.find((item) => item.id === id)?.name ?? 'Aurora'
}
