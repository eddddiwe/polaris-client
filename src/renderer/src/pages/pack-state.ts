import type { PackDefinition, PackMod, PackModStatus } from '@shared/types'

/** The minimum a mod entry needs to answer "is this pack member present?". */
export type InstalledPackMod = {
  slug: string
  enabled: boolean
  source?: string
}

export type PackState = 'checking' | 'off' | 'partial' | 'installed' | 'active' | 'pending' | 'unavailable'

export interface PackSummary {
  installed: number
  total: number
  state: PackState
}

/**
 * Pack members that apply to this machine. Nvidium is deliberately skipped on
 * non-NVIDIA GPUs by the installer, so counting it as required would leave a
 * fully applied Performance Core permanently labelled "Partial".
 */
export function applicablePackMods(pack: PackDefinition, gpuVendor: string): PackMod[] {
  return pack.mods.filter((mod) => mod.requires !== 'nvidia' || /nvidia/i.test(gpuVendor))
}

/**
 * Honest pack status.
 *
 * - checking: instance detail (or version status) is not available yet.
 * - off: the pack is switched off and nothing from it is present.
 * - partial: at least one installable member is missing, or a member is disabled.
 * - pending: the pack is on but nothing from it is installed yet.
 * - installed: every installable member is present, but the pack is switched off.
 * - unavailable: every member is unsupported for this Minecraft version.
 * - active: every installable member is present and enabled, and the pack is on.
 *
 * `statuses` comes from `api.packStatus`; without it, missing members are
 * unknowable and an incomplete pack stays in `checking` instead of claiming
 * "Partial" for a version that simply has no release.
 */
export function summarizePack(
  pack: PackDefinition,
  mods: readonly InstalledPackMod[] | null | undefined,
  packEnabled: boolean,
  gpuVendor: string,
  statuses?: readonly PackModStatus[]
): PackSummary {
  const applicable = applicablePackMods(pack, gpuVendor)
  if (!mods) return { installed: 0, total: applicable.length, state: 'checking' }

  // Modpack imports carry source 'modpack'. Before a curated pack is applied,
  // those jars must not make it look partially installed just because a slug
  // matches. Once the pack is on, the jars satisfy it and count normally.
  const bySlug = new Map<string, boolean>()
  for (const mod of mods) {
    if (!packEnabled && mod.source === 'modpack') continue
    bySlug.set(mod.slug, (bySlug.get(mod.slug) ?? false) || mod.enabled)
  }

  const unsupported = statuses
    ? new Set(statuses.filter((status) => status.state === 'unsupported').map((status) => status.slug))
    : null
  const required = unsupported ? applicable.filter((mod) => !unsupported.has(mod.slug)) : applicable
  const total = required.length

  let installed = 0
  let enabled = 0
  for (const entry of required) {
    const isEnabled = bySlug.get(entry.slug)
    if (isEnabled === undefined) continue
    installed += 1
    if (isEnabled) enabled += 1
  }

  if (total > 0 && installed === total) {
    if (!packEnabled) return { installed, total, state: 'installed' }
    return { installed, total, state: enabled === total ? 'active' : 'partial' }
  }
  if (installed === 0) {
    if (packEnabled && statuses && total === 0) return { installed, total, state: 'unavailable' }
    if (packEnabled) return { installed, total, state: 'pending' }
    return { installed, total, state: 'off' }
  }
  // Some members are present, but the missing ones are not yet classified.
  if (!statuses) return { installed, total, state: 'checking' }
  return { installed, total, state: 'partial' }
}
