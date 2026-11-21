import net from 'node:net'
import { readJson, writeJson } from './fsutil'

/** A locally hosted server bound to a public `name.embermc.site` route. */
export interface HostedRecord {
  name: string
  instanceId: string
  localPort: number
  remotePort: number
  ownerCode: string
  /** Stable local account id. Older records only have ownerCode. */
  ownerId?: string
  createdAt: number
}

export interface HostedOwner {
  id: string
  code?: string
}

/** Match by the stable account id, falling back to the legacy friend code. */
export function hostedOwnedBy(record: HostedRecord, owner: HostedOwner): boolean {
  if (record.ownerId) return record.ownerId === owner.id
  return Boolean(owner.code && record.ownerCode === owner.code)
}

/** Persisted mapping between a hosted route, its instance and its tunnel. */
export class HostedStore {
  private queue: Promise<void> = Promise.resolve()

  constructor(private readonly file: string) {}

  async list(): Promise<HostedRecord[]> {
    const value = await readJson<HostedRecord[]>(this.file, [])
    if (!Array.isArray(value)) return []
    return value.filter(
      (record) =>
        record &&
        typeof record.name === 'string' &&
        typeof record.instanceId === 'string' &&
        Number.isInteger(record.localPort) &&
        Number.isInteger(record.remotePort)
    )
  }

  async get(name: string): Promise<HostedRecord | null> {
    const records = await this.list()
    return records.find((record) => record.name === name) ?? null
  }

  async add(record: HostedRecord): Promise<void> {
    await this.mutate((records) => [
      ...records.filter((entry) => entry.name !== record.name),
      record
    ])
  }

  async update(name: string, patch: Partial<HostedRecord>): Promise<HostedRecord | null> {
    let result: HostedRecord | null = null
    await this.mutate((records) =>
      records.map((entry) => {
        if (entry.name !== name) return entry
        result = { ...entry, ...patch, name: entry.name }
        return result
      })
    )
    return result
  }

  async remove(name: string): Promise<void> {
    await this.mutate((records) => records.filter((entry) => entry.name !== name))
  }

  private mutate(fn: (records: HostedRecord[]) => HostedRecord[]): Promise<void> {
    const run = this.queue.then(async () => {
      const records = await this.list()
      await writeJson(this.file, fn(records))
    })
    this.queue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }
}

/** Reserve an ephemeral port that the Minecraft server can bind on all interfaces. */
export async function findFreePort(): Promise<number> {
  const server = net.createServer()
  server.unref()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '0.0.0.0', () => resolve())
  })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  await new Promise<void>((resolve) => server.close(() => resolve()))
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('Could not reserve a local server port.')
  }
  return port
}
