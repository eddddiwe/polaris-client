import { useEffect, useMemo, useState } from 'react'
import type { PackDefinition, PackModStatus } from '@shared/types'
import type { PolarisAPI } from '@shared/api'
import { summarizePack, type InstalledPackMod, type PackSummary } from './pack-state'

const TTL_MS = 5 * 60_000
const STATUS_DEADLINE_MS = 8_000
const cache = new Map<string, { at: number; statuses: PackModStatus[] }>()
const inflight = new Map<string, Promise<PackModStatus[]>>()
const generations = new Map<string, number>()

const keyOf = (instanceId: string, packId: string, gpuVendor: string): string =>
  `${instanceId}\u0000${packId}\u0000${gpuVendor}`

const bump = (key: string): void => {
  generations.set(key, (generations.get(key) ?? 0) + 1)
}

/** Drop cached status after an apply so unsupported members are re-evaluated. */
export function invalidatePackStatus(instanceId: string, packId?: string): void {
  const prefix = packId ? `${instanceId}\u0000${packId}\u0000` : `${instanceId}\u0000`
  for (const key of cache.keys()) {
    if (!key.startsWith(prefix)) continue
    bump(key)
    cache.delete(key)
  }
  for (const key of inflight.keys()) {
    if (!key.startsWith(prefix)) continue
    bump(key)
    inflight.delete(key)
  }
}

function cachedStatus(instanceId: string, packId: string, gpuVendor: string): PackModStatus[] | undefined {
  const key = keyOf(instanceId, packId, gpuVendor)
  const hit = cache.get(key)
  if (!hit) return undefined
  if (Date.now() - hit.at > TTL_MS) {
    cache.delete(key)
    return undefined
  }
  return hit.statuses
}

function loadStatus(
  api: PolarisAPI,
  instanceId: string,
  packId: string,
  gpuVendor: string
): Promise<PackModStatus[]> {
  const key = keyOf(instanceId, packId, gpuVendor)
  const existing = inflight.get(key)
  if (existing) return existing

  const generation = generations.get(key) ?? 0
  const request = api
    .packStatus(instanceId, packId)
    .then((statuses) => {
      // An apply can invalidate the key while this request is in flight.
      if ((generations.get(key) ?? 0) === generation) cache.set(key, { at: Date.now(), statuses })
      return statuses
    })
    .finally(() => {
      if (inflight.get(key) === request) inflight.delete(key)
    })

  inflight.set(key, request)
  return request
}

export interface PackRow {
  pack: PackDefinition
  enabled: boolean
  summary: PackSummary
}

/**
 * Pack rows with version-aware status. `api.packStatus` tells us which missing
 * members are genuinely installable and which were skipped because the exact
 * Minecraft version has no release. Without it, a complete install on a new
 * version would look permanently "Partial".
 */
export function usePackRows(
  api: PolarisAPI,
  instanceId: string | undefined,
  packs: PackDefinition[],
  mods: readonly InstalledPackMod[] | null | undefined,
  enabledPackIds: readonly string[] | undefined,
  gpuVendor: string
): PackRow[] {
  const [statuses, setStatuses] = useState<Record<string, PackModStatus[]>>({})

  useEffect(() => {
    if (!instanceId) {
      setStatuses({})
      return
    }
    let cancelled = false
    const initial: Record<string, PackModStatus[]> = {}
    for (const pack of packs) {
      const hit = cachedStatus(instanceId, pack.id, gpuVendor)
      if (hit) initial[pack.id] = hit
    }
    setStatuses(initial)

    for (const pack of packs) {
      const enabled = enabledPackIds?.includes(pack.id) ?? false
      const preliminary = summarizePack(pack, mods, enabled, gpuVendor)
      const relevant = enabled || preliminary.installed > 0
      const needsStatus =
        preliminary.state === 'checking' ||
        preliminary.state === 'partial' ||
        preliminary.state === 'pending' ||
        preliminary.state === 'unavailable'
      if (!relevant || !needsStatus || initial[pack.id]) continue

      // A slow Modrinth lookup must not leave the landing page on "Checking".
      const timer = window.setTimeout(() => {
        if (cancelled) return
        setStatuses((current) => (current[pack.id] ? current : { ...current, [pack.id]: [] }))
      }, STATUS_DEADLINE_MS)

      void loadStatus(api, instanceId, pack.id, gpuVendor)
        .then((result) => {
          if (cancelled) return
          // Replace a deadline fallback with the real status when it arrives.
          setStatuses((current) => ({ ...current, [pack.id]: result }))
        })
        .catch(() => {
          if (cancelled) return
          // Do not leave the card in "Checking" forever. An empty status list
          // falls back to the local install count (normally "Partial").
          setStatuses((current) => (current[pack.id] ? current : { ...current, [pack.id]: [] }))
        })
        .finally(() => window.clearTimeout(timer))
    }
    return () => {
      cancelled = true
    }
  }, [api, instanceId, packs, mods, enabledPackIds, gpuVendor])

  return useMemo(
    () =>
      packs.map((pack) => {
        const enabled = enabledPackIds?.includes(pack.id) ?? false
        return {
          pack,
          enabled,
          summary: summarizePack(pack, mods, enabled, gpuVendor, statuses[pack.id])
        }
      }),
    [packs, mods, enabledPackIds, gpuVendor, statuses]
  )
}
