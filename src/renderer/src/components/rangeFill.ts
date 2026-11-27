import type { CSSProperties } from 'react'

/** CSS custom property for a range input's filled track. */
export function rangeFill(value: number, min: number, max: number): CSSProperties {
  const ratio = (value - min) / Math.max(1, max - min)
  const percent = Math.max(0, Math.min(100, Math.round(ratio * 100)))
  return { '--fill': `${percent}%` } as CSSProperties
}
