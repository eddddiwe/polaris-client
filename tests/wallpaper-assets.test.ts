import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { WALLPAPERS } from '../src/shared/appearance'

const builtIns = WALLPAPERS.filter((wallpaper) => wallpaper.id !== 'custom' && wallpaper.id !== 'none')

describe('built-in wallpaper assets', () => {
  for (const wallpaper of builtIns) {
    it(`ships a self-contained scene for ${wallpaper.id}`, () => {
      const asset = new URL(
        `../src/renderer/src/assets/wallpapers/${wallpaper.id}.svg`,
        import.meta.url
      )
      expect(existsSync(asset)).toBe(true)

      const svg = readFileSync(asset, 'utf8')
      expect(svg).toContain('<svg')
      // Wallpapers are trusted static art: no active content or remote loads.
      expect(svg).not.toMatch(/<script|<foreignObject|<image\b|\bhref=|javascript:/i)
    })
  }
})
