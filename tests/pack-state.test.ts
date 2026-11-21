import { describe, expect, it } from 'vitest'
import { PACKS } from '@shared/packs'
import type { PackDefinition, PackModStatus } from '@shared/types'
import { applicablePackMods, summarizePack } from '../src/renderer/src/pages/pack-state'

const performance = PACKS.find((pack) => pack.id === 'performance')!
const server = PACKS.find((pack) => pack.id === 'server')!

const modsFor = (pack: PackDefinition, enabled = true) =>
  pack.mods.map((mod) => ({ slug: mod.slug, enabled, source: pack.id }))

const statusesFor = (
  pack: PackDefinition,
  installed: ReadonlySet<string>,
  unsupported: ReadonlySet<string> = new Set()
): PackModStatus[] =>
  pack.mods.map((mod) => ({
    slug: mod.slug,
    name: mod.name,
    note: mod.note,
    state: installed.has(mod.slug) ? 'installed' : unsupported.has(mod.slug) ? 'unsupported' : 'available'
  }))

const slugs = (pack: PackDefinition): Set<string> => new Set(pack.mods.map((mod) => mod.slug))

describe('summarizePack', () => {
  it('treats NVIDIA-gated members as not required on other GPUs', () => {
    const applicable = applicablePackMods(performance, 'AMD')
    expect(applicable.some((mod) => mod.slug === 'nvidium')).toBe(false)
    expect(applicable).toHaveLength(performance.mods.length - 1)

    const mods = modsFor(performance).filter((mod) => mod.slug !== 'nvidium')
    const statuses = statusesFor(performance, slugs(performance))
    expect(summarizePack(performance, mods, true, 'AMD', statuses)).toEqual({
      installed: applicable.length,
      total: applicable.length,
      state: 'active'
    })
  })

  it('requires Nvidium on NVIDIA GPUs', () => {
    const applicable = applicablePackMods(performance, 'NVIDIA')
    expect(applicable.some((mod) => mod.slug === 'nvidium')).toBe(true)

    const mods = modsFor(performance).filter((mod) => mod.slug !== 'nvidium')
    const installed = new Set(mods.map((mod) => mod.slug))
    expect(summarizePack(performance, mods, true, 'NVIDIA', statusesFor(performance, installed))).toMatchObject({
      installed: applicable.length - 1,
      total: applicable.length,
      state: 'partial'
    })
  })

  it('ignores members the current Minecraft version cannot install', () => {
    const applicable = applicablePackMods(performance, 'NVIDIA')
    const installed = new Set(applicable.slice(0, 14).map((mod) => mod.slug))
    const unsupported = new Set(applicable.slice(14).map((mod) => mod.slug))
    const mods = modsFor(performance).filter((mod) => installed.has(mod.slug))

    expect(
      summarizePack(performance, mods, true, 'NVIDIA', statusesFor(performance, installed, unsupported))
    ).toEqual({ installed: 14, total: 14, state: 'active' })
  })

  it('stays partial while an installable member is missing', () => {
    const installed = new Set(performance.mods.slice(0, 3).map((mod) => mod.slug))
    const mods = modsFor(performance).filter((mod) => installed.has(mod.slug))
    expect(summarizePack(performance, mods, true, 'NVIDIA', statusesFor(performance, installed))).toMatchObject({
      installed: 3,
      total: performance.mods.length,
      state: 'partial'
    })
  })

  it('reports unavailable when every member is unsupported', () => {
    const all = new Set(performance.mods.map((mod) => mod.slug))
    expect(summarizePack(performance, [], true, 'NVIDIA', statusesFor(performance, new Set(), all))).toMatchObject({
      installed: 0,
      total: 0,
      state: 'unavailable'
    })
  })

  it('does not call a pack active while one of its mods is disabled', () => {
    const mods = modsFor(performance).map((mod) => (mod.slug === 'sodium' ? { ...mod, enabled: false } : mod))
    const installed = new Set(mods.map((mod) => mod.slug))
    expect(summarizePack(performance, mods, true, 'NVIDIA', statusesFor(performance, installed)).state).toBe('partial')
  })

  it('does not call a pack active while it is switched off', () => {
    const mods = modsFor(performance)
    const installed = new Set(mods.map((mod) => mod.slug))
    expect(summarizePack(performance, mods, false, 'NVIDIA', statusesFor(performance, installed)).state).toBe('installed')
  })

  it('does not count modpack imports before the curated pack is applied', () => {
    const mods = modsFor(performance).map((mod) => ({ ...mod, source: 'modpack' }))
    expect(summarizePack(performance, mods, false, 'NVIDIA')).toEqual({
      installed: 0,
      total: performance.mods.length,
      state: 'off'
    })
  })

  it('counts modpack jars once the curated pack is applied', () => {
    const mods = modsFor(performance).map((mod) => ({ ...mod, source: 'modpack' }))
    const installed = slugs(performance)
    expect(summarizePack(performance, mods, true, 'NVIDIA', statusesFor(performance, installed)).state).toBe('active')
  })

  it('keeps failed lookups required instead of treating them as unsupported', () => {
    const installed = new Set(performance.mods.slice(0, 3).map((mod) => mod.slug))
    const mods = modsFor(performance).filter((mod) => installed.has(mod.slug))
    const statuses = performance.mods.map((mod) => ({
      slug: mod.slug,
      name: mod.name,
      note: mod.note,
      state: installed.has(mod.slug) ? ('installed' as const) : ('failed' as const)
    }))
    expect(summarizePack(performance, mods, true, 'NVIDIA', statuses)).toMatchObject({
      installed: 3,
      total: performance.mods.length,
      state: 'partial'
    })
  })

  it('counts a fully installed pack without duplicates', () => {
    const mods = [...modsFor(server), ...modsFor(server)]
    const installed = slugs(server)
    expect(summarizePack(server, mods, true, 'AMD', statusesFor(server, installed))).toEqual({
      installed: server.mods.length,
      total: server.mods.length,
      state: 'active'
    })
  })

  it('lets any enabled duplicate represent the slug', () => {
    const mods = [...modsFor(server, false), ...modsFor(server, true)]
    const installed = slugs(server)
    expect(summarizePack(server, mods, true, 'AMD', statusesFor(server, installed)).state).toBe('active')
  })

  it('stays checking until detail and version status are known', () => {
    expect(summarizePack(performance, null, false, 'NVIDIA').state).toBe('checking')
    expect(summarizePack(performance, modsFor(performance).slice(0, 2), false, 'NVIDIA').state).toBe('checking')
    expect(summarizePack(performance, [], false, 'NVIDIA').state).toBe('off')
  })
})
