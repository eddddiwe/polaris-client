import type { CreateProxyInput } from './types'

/** Public suffix for every relayed Minecraft address. */
export const PROXY_DOMAIN = 'embermc.site'
export const PROXY_DEFAULT_PORT = 25565
export const PROXY_MAX_ROUTES = 5
export const PROXY_NAME_MIN = 3
export const PROXY_NAME_MAX = 24

/** Lowercase labels only: no leading/trailing hyphen, no double dots. */
export const PROXY_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{1,22}[a-z0-9])$/

/**
 * Names that would collide with infrastructure, look official, or invite
 * phishing. Kept in sync with the Worker's own list (the Worker is the
 * authority; this copy exists so the form can fail before a round trip).
 */
export const PROXY_RESERVED_NAMES = new Set([
  'abuse',
  'account',
  'accounts',
  'admin',
  'administrator',
  'api',
  'app',
  'apps',
  'assets',
  'auth',
  'backup',
  'backups',
  'beta',
  'billing',
  'blog',
  'cdn',
  'cloud',
  'community',
  'dashboard',
  'database',
  'db',
  'demo',
  'dev',
  'discord',
  'dns',
  'docs',
  'download',
  'downloads',
  'email',
  'ember',
  'embermc',
  'feedback',
  'files',
  'forum',
  'ftp',
  'gateway',
  'git',
  'grafana',
  'help',
  'host',
  'hosting',
  'imap',
  'legal',
  'link',
  'links',
  'live',
  'login',
  'mail',
  'mc',
  'media',
  'metrics',
  'minecraft',
  'mobile',
  'monitoring',
  'mongo',
  'mysql',
  'news',
  'ns',
  'ns1',
  'ns2',
  'panel',
  'pay',
  'payments',
  'play',
  'polaris',
  'pop',
  'postgres',
  'postmaster',
  'privacy',
  'prometheus',
  'proxy',
  'proxies',
  'redis',
  'relay',
  'report',
  'reports',
  'root',
  'router',
  'security',
  'server',
  'servers',
  'sftp',
  'shop',
  'smtp',
  'ssh',
  'staging',
  'static',
  'status',
  'store',
  'stream',
  'streams',
  'support',
  'teamspeak',
  'terms',
  'test',
  'tos',
  'ts',
  'ts3',
  'vpn',
  'vps',
  'web',
  'webmail',
  'webmaster',
  'wiki',
  'www'
])

/**
 * Ports below 1024 are rejected outright. The extra entries are services that
 * should never be reachable through a Minecraft relay even if a name were
 * compromised. Keep in sync with the Worker.
 */
export const PROXY_BLOCKED_PORTS = new Set([
  22, 23, 25, 53, 80, 110, 143, 443, 465, 587, 993, 995, 1080, 2049, 2375,
  2376, 3306, 3389, 5432, 5900, 6379, 6443, 8080, 8443, 9200, 9300, 11211,
  25575, 27017, 27018
])

const HOSTNAME_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/

const BLOCKED_HOST_SUFFIXES = [
  '.local',
  '.localhost',
  '.internal',
  '.lan',
  '.home.arpa',
  '.arpa',
  '.test',
  '.invalid',
  '.example',
  '.onion',
  `.${PROXY_DOMAIN}`
]

/** Strip pasted whitespace, the public suffix, and a trailing dot. */
export function normalizeProxyName(value: string): string {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(new RegExp(`\\.${PROXY_DOMAIN.replace(/\./g, '\\.')}\\.?$`), '')
    .replace(/\.$/, '')
}

export function proxyAddress(name: string): string {
  return `${normalizeProxyName(name)}.${PROXY_DOMAIN}`
}

function parseIpv4(value: string): number[] | null {
  if (!IPV4_RE.test(value)) return null
  return value.split('.').map(Number)
}

/** Literal IPv4 addresses that must never be relay targets. */
export function isPublicIpv4(value: string): boolean {
  const octets = parseIpv4(value)
  if (!octets) return false
  const [a, b] = octets
  if (a === 0 || a === 10 || a === 127) return false
  if (a === 169 && b === 254) return false
  if (a === 172 && b >= 16 && b <= 31) return false
  if (a === 192 && b === 168) return false
  if (a === 100 && b >= 64 && b <= 127) return false
  if (a === 198 && (b === 18 || b === 19)) return false
  if (a === 192 && b === 0 && octets[2] === 0) return false
  if (a === 192 && b === 0 && octets[2] === 2) return false
  if (a === 198 && b === 51 && octets[2] === 100) return false
  if (a === 203 && b === 0 && octets[2] === 113) return false
  if (a >= 224) return false
  return true
}

export function validateProxyName(value: string): string | null {
  const name = normalizeProxyName(value)
  if (!name) return 'Choose a subdomain name.'
  if (name.length < PROXY_NAME_MIN || name.length > PROXY_NAME_MAX) {
    return `Names must be ${PROXY_NAME_MIN}-${PROXY_NAME_MAX} characters.`
  }
  if (!PROXY_NAME_RE.test(name)) {
    return 'Use lowercase letters, numbers and single hyphens; start and end with a letter or number.'
  }
  if (name.includes('--')) return 'Use single hyphens between words.'
  if (name.startsWith('xn--')) return 'Punycode names are not allowed.'
  if (PROXY_RESERVED_NAMES.has(name)) return 'That name is reserved.'
  return null
}

export function validateProxyHost(value: string): string | null {
  const host = String(value ?? '').trim().toLowerCase().replace(/\.$/, '')
  if (!host) return 'Enter the server IP or hostname.'
  if (host.length > 253) return 'That hostname is too long.'
  if (host.includes('/') || host.includes(':') || /\s/.test(host)) {
    return 'Enter only the hostname or IPv4 address, without a port, path or protocol.'
  }
  if (host === 'localhost') return 'localhost cannot be used as a proxy target.'
  if (BLOCKED_HOST_SUFFIXES.some((suffix) => host === suffix.slice(1) || host.endsWith(suffix))) {
    return 'That hostname points at a private or reserved network.'
  }
  if (IPV4_RE.test(host)) {
    if (!isPublicIpv4(host)) return 'Private, reserved and link-local IP addresses cannot be used.'
    return null
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    return 'Enter a valid IPv4 address.'
  }
  if (!HOSTNAME_RE.test(host)) return 'Enter a valid hostname or IPv4 address.'
  return null
}

export function validateProxyPort(value: number): string | null {
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    return 'Port must be a whole number between 1 and 65535.'
  }
  if (value < 1024) return 'Use a port above 1023.'
  if (PROXY_BLOCKED_PORTS.has(value)) return 'That port is reserved for other services.'
  return null
}

/** First validation error for a create request, or null when it is valid. */
export function validateProxyInput(input: CreateProxyInput): string | null {
  return (
    validateProxyName(input.name) ??
    validateProxyHost(input.host) ??
    validateProxyPort(input.port)
  )
}
