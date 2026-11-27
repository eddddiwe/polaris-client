import { describe, expect, it } from 'vitest'
import { rangeFill } from '../src/renderer/src/components/rangeFill'

describe('rangeFill', () => {
  it('maps a range value to the filled track percentage', () => {
    expect(rangeFill(8192, 2048, 12288)).toEqual({ '--fill': '60%' })
    expect(rangeFill(2048, 2048, 12288)).toEqual({ '--fill': '0%' })
    expect(rangeFill(12288, 2048, 12288)).toEqual({ '--fill': '100%' })
  })

  it('never divides by zero and clamps the percentage', () => {
    expect(rangeFill(5, 5, 5)).toEqual({ '--fill': '0%' })
    expect(rangeFill(99, 0, 10)).toEqual({ '--fill': '100%' })
    expect(rangeFill(-99, 0, 10)).toEqual({ '--fill': '0%' })
  })
})
