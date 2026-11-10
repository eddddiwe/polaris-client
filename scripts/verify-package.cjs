#!/usr/bin/env node
'use strict'

/*
 * Boots the packaged app against a throwaway data root and fails if Electron
 * aborts before the window exists. This catches the ASAR integrity mismatch
 * that occurs when win-unpacked is rebuilt/re-signed out of order.
 *
 *   npm run verify:package
 */

const { spawn, spawnSync } = require('node:child_process')
const { existsSync, mkdtempSync, readFileSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')

const root = join(__dirname, '..')
const exe = join(root, 'dist', 'win-unpacked', 'Polaris Client.exe')
if (!existsSync(exe)) {
  console.error(`missing ${exe}; run "npm run dist:win" first`)
  process.exit(1)
}

const profile = mkdtempSync(join(tmpdir(), 'polaris-package-verify-'))
const launcherLog = join(profile, 'logs', 'launcher.log')

function childEnv() {
  const env = { ...process.env, POLARIS_HOME: profile, ELECTRON_ENABLE_LOGGING: '1' }
  // Never hand signing/CI credentials to a smoke-test child.
  for (const key of Object.keys(env)) {
    if (/^(CSC_|WIN_CSC_|GH_|GITHUB_)/i.test(key)) delete env[key]
  }
  return env
}

const child = spawn(exe, [`--user-data-dir=${profile}`], {
  env: childEnv(),
  stdio: ['ignore', 'inherit', 'pipe'],
  windowsHide: true
})

let stderr = ''
let done = false
child.stderr.on('data', (chunk) => {
  stderr += chunk.toString()
  process.stderr.write(chunk)
})
child.once('error', (error) => fail(`could not start ${exe}: ${error.message}`))
child.once('exit', (code) => fail(`packaged app exited early (code ${String(code)})`))

function cleanup() {
  // The renderer can keep profile files open for a moment after taskkill.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      rmSync(profile, { recursive: true, force: true })
      return
    } catch {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200)
    }
  }
}

function kill() {
  if (child.pid && child.exitCode === null) {
    const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
    spawnSync(taskkill, ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
  }
}

function fail(message) {
  if (done) return
  done = true
  kill()
  cleanup()
  console.error(`\nFAIL: ${message}`)
  if (/integrity check failed|asar integrity violation/i.test(stderr)) {
    console.error('The app.asar does not match the executable integrity resource. Rebuild with a clean dist/.')
  }
  process.exit(1)
}

setTimeout(() => {
  if (done) return
  done = true
  const fatal = /integrity check failed|asar integrity violation|uncaught exception|a javascript error occurred/i
  if (fatal.test(stderr)) {
    kill()
    cleanup()
    console.error('\nFAIL: startup error observed while the process was alive')
    process.exit(1)
  }
  let log = ''
  try {
    log = readFileSync(launcherLog, 'utf8')
  } catch {
    // The logger may not have flushed yet; the stderr check above still ran.
  }
  if (log && !/polaris starting|datadir/i.test(log)) {
    kill()
    cleanup()
    console.error(`\nFAIL: ${launcherLog} has no startup entry`)
    process.exit(1)
  }
  kill()
  cleanup()
  console.log(`\nPASS: packaged app stayed alive for 8s without integrity errors (${exe})`)
  process.exit(0)
}, 8000)
