import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ServerService } from '../src/core/server'

const roots: string[] = []

async function tempFile(content: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'polaris-server-props-'))
  roots.push(root)
  const file = join(root, 'server.properties')
  await writeFile(file, content)
  return file
}

function service(): ServerService {
  return new ServerService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never
  )
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('hosted server.properties', () => {
  it('adds a loopback binding when the file has none', async () => {
    const file = await tempFile('server-port=25565\nonline-mode=true\n')
    await (service() as unknown as { ensureLoopbackBinding(path: string): Promise<void> }).ensureLoopbackBinding(
      file
    )
    expect(await readFile(file, 'utf8')).toBe(
      'server-port=25565\nonline-mode=true\nserver-ip=127.0.0.1\n'
    )
  })

  it('replaces an existing binding and is idempotent', async () => {
    const file = await tempFile('server-ip=0.0.0.0\r\nserver-port=25565\r\n')
    const binding = service() as unknown as {
      ensureLoopbackBinding(path: string): Promise<void>
    }
    await binding.ensureLoopbackBinding(file)
    expect(await readFile(file, 'utf8')).toBe(
      'server-ip=127.0.0.1\r\nserver-port=25565\r\n'
    )
    await binding.ensureLoopbackBinding(file)
    expect(await readFile(file, 'utf8')).toBe(
      'server-ip=127.0.0.1\r\nserver-port=25565\r\n'
    )
  })
})
