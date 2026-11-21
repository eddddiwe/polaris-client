/**
 * Plain ESM helpers deployed on the relay VPS, outside the Electron bundle.
 * Keep this surface minimal; runtime validation lives in the Worker and the
 * relay itself.
 */
declare module '*.mjs' {
  export const PROXY_DOMAIN: string
  export const PROXY_NAME_RE: RegExp
  export const TUNNEL_GATEWAY: string
  export const TUNNEL_PORT_MIN: number
  export const TUNNEL_PORT_MAX: number
  export function mappedIpv4(address: string): string
  export function canonicalIpv6(address: string): string
  export function canonicalAddress(address: string): string
  export function isPublicAddress(address: string): boolean
  export function parsePublicAddresses(value: string): {
    addresses: string[]
    invalid: string[]
  }
  export function normalizeRoute(value: unknown): { name: string; host: string; port: number } | null
  export function normalizeHostedRoute(
    value: unknown
  ): { name: string; publicKey: string; remotePort: number } | null
  export function authorizedKeysLine(
    route: { name: string; publicKey: string; remotePort: number },
    gateway?: string
  ): string
  export function resolveHost(host: string): Promise<string[]>
  export function withTimeout<T>(promise: Promise<T>, ms: number, label?: string): Promise<T>
  export function diffRoutes(
    mappings: Record<string, string>,
    current: Map<string, string>,
    keep?: Set<string>
  ): { additions: { address: string; backend: string }[]; removals: string[] }
  export function buildMappings(
    routes: unknown,
    resolve?: (host: string) => Promise<string[]>,
    options?: {
      blockedAddresses?: Set<string>
      allowIpv6?: boolean
      resolveTimeoutMs?: number
      concurrency?: number
      deadline?: number
      tunnelGateway?: string
    }
  ): Promise<{
    mappings: Record<string, string>
    skipped: { name: string; reason: string }[]
    tunnelKeys: { name: string; publicKey: string; remotePort: number }[]
  }>
}
