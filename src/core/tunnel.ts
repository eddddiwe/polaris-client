import { spawn } from 'node:child_process'
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { HostedTunnelState, HostedTools } from '../shared/types'
import type { Paths } from './paths'
import type { Logger } from './logger'
import { isSafeSegment } from './fsutil'

/**
 * The relay host and its pinned ed25519 host key. The launcher writes this
 * known_hosts entry itself so a first connection is authenticated, not TOFU.
 * Override both together when moving the relay.
 */
const DEFAULT_TUNNEL_HOST = '129.151.194.250'
const DEFAULT_TUNNEL_HOST_KEY =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICFuqfNTcUGY13+K9LqVqImsh6f998d4V4MF1oec+ZAq'
const TUNNEL_USER = 'polaris-tunnel'
const TUNNEL_GATEWAY = '172.28.0.1'

const TUNNEL_HOST = (process.env.POLARIS_TUNNEL_HOST || DEFAULT_TUNNEL_HOST).trim()
const TUNNEL_HOST_KEY = (process.env.POLARIS_TUNNEL_HOST_KEY || DEFAULT_TUNNEL_HOST_KEY).trim()
const TUNNEL_PORT = Number(process.env.POLARIS_TUNNEL_PORT || 22)
const TUNNEL_HEALTHY_AFTER_MS = 12_000
const TUNNEL_MAX_BACKOFF_MS = 30_000
// The relay only learns about a new key on its next feed pull. Give an auth or
// bind failure time to clear before treating it as permanent.
const TUNNEL_AUTH_GRACE_MS = 120_000
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null'

export interface TunnelTarget {
  routeName: string
  instanceId: string
  localPort: number
  remotePort: number
  keyPath: string
}

export interface TunnelSnapshot {
  state: HostedTunnelState
  message?: string
}

interface TunnelEntry extends TunnelTarget {
  desired: boolean
  attempts: number
  startedAt: number
  /** First failure in the current outage; cleared when a forward comes online. */
  failureStartedAt?: number
  child: ReturnType<typeof spawn> | null
  timer: NodeJS.Timeout | null
  healthTimer: NodeJS.Timeout | null
  state: HostedTunnelState
  message?: string
  stderr: string
}

function run(
  command: string,
  args: string[]
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk) => {
      stdout = (stdout + String(chunk)).slice(-4000)
    })
    child.stderr?.on('data', (chunk) => {
      stderr = (stderr + String(chunk)).slice(-4000)
    })
    child.once('error', reject)
    child.once('close', (code) => {
      if (code === 0) resolve({ stdout, stderr })
      else reject(new Error(stderr.trim() || `${command} exited with code ${code}`))
    })
  })
}

function canSpawn(command: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { windowsHide: true, stdio: 'ignore' })
    child.once('spawn', () => {
      child.kill()
      resolve(true)
    })
    child.once('error', () => resolve(false))
  })
}

function lastLine(value: string): string {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-1)[0]
    ?.slice(0, 300) || ''
}

export function isFatalSshError(stderr: string, failureStartedAt: number): boolean {
  const hardFailure = /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|no matching host key|Bad permissions|UNPROTECTED PRIVATE KEY/i
  if (hardFailure.test(stderr)) return true
  const propagationFailure =
    /Permission denied|remote port forwarding failed|Too many authentication failures/i
  if (!propagationFailure.test(stderr)) return false
  // A freshly claimed route is not in authorized_keys until the relay's next
  // feed pull, and a released port can take a moment to become bindable. The
  // clock starts at the first failure of this outage, not at process start.
  return Date.now() - failureStartedAt >= TUNNEL_AUTH_GRACE_MS
}

/**
 * Owns the per-route SSH process and the ed25519 key the Worker registered.
 * The private key stays under the Polaris data root and is never sent to the
 * renderer or the Worker.
 */
export class TunnelService {
  private readonly entries = new Map<string, TunnelEntry>()
  private readonly keyDir: string
  private readonly knownHostsPath: string

  constructor(
    private readonly paths: Paths,
    private readonly logger: Logger
  ) {
    this.keyDir = join(paths.root, 'tunnel')
    this.knownHostsPath = join(this.keyDir, 'known_hosts')
  }

  async probeTools(): Promise<HostedTools> {
    const [ssh, keygen] = await Promise.all([
      canSpawn('ssh', ['-V']),
      canSpawn('ssh-keygen', ['-l'])
    ])
    if (ssh && keygen) {
      return { available: true, detail: 'OpenSSH client found.' }
    }
    const missing = [!ssh ? 'ssh' : '', !keygen ? 'ssh-keygen' : ''].filter(Boolean).join(' and ')
    return {
      available: false,
      detail: `OpenSSH (${missing}) is required to host a server. Install the Windows OpenSSH Client feature and reopen Polaris.`
    }
  }

  /**
   * Generate or reuse the route's key. The public half is sent to the Worker,
   * which stores it on the hosted route; the private half never leaves disk.
   */
  async ensureKey(routeName: string): Promise<{ keyPath: string; publicKey: string }> {
    if (!isSafeSegment(routeName)) throw new Error('Invalid route name for a tunnel key.')
    await mkdir(this.keyDir, { recursive: true, mode: 0o700 })
    const keyPath = join(this.keyDir, `${routeName}.ed25519`)
    const existing = await this.readPublicKey(keyPath)
    if (existing) return { keyPath, publicKey: existing }

    await rm(keyPath, { force: true })
    await rm(`${keyPath}.pub`, { force: true })
    await run('ssh-keygen', [
      '-q',
      '-t',
      'ed25519',
      '-N',
      '',
      '-C',
      `polaris-${routeName}`,
      '-f',
      keyPath
    ])
    try {
      await chmod(keyPath, 0o600)
    } catch {
      // Windows uses ACLs; the file already lives in the user profile.
    }
    const publicKey = await this.readPublicKey(keyPath)
    if (!publicKey) throw new Error('ssh-keygen produced an invalid public key.')
    return { keyPath, publicKey }
  }

  private async readPublicKey(keyPath: string): Promise<string> {
    try {
      const [algorithm, encoded] = (await readFile(`${keyPath}.pub`, 'utf8')).trim().split(/\s+/)
      if (algorithm !== 'ssh-ed25519' || !/^[A-Za-z0-9+/]{68}$/.test(encoded || '')) return ''
      const info = await stat(keyPath)
      if (!info.isFile() || info.size === 0) return ''
      // A stale or tampered .pub must never be registered for a different
      // private key: the tunnel would fail only at connect time.
      const derived = await run('ssh-keygen', ['-y', '-f', keyPath])
      const derivedParts = derived.stdout.trim().split(/\s+/)
      if (derivedParts[0] !== 'ssh-ed25519' || derivedParts[1] !== encoded) return ''
      return `ssh-ed25519 ${encoded}`
    } catch {
      return ''
    }
  }

  async deleteKey(routeName: string): Promise<void> {
    if (!isSafeSegment(routeName)) return
    const keyPath = join(this.keyDir, `${routeName}.ed25519`)
    await rm(keyPath, { force: true }).catch(() => undefined)
    await rm(`${keyPath}.pub`, { force: true }).catch(() => undefined)
  }

  /** Read an existing key without generating one, for restarting a route. */
  async existingKey(routeName: string): Promise<{ keyPath: string; publicKey: string } | null> {
    if (!isSafeSegment(routeName)) return null
    const keyPath = join(this.keyDir, `${routeName}.ed25519`)
    const publicKey = await this.readPublicKey(keyPath)
    return publicKey ? { keyPath, publicKey } : null
  }

  private async writeKnownHosts(): Promise<void> {
    await mkdir(this.keyDir, { recursive: true, mode: 0o700 })
    const host = TUNNEL_PORT === 22 ? TUNNEL_HOST : `[${TUNNEL_HOST}]:${TUNNEL_PORT}`
    // A previous version removed then recreated one shared file; a concurrent
    // start could read a missing file. Write a private temp and rename it.
    const temp = `${this.knownHostsPath}.${process.pid}.${Date.now()}.tmp`
    await writeFile(temp, `${host} ${TUNNEL_HOST_KEY}\n`, { mode: 0o600, flag: 'wx' })
    await rename(temp, this.knownHostsPath)
  }

  async start(target: TunnelTarget): Promise<TunnelSnapshot> {
    const previous = this.entries.get(target.routeName)
    if (previous) await this.stop(target.routeName)
    await this.writeKnownHosts()
    const entry: TunnelEntry = {
      ...target,
      desired: true,
      attempts: 0,
      startedAt: Date.now(),
      child: null,
      timer: null,
      healthTimer: null,
      state: 'starting',
      stderr: ''
    }
    this.entries.set(target.routeName, entry)
    this.spawnEntry(entry)
    return this.snapshot(target.routeName)
  }

  private spawnEntry(entry: TunnelEntry): void {
    if (!entry.desired || this.entries.get(entry.routeName) !== entry) return
    const args = [
      '-N',
      '-T',
      '-F',
      NULL_DEVICE,
      '-o',
      'BatchMode=yes',
      '-o',
      'ExitOnForwardFailure=yes',
      '-o',
      'ConnectTimeout=10',
      '-o',
      'ServerAliveInterval=15',
      '-o',
      'ServerAliveCountMax=3',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      `UserKnownHostsFile="${this.knownHostsPath}"`,
      '-o',
      `GlobalKnownHostsFile=${NULL_DEVICE}`,
      '-o',
      'ControlMaster=no',
      '-o',
      'ControlPath=none',
      '-o',
      'IdentitiesOnly=yes',
      '-o',
      'PasswordAuthentication=no',
      '-o',
      'KbdInteractiveAuthentication=no',
      ...(TUNNEL_PORT === 22 ? [] : ['-p', String(TUNNEL_PORT)]),
      '-i',
      entry.keyPath,
      '-R',
      `${TUNNEL_GATEWAY}:${entry.remotePort}:127.0.0.1:${entry.localPort}`,
      `${TUNNEL_USER}@${TUNNEL_HOST}`
    ]
    entry.state = 'starting'
    entry.message = undefined
    entry.stderr = ''
    const child = spawn('ssh', args, {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe']
    })
    entry.child = child

    child.stderr?.on('data', (chunk) => {
      entry.stderr = (entry.stderr + String(chunk)).slice(-4000)
    })

    child.once('error', (error) => {
      if (this.entries.get(entry.routeName) !== entry) return
      entry.state = 'error'
      entry.message =
        (error as NodeJS.ErrnoException).code === 'ENOENT'
          ? 'OpenSSH client (ssh) was not found.'
          : error.message
      entry.desired = false
      this.logger.error('Tunnel process failed', {
        route: entry.routeName,
        error: error.message
      })
    })

    child.once('spawn', () => {
      entry.healthTimer = setTimeout(() => {
        if (this.entries.get(entry.routeName) === entry && entry.child && entry.child.exitCode === null) {
          entry.state = 'online'
          entry.message = undefined
          entry.attempts = 0
          entry.failureStartedAt = undefined
        }
      }, TUNNEL_HEALTHY_AFTER_MS)
    })

    child.once('exit', (code, signal) => {
      if (entry.healthTimer) {
        clearTimeout(entry.healthTimer)
        entry.healthTimer = null
      }
      entry.child = null
      if (this.entries.get(entry.routeName) !== entry) return
      if (!entry.desired) {
        this.entries.delete(entry.routeName)
        return
      }
      const detail = lastLine(entry.stderr)
      if (isFatalSshError(entry.stderr, entry.failureStartedAt ?? Date.now())) {
        entry.desired = false
        entry.state = 'error'
        entry.message = detail || 'The relay rejected the tunnel.'
        this.logger.error('Tunnel rejected', {
          route: entry.routeName,
          code,
          signal,
          detail
        })
        return
      }
      entry.failureStartedAt ??= Date.now()
      entry.state = 'retrying'
      entry.attempts += 1
      entry.message = detail || 'Tunnel lost; reconnecting.'
      const backoff = Math.min(
        TUNNEL_MAX_BACKOFF_MS,
        2000 * Math.max(1, 2 ** Math.min(entry.attempts - 1, 4))
      )
      this.logger.warn('Tunnel dropped; retrying', {
        route: entry.routeName,
        code,
        signal,
        detail,
        backoff
      })
      entry.timer = setTimeout(() => {
        entry.timer = null
        if (this.entries.get(entry.routeName) === entry && entry.desired) {
          this.spawnEntry(entry)
        }
      }, backoff)
    })
  }

  snapshot(routeName: string): TunnelSnapshot {
    const entry = this.entries.get(routeName)
    if (!entry) return { state: 'stopped' }
    // Keep terminal errors visible: `desired` is false for both a user stop
    // and a rejected tunnel, so it cannot decide what to report.
    return { state: entry.state, message: entry.message }
  }

  async stop(routeName: string): Promise<void> {
    const entry = this.entries.get(routeName)
    if (!entry) return
    entry.desired = false
    entry.state = 'stopped'
    entry.message = undefined
    if (entry.timer) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    if (entry.healthTimer) {
      clearTimeout(entry.healthTimer)
      entry.healthTimer = null
    }
    const child = entry.child
    entry.child = null
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      if (this.entries.get(routeName) === entry) this.entries.delete(routeName)
      return
    }
    await new Promise<void>((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(graceTimer)
        resolve()
      }
      child.once('exit', finish)
      const graceTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // already gone
        }
        finish()
      }, 2500)
      try {
        child.kill()
      } catch {
        finish()
      }
    })
    // A concurrent start() may already have replaced this entry; never delete
    // the newer tunnel or its process.
    if (this.entries.get(routeName) === entry) {
      if (child.exitCode === null && child.signalCode === null) {
        // Keep the live child so a later stop or quit can retry the kill.
        entry.child = child
        entry.state = 'error'
        entry.message = 'The SSH process did not exit.'
      } else {
        this.entries.delete(routeName)
      }
    }
  }

  async stopForInstance(instanceId: string): Promise<void> {
    const names = [...this.entries.entries()]
      .filter(([, entry]) => entry.instanceId === instanceId)
      .map(([name]) => name)
    await Promise.all(names.map((name) => this.stop(name)))
  }

  async stopAll(): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const names = [...this.entries.keys()]
      if (names.length === 0) return
      await Promise.all(names.map((name) => this.stop(name)))
    }
  }
}
