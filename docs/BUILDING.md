# Building Polaris

Polaris is an Electron + React app packaged with electron-builder. The same source builds a
Windows NSIS installer and a Linux AppImage; the Windows path is the primary release target, and
the Linux path is available but still experimental.

## Prerequisites

- **Node.js 22 or newer** and npm 10 or newer.
- **Java** for playing, not for compiling the app: Java 21 is the floor, and Minecraft 26.x needs
  Java 25. The launcher detects Java from `JAVA_HOME`, `PATH`, common package-manager and SDKMAN
  locations, and a custom path in Settings.
- **Windows 10/11 x64** for the Windows installer. NSIS is built on Windows or in the Windows CI
  job; it is not cross-built from Linux.
- **Linux x64** for the AppImage, or WSL2 on Windows. `libfuse2` is needed to run an AppImage on
  distros that do not mount FUSE images by default; it is not needed to build one.

Install dependencies once from the repository root:

```powershell
npm.cmd ci
```

On Linux/WSL use `npm ci`. `npm install` is fine for a local development checkout; `npm ci` is
preferred for reproducible builds.

## Windows installer

On Windows:

```powershell
npm.cmd run typecheck
npm.cmd run test
npm.cmd run dist:win
```

`dist:win` runs the production bundle, prepares electron-builder's signing-tool cache, and builds
the NSIS installer. Output:

```text
dist/Polaris-Setup-0.3.1.exe
dist/Polaris-Setup-0.3.1.exe.blockmap
dist/win-unpacked/
```

The installer is **per-user**: it does not need an elevation prompt, it lets the user choose
a folder, and it creates desktop and Start menu shortcuts. It is **unsigned** unless you supply a
Windows code-signing certificate, so SmartScreen may warn. Do not tell users a build is signed
when it is not.

A single-file portable executable is still available:

```powershell
npm.cmd run dist:win:portable
```

`npm.cmd run dist` is the cross-platform shortcut: on Windows it builds the NSIS installer; on
Linux it builds the AppImage.

## Publish the installer with the site

The static showcase downloads the installer through a 302 redirect in
`site/public/_redirects` to the versioned GitHub release asset. This keeps the
Cloudflare Pages upload small; do not copy the ~100 MB installer into
`site/public/downloads`.

After building and signing `dist/Polaris-Setup-<version>.exe`:

1. publish the exact signed installer as `Polaris-Setup-<version>.exe` on the
   GitHub release `v<version>`,
2. run `npm.cmd run sync:download` to refresh `latest.json`, `.sha256`, and the
   redirect for the current package version,
3. run `npm.cmd run build:site`, and
4. deploy `out/site` (for the Cloudflare Pages project `polaris-client`, run
   `npx wrangler pages publish out/site --project-name polaris-client`).

The manifest is gitignored; deploy the built `out/site`, not a fresh checkout.
The download link is a stable alias, so the page works from a domain root or a
subpath. If the manifest is missing, the page falls back to source-build
instructions instead of leaving a dead link. If you choose to host the
installer locally instead, update `_redirects` and the manifest together.

## Linux AppImage

Build on a Linux machine or in WSL2:

```bash
npm ci
npm run typecheck
npm run test
npm run dist:linux
```

Output:

```text
dist/Polaris-Client-0.3.1-x86_64.AppImage
```

Run it:

```bash
chmod +x dist/Polaris-Client-0.3.1-x86_64.AppImage
./dist/Polaris-Client-0.3.1-x86_64.AppImage
```

If FUSE is unavailable:

```bash
./dist/Polaris-Client-0.3.1-x86_64.AppImage --appimage-extract-and-run
```

Linux notes:

- Install `pciutils` if you want GPU-name detection; without it Polaris falls back to
  `nvidia-smi` when present and otherwise uses an unknown-GPU tier. It does not block launch.
- Java discovery checks `JAVA_HOME`, `JDK_HOME`, `/usr/lib/jvm`, `/usr/lib64/jvm`, `/usr/java`,
  `/opt/java`, `/opt/jdk`, SDKMAN, `~/.jdks`, Gradle JDKs, jlink runtimes and `PATH`. A runtime
  installed by a distro package should be found after a rescan.
- The game and server launch paths use POSIX signals (`SIGTERM`, then `SIGKILL` after ten seconds)
  instead of Windows `taskkill`.
- Linux runtime support is experimental. CI is configured to build the AppImage on Ubuntu, but the
  release has not had the same amount of manual gameplay testing as Windows.
- Debian packaging is not configured: it needs a real project homepage and maintainer email in
  `package.json`, and the project does not invent those. AppImage is the supported Linux artifact.

## WSL2

WSL2 can build and, with WSLg on Windows 11, run the Linux AppImage. Install Node 22 and the
project inside the WSL distribution rather than calling the Windows `npm` binary.

```bash
cd "/mnt/d/path/to/polaris"
npm ci
npm run dist:linux
```

- Build artifacts under `/mnt/d/...` are visible from Windows.
- For a GUI run, use WSLg on Windows 11. Headless WSL without an X/Wayland server cannot show the
  Electron window.
- Do not run `npm run dist:win` from WSL. Use the Windows checkout, a Windows VM, or the GitHub
  Actions Windows job. NSIS packaging expects a Windows host.
- Building under `/mnt/c` or `/mnt/d` is slower than building inside the WSL filesystem. If the
  build is slow or file watching is unreliable, copy the checkout into the WSL home directory.

## GitHub Actions

`.github/workflows/build.yml` is manual-dispatch only. It builds and tests both platforms and
uploads the artifacts for review, but it does not publish a GitHub Release and does not sign the
Windows installer:

- **Windows job:** typecheck, tests, `npm run dist:win`, uploads `dist/*.exe`.
- **Linux job:** typecheck, tests, `npm run dist:linux`, uploads `dist/*.AppImage`.

Signed releases are published manually from the exact signed installer:

```powershell
gh release create v0.6.1 dist/Polaris-Setup-0.6.1.exe `
  --title "Polaris Client 0.6.1" --notes-file docs/releases/0.6.1.md
```

Then verify the uploaded asset digest, refresh the site manifest/redirect, and deploy `out/site`
as described above. Never publish an unsigned CI rebuild under a signed release note.

## Artifact summary

| Command | Host | Output |
| --- | --- | --- |
| `npm run dist:win` | Windows | `dist/Polaris-Setup-<version>.exe` (NSIS, per-user, unsigned unless signed separately) |
| `npm run dist:win:portable` | Windows | `dist/Polaris-Client-<version>-x64.exe` (portable) |
| `npm run dist:linux` | Linux / WSL2 | `dist/Polaris-Client-<version>-x86_64.AppImage` |
| `npm run sync:download` | Windows | `site/public/downloads/{latest.json,.sha256}` + versioned redirect |
| `npm run build:site` | Any | `out/site` (manifest and redirect, no large installer) |

## Troubleshooting

**SmartScreen says Windows protected your PC.** Builds are unsigned unless you sign them
separately. The 0.6.1 installer is signed with the project's self-signed certificate, which is
trusted only on the build machine; a clean machine may still show an unknown publisher. Verify
the SHA-256 from the site or `downloads/latest.json`, choose **More info**, then **Run anyway**
only if you trust the file. Signing requires a certificate you control; the project does not ship one.

**`dist:win` refuses to run on Linux.** That is intentional. Use a Windows host or the Windows CI
job for NSIS; use `dist:linux` on Linux.

**The AppImage will not start: FUSE error.** Install `libfuse2` (Debian/Ubuntu) or run with
`--appimage-extract-and-run`.

**No Java runtime found on Linux.** Install a JDK (for example Temurin 21), confirm
`java -version` works in a terminal, then use **Settings → Java → Rescan**. A runtime installed
inside a Flatpak/Snap sandbox may not be visible to the launcher; select the executable manually.

**GPU shows as unknown on Linux.** Install `pciutils` so `lspci -mm` is available. The launcher
still selects a tier from CPU and RAM; an unknown GPU is treated conservatively.

**The site download is missing after a build.** `npm run build:site` only copies what exists in
`site/public`. Publish the signed installer, then run `npm run sync:download` and rebuild. The
manifest is gitignored, so deploy the built `out/site` rather than a clean checkout. The page
falls back to build instructions when the manifest is absent.

**The installer is too large for the host.** Serve it from a GitHub Release or object storage and
update `site/public/downloads/latest.json` plus the download link. Do not fabricate a hosted URL
that does not resolve.

