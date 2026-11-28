#!/usr/bin/env node
'use strict'

/*
 * Write the download manifest for the static site.
 *
 * The site's /downloads/Polaris-Setup.exe route redirects to the GitHub
 * release asset. This script does not copy the installer into the Pages
 * upload; it verifies the versioned installer, writes latest.json/.sha256,
 * and refreshes the redirect for the current package version.
 *
 * Run it after signing dist/Polaris-Setup-<version>.exe.
 */

const crypto = require('node:crypto')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const root = path.resolve(__dirname, '..')
const pkg = require(path.join(root, 'package.json'))
const distDir = path.join(root, 'dist')
const outDir = path.join(root, 'site', 'public', 'downloads')
const source = path.join(distDir, `Polaris-Setup-${pkg.version}.exe`)

function sha256(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const stream = fs.createReadStream(file)
    stream.on('error', reject)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

function isAuthenticodeSigned(file) {
  if (process.platform !== 'win32') return false
  try {
    const status = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `(Get-AuthenticodeSignature -LiteralPath '${file.replace(/'/g, "''")}').Status`
      ],
      { encoding: 'utf8' }
    ).trim()
    return status === 'Valid'
  } catch {
    return false
  }
}

async function main() {
  if (!fs.existsSync(source)) {
    console.error(
      `Expected signed installer not found: ${source}\n` +
        `Run "npm run dist:win", sign it, then run this script again.`
    )
    process.exit(1)
  }

  const stat = fs.statSync(source)
  if (stat.size < 1024 * 1024) {
    console.error(`${source} is too small to be the installer (${stat.size} bytes).`)
    process.exit(1)
  }

  if (!isAuthenticodeSigned(source)) {
    console.error(
      `${source} is not Authenticode-signed. Sign the installer before writing a signed manifest.`
    )
    process.exit(1)
  }

  fs.mkdirSync(outDir, { recursive: true })
  const hash = await sha256(source)
  const installerName = path.basename(source)
  const manifest = {
    product: 'Polaris Client',
    version: pkg.version,
    platform: 'Windows 10/11 x64',
    installer: 'NSIS',
    file: 'Polaris-Setup.exe',
    size: stat.size,
    sha256: hash,
    signed: true,
    builtAt: new Date().toISOString(),
    source: installerName
  }

  fs.writeFileSync(path.join(outDir, 'latest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  fs.writeFileSync(path.join(outDir, 'Polaris-Setup.exe.sha256'), `${hash}  ${installerName}\n`)
  fs.writeFileSync(
    path.join(root, 'site', 'public', '_redirects'),
    `/downloads/Polaris-Setup.exe https://github.com/eddddiwe/polaris-client/releases/download/v${pkg.version}/${installerName} 302\n`
  )

  console.log(`Wrote the ${pkg.version} download manifest for ${installerName}.`)
  console.log(`Size:   ${(stat.size / 1024 / 1024).toFixed(1)} MB`)
  console.log(`SHA256: ${hash}`)
  console.log('The site redirect serves the GitHub release asset; no installer is copied into out/site.')
  console.log('Run "npm run build:site" to copy the manifest and redirect into out/site.')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
