# Architecture

Polaris is an Electron application with a Node.js core, a narrow preload bridge, and a React
renderer. Game installation, authentication, downloads and process control stay in the main
process. The renderer never receives filesystem or shell access directly.

## Process model

| Layer | Location | Responsibility |
| --- | --- | --- |
| Main | `src/main` | Window lifecycle, IPC registration, services, launcher discipline |
| Core | `src/core` | Mojang/Fabric installation, launch arguments, Modrinth, performance, accounts |
| Preload | `src/preload` | `contextBridge` API surface; one function per IPC channel |
| Renderer | `src/renderer` | React UI, navigation, appearance surfaces, mock data for browser previews |
| Shared | `src/shared` | TypeScript types, IPC names, curated packs, appearance presets |

Browser window settings:

- `contextIsolation: true`
- `nodeIntegration: false`
- `sandbox: true`
- navigation is blocked except for the loaded app URL
- `window.open` is denied; HTTP(S) links are passed to the system browser
- all IPC arguments that become paths are validated (`assertSafeSegment`, basename checks)

## Startup

`AppServices` constructs the stores and core services, then starts asynchronous preparation:

1. Resolve the data root (`POLARIS_HOME`, portable mode on Windows, `%APPDATA%\Polaris` on
   Windows, or `~/.config/Polaris` on Linux).
2. Load `settings.json` and `accounts.json`.
3. Enumerate instance directories and read each `instance.json`.
4. Scan hardware (CPU threads, GPU, RAM) and detect Java runtimes.
5. Expose a bootstrap snapshot over IPC. The renderer's provider subscribes to launch, progress,
   account and log events and refreshes summaries after mutations.

Each instance has an isolated directory under `instances/<id>/` with `mods/`, `logs/`, saves and
its own `options.txt`. Shared libraries, assets, version metadata and Java runtimes are stored at
the data-root level.

## Installation

`src/core/install.ts` installs a version into the shared root:

1. Fetch the Mojang version manifest and the selected version JSON.
2. For Fabric, fetch the loader profile from the Fabric meta API and merge it over the parent
   version with `mergeVersions` (deduplicating Maven coordinates, concatenating arguments and
   inheriting the parent's Java requirement).
3. Resolve libraries and natives with platform rules, including legacy Maven layouts and
   architecture aliases.
4. Resolve the asset index and individual assets.
5. Download missing artifacts with SHA-1 verification and bounded concurrency.
6. If `mirrorVanillaCache` is enabled, try to hard-link matching files from the official
   `.minecraft` cache before downloading. Hard links share disk blocks and survive deletion of the
   other path on NTFS.
7. Extract native libraries into the version's natives directory.

Downloads are serialized through a downloader with progress events. Partial files are written to
temporary paths and promoted only after verification.

## Launch lifecycle

`src/core/launch.ts` and the launch service coordinate a session:

1. Validate the instance, check that no other session is running, and resolve Java 25/21/17 based
   on the version requirements and settings. The launch slot is single: a game and a dedicated
   server cannot both run from the same Polaris data root.
2. Install missing game files and loader metadata.
3. Refresh Microsoft credentials if they are close to expiry.
4. Build the classpath and substitute launch placeholders (`${auth_player_name}`, UUID, assets
   root, natives directory, window size, etc.).
5. Build JVM arguments from the instance preset (Aikar, low-latency G1, ZGC, or custom) and
   Minecraft arguments from the version JSON. `-XX:+ZGenerational` is emitted only for Java 21–22;
   duplicate GC pause flags are never emitted.
6. Spawn the game detached from the launcher's console, writing combined stdout/stderr into
   `instances/<id>/logs/latest.log`.
7. Emit `game-started`; the main process optionally minimizes the window and sets the launcher to
   below-normal priority.
8. On exit, persist `lastPlayed` and accumulated `playtimeMs`, restore priority and window
   state, then emit `game-exited` and refresh summaries.

`finish` awaits the exit persistence callback (with a four-second cap) before emitting the exit
event, preventing the UI from refreshing before the new playtime is written.

Stop uses `taskkill /T /F` on Windows and bounds the wait so a missing process cannot stall the UI.
On Linux and macOS the child receives `SIGTERM`, then `SIGKILL` if it has not exited after ten
seconds. Dedicated servers get a graceful `stop\n` on stdin first. Game output streams are guarded
against EPIPE; the launcher must survive a closed console or detached parent process.

## Dedicated servers

A server is an instance with `kind: 'server'`, a port and an explicit `eulaAccepted` flag. It
reuses the same installation, mod, launch, logging and playtime pipeline as a game, but omits the
render/game-UI advice that makes no sense on a headless box. The server and game share the single
launch slot. Stop writes `stop\n` to the server console and waits for a clean exit; the hard-kill
path remains a bounded fallback. Servers are local-only: there is no remote panel, multi-user
management or port-forwarding service.

## Performance policy

`src/core/performance.ts` converts hardware into a plan:

- Tiers: entry, mainstream, high, enthusiast (based on GPU score and system resources). Tier
  shifts render distance by −2/0/+2/+4 chunks and feeds the recommended memory and JVM choices.
- Linux GPU names come from `lspci -mm`, with `nvidia-smi` as a fallback when pciutils is absent.
  macOS uses `system_profiler`; Windows uses CIM. Any detection failure degrades to an unknown
  GPU and the CPU/RAM heuristics instead of blocking startup.
- Recommended heap: 3 GB for 8 GB systems, 4 GB for 12–16 GB, 6 GB for 24 GB, 8 GB otherwise.
- Profiles:
  - **Competitive** — low render/simulation distance, minimal particles, no shadows, 260 FPS cap
    and low-latency G1 flags (`MaxGCPauseMillis=20`).
  - **Balanced** — moderate distance and particles, shadows on, 144 FPS cap, Aikar-style flags.
  - **Quality** — full distance/particles, 120 FPS cap, visual fidelity prioritized.
- All memory overrides are clamped to 1–32 GB. String deduplication is added only when the heap
  is at least 4 GB and the preset is not low-latency.
- Pack mods can carry hardware gates (for example `requires: 'nvidia'`); `evaluatePackMod` decides
  whether a mod is installable, skipped with a reason, or unsupported. Packs also declare a
  `target` of `client` or `server`.
- Applying a plan writes `options.txt` with a timestamped `.bak` backup. The game must be closed.

The JVM builder emits exactly one `-XX:MaxGCPauseMillis` value (a duplicate was fixed during live
testing). The game JVM is separate from the Electron process; lowering launcher priority cannot
slow the game.

## Appearance

`src/shared/appearance.ts` defines the three built-in wallpaper scenes and accent colors. Settings
persist the selected wallpaper, dim/blur tuning, motion preference and accent in `settings.json`.
Legacy custom, grid and none values are normalized to Aurora during load. The renderer applies
these through CSS variables; it never loads remote code.

`readGameUi`/`writeGameUi` in `src/core/performance.ts` parse and update only whitelisted vanilla
`options.txt` keys: GUI scale, FOV, brightness, chat opacity, chat scale, screen effects and the
attack indicator. The writer creates a timestamped `.bak` backup and requires the game to be
closed. No UI mod is injected. An animated in-game wallpaper would need a client mod and is
roadmap, not a hidden implementation detail.

## Modpacks

A chosen Modrinth pack release installs CurseForge-style as a new instance through
`createInstanceFromPack`: required and optional files are planned, `.mrpack` overrides are applied
inside the new instance, and the pack reference is persisted for later updates. `.mrpack` support
is Fabric-only; Quilt, Forge and NeoForge packs are rejected rather than half-installed. Packs
declare a client or server target and can gate individual mods on hardware. 

## Mods and curated packs

`ModrinthClient` wraps the public Modrinth v2 API. Search filters by project type, loader and game
version. Version selection prefers stable releases, then the newest compatible build, avoiding
pre-release/beta channels when a stable choice exists.

`ModsService`:

- Maintains a versioned `.polaris-index.json` inside each mods directory, but reconciles it against
  actual JARs so manually dropped mods appear and deleted files disappear.
- Installs required dependencies recursively with a visited set to avoid cycles.
- Rejects mods for vanilla instances at the service layer, not only in the UI.
- Skips a project when the exact version and file already exist.
- Deletes a previous JAR only after the new file is safe, and never deletes a replacement that
  shares the same filename.
- Toggles mods by renaming to `.disabled` and back.
- Curated packs (`src/shared/packs.ts`) apply through the same pipeline. Projects without a
  compatible Fabric build for the instance version are reported as unsupported and are never
  force-installed. Unsupported examples observed on 26.3 include ModernFix and ThreadTweak.

The pack descriptions are data, not install scripts. A pack can therefore gain or lose a mod as
its Modrinth compatibility changes without shipping a new launcher build. See the Modpacks
section above for the new-instance flow and the Fabric-only boundary.

## Accounts

- **Offline** — derives the Java-style v3 UUID from the name (`offlineUuid`), matching common
  offline launcher behavior.
- **Microsoft** — `AuthService` uses the consumers device-code endpoint, requests
  `XboxLive.signin offline_access`, exchanges the token through Xbox Live and XSTS, then obtains a
  Minecraft services token and profile. Tokens are refreshed before launch and written back to the
  account store.
- No OAuth client ID or secret is distributed. The user supplies an Azure public-client ID in
  Settings. This keeps Polaris independent of other launchers' Azure applications.
- Minecraft Services additionally require the Azure application to be authorized by Mojang.
  Microsoft/Xbox authentication can succeed while `POST /authentication/login_with_xbox` returns
  `403 Invalid app registration` for an unapproved app. The official application route is
  <https://aka.ms/AppRegInfo>. Polaris never imports another launcher's client ID or tokens;
  those are application-bound credentials, not portable login data.

Tokens are encrypted with Electron `safeStorage` and the OS credential store
where available. Systems without an encryption backend fall back to a marked
plaintext value so login still works.

## Renderer

`src/renderer/src/App.tsx` owns boot state, navigation, launch state, toasts, the global confirm
dialog and automatic mod-update checks. Pages are plain React components. The appearance and
in-game panels share the same settings and boot provider as the rest of the UI.
`mock.ts` implements the same API against in-memory data when `window.polaris` is absent, so the UI
can be developed in a normal browser and captured for the site.

Auto-update behavior (disabled by default): when an instance page is opened and no game is
running, Polaris asks Modrinth for compatible versions of installed projects and installs updates
before loading the detail view. A per-session set prevents repeated checks.

## Packaging

`scripts/dist.cjs` is the cross-platform packaging entry point. On Windows it runs the NSIS
installer build through electron-builder; on Linux it builds an AppImage. The Windows helper in
`scripts/prepare-win-codesign.ps1` only prepares the signing-tool cache and is skipped on Linux.
The app bundle includes only `out/main`, `out/preload`, `out/renderer` and `resources`; `out/site`
is deliberately excluded so a built site (and its installer download) cannot be packaged back into
the app.

- Windows: `npm run dist:win` produces `dist/Polaris-Setup-<version>.exe` (per-user NSIS, no
  elevation prompt, unsigned unless a certificate is configured). `dist:win:portable` retains
  the old single-file portable target.
- Linux: `npm run dist:linux` produces an AppImage. Debian packaging is not configured because it
  would require a real package homepage and maintainer email; AppImage is the supported CI path.
- `scripts/sync-site-download.cjs` verifies the versioned signed installer, writes
  `site/public/downloads/latest.json` and `.sha256`, and refreshes the stable
  `/downloads/Polaris-Setup.exe` redirect to the GitHub release asset. The installer itself is
  not copied into `out/site`, keeping the Pages upload small. If the manifest is absent, the page
  falls back to source-build instructions instead of leaving a dead download.
- `.github/workflows/build.yml` is manual-dispatch only. It builds and tests both platforms and
  uploads unsigned artifacts for review; it does not publish a GitHub Release. Signed Windows
  releases are published manually from the exact signed installer.

## Public server proxies

The Servers tab lets a signed-in Microsoft account claim a
`name.embermc.site` address for a Minecraft Java server. The launcher never
opens a listening socket and Cloudflare Workers cannot accept raw TCP, so the
traffic path is:

```text
Minecraft client
  -> name.embermc.site (Cloudflare DNS, DNS-only)
  -> VPS relay :25565 (mc-router)
  -> resolved backend IP:port
```

The authoritative pieces:

| Piece | Responsibility |
| --- | --- |
| `src/shared/proxy.ts` | Shared name/host/port validation and reserved names |
| `src/core/proxies.ts` | Authenticated Worker client; verifies the Minecraft profile once per process |
| `src/main/ipc.ts` | Requires the active Microsoft account and registers it first |
| `website/api/worker.js` | Owns routes in the `ProxyRegistry` Durable Object, enforces ownership/limits, exposes the relay feed |
| `website/relay/sync.mjs` | Polls the relay feed and updates mc-router's authenticated REST API |
| `website/relay/lib.mjs` | Resolves targets, rejects private/reserved/self addresses, pins literals |

Proxy ownership is bound to a Minecraft UUID that the Worker verifies against
a live Minecraft identity, not to a self-registered friend code. The launcher
sends its current Minecraft access token once per process to
`POST /v1/proxies/verify`; the Worker verifies the Mojang-signed JWT locally
against the Minecraft authentication public keys and stores the verified UUID.
Cloudflare's egress is rejected by `api.minecraftservices.com`, so the public
keys are cached in KV under `mc:authkeys`. Seed or refresh that key from a host
that can reach `https://api.minecraftservices.com/publickeys`:

```sh
curl -fsS https://api.minecraftservices.com/publickeys \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.stringify(JSON.parse(s).authenticationKeys.map(k=>k.publicKey))))' \
  > mc-authkeys.json
node -e 'const k=require("./mc-authkeys.json"); if (!Array.isArray(k) || k.length === 0) throw new Error("empty key set")'

# Wrangler 2.x (older installs):
npx wrangler kv:key put mc:authkeys --namespace-id=<FRIENDS_ID> --path mc-authkeys.json

# Wrangler 3+ (KV writes default to local unless --remote is passed):
npx wrangler kv key put mc:authkeys --namespace-id=<FRIENDS_ID> --path=mc-authkeys.json --remote
```

The value is a JSON array of base64 SPKI strings; the raw
`{"authenticationKeys":[{"publicKey":"..."}]}` response is also accepted. Do
not set a TTL. Refresh the entry when Mojang rotates the authentication keys;
the Worker treats a non-empty cache as the trust anchor. The
`ProxyRegistry` Durable Object serializes claims, deletes, per-owner limits and
the global 2,000-route cap, so two accounts cannot claim the same name and a
failed index write cannot orphan a route. The relay feed requires the Worker
secret `RELAY_SECRET` and returns only the public route fields, plus the
tunnel public key and allocated port for hosted routes; it never returns the
account code.

The relay writes a `relay:heartbeat` key after it successfully reads the feed
and updates mc-router. `GET /v1/proxies` reports `relayReady` only while that
heartbeat is fresh, and `POST /v1/proxies` refuses new routes when it is not.
This keeps the launcher from handing out addresses while the relay is down.

Limits and abuse controls:

- Five routes per verified Minecraft account, one owner per name, and a global
  2,000-route cap enforced atomically by the registry.
- Names are 3–24 lowercase alphanumeric/hyphen labels, with reserved names,
  punycode and consecutive hyphens rejected.
- Targets must be public IPv4 literals or DNS hostnames. Ports below 1024 and
  common non-Minecraft service ports are rejected. IPv6 literals and Bedrock
  UDP are not accepted as targets.
- The relay resolves each hostname, drops loopback/RFC 1918/link-local/CGNAT/
  multicast/documentation/NAT64/ULA results, and registers the resulting
  literal address with mc-router. This prevents DNS rebinding and a second
  resolution at connect time.
- mc-router reads the Minecraft handshake, then pipes the raw TCP stream. It
  is not a protocol-aware tunnel or a content filter; the security boundary is
  the verified account, the target validation and the relay's public egress.
  It limits new connection rate, and the VPS firewall should allow only SSH and
  TCP 25565. Its management API is bound to the private Compose network and
  protected by `POLARIS_ROUTER_KEY`.
- Backends see the relay VPS as the source IP. Enabling mc-router's global
  PROXY protocol switch forwards the real address, but every backend must
  support the header. Target SRV records are not followed; the owner must enter
  the actual host and port.
- Deleting a route removes it from the next relay sync, usually within 30
  seconds. If the Worker or router is unreachable, the relay keeps its current
  routes and retries; a deleted route stays live until connectivity returns,
  so the relay process should be monitored.

The wildcard `*.embermc.site` A record must be **DNS-only**. Cloudflare's
orange-cloud proxy only forwards HTTP(S) ports; arbitrary Minecraft TCP needs
Spectrum (paid) or the relay VPS. See `website/relay/README.md` for the
deployment, secret rotation and verification steps.

### Hosted servers on the user's PC

A hosted route is a second route kind. The launcher creates the Fabric server
locally on a free port, then keeps an outbound SSH reverse tunnel open:

```text
Minecraft client
  -> name.embermc.site (DNS-only)
  -> VPS relay :25565 (mc-router)
  -> 172.28.0.1:30000-30099 (sshd reverse-forward listener)
  -> SSH tunnel from the user's PC
  -> 127.0.0.1:<local Minecraft port>
```

No inbound port is opened on the user's router, so CGNAT and ordinary home
routers work. Hosted instances set `server-ip=127.0.0.1`, so the Minecraft
server itself does not listen on the LAN; only the SSH tunnel can reach it. The relay port range is fixed and each hosted route gets exactly one
port:

- `ProxyRegistry` allocates the lowest free port in `30000-30099`, stores the
  launcher's ed25519 public key, and enforces three hosted routes per account.
- The relay feed delivers `{ kind: 'hosted', remotePort, publicKey }`. The
  relay ignores any host/port in that record and always maps the name to
  `172.28.0.1:<remotePort>`.
- `sync.mjs` rewrites `/home/polaris-tunnel/keys/authorized_keys` atomically
  with one line per route:
  `no-agent-forwarding,no-pty,no-user-rc,no-X11-forwarding,permitlisten="172.28.0.1:<port>" ssh-ed25519 <key> polaris-<name>`.
  `restrict` cannot be used because it disables forwarding, so the individual
  restrictions are listed and sshd_config sets `AllowTcpForwarding remote`.
  sshd also uses an absolute `AuthorizedKeysFile` (ignoring `.ssh` and
  `authorized_keys2`), `ForceCommand /bin/false`, `PermitUserRC no`, and a
  server-side `PermitListen 172.28.0.1:*` so a tampered key still cannot bind a
  public interface.
- The `polaris-tunnel` account has a nologin shell, no password, and no PTY,
  agent, X11, stream-local or tunnel forwarding. It can only bind the port in
  its own key's `permitlisten`.
- The relay writes `keys/active_ports` on every sync. A root systemd timer
  kills any `sshd` listener on `172.28.0.1:30000-30099` whose port is no longer
  active, so a deleted route cannot keep receiving traffic. The Worker also
  quarantines a deleted port for five minutes and skips ports the relay
  reports as still listening.
- The compose network uses a fixed `172.28.0.0/16` subnet so the gateway is
  always `172.28.0.1`. The host firewall must allow traffic from that subnet to
  `172.28.0.1:30000-30099`; the relay deployment includes a systemd unit for
  that rule.

The launcher stores the private key under `<Polaris data>/tunnel/`, pins the
relay's ed25519 host key in a generated `known_hosts`, and supervises the SSH
process with `ExitOnForwardFailure=yes` and server-alive probes. A lost tunnel
is retried with backoff; an authentication, host-key or port-bind failure is
reported as an error instead of retrying forever. Stopping the server stops
the tunnel. Deleting the address removes the route and key but leaves the
local server files and process untouched.

The relay must not trust the Worker-supplied target for hosted routes. It
validates the name, the `ssh-ed25519` key shape and the port range, dedupes
keys and ports, and builds the backend from its own gateway constant. This
keeps a compromised feed from turning the relay into a proxy for arbitrary
private services.

Operational notes:

- `POLARIS_TUNNEL_AUTH_KEYS` must point at the mounted
  `/home/polaris-tunnel/keys/authorized_keys`; the Compose service runs as the
  tunnel user's uid `1500` so it can replace the file atomically.
- Changing the tunnel host or host key requires updating
  `src/core/tunnel.ts` (or the `POLARIS_TUNNEL_HOST` /
  `POLARIS_TUNNEL_HOST_KEY` overrides) before shipping a launcher build.
- Restarting the relay briefly interrupts every public route. Existing hosted
  tunnels reconnect automatically; the Worker keeps the same allocated port.

## Showcase site

`site/` is a standalone static HTML/CSS/JavaScript site with no external fonts or libraries by
default, no imports from the renderer, and no third-party scripts until the optional feedback form
loads Turnstile. Vite serves it on port 4180 for local review (`npm run site`) and writes
the production copy to `out/site` (`npm run build:site`). The gallery is captured from the
renderer mock, so it contains no real account or token data. Release copy and performance numbers
are kept honest: the site explains the performance lab from the actual plan logic and labels
in-game animated wallpapers as roadmap. The download section
serves the real Windows installer and its SHA-256; Linux is presented as an experimental source
build rather than a hosted binary.

The optional bug-report form lazy-loads Cloudflare Turnstile only after the visitor interacts with
it. It posts the Turnstile token and report text to the Worker's `POST /v1/feedback` endpoint. The
Worker verifies the token server-side, checks the `bug-report` action and the
`polaris-client.pages.dev` hostname, rate-limits the caller, and returns a prefilled GitHub issue
URL. The message is processed transiently; it is not stored or logged. CORS is granted only to the
showcase origin for this one endpoint. The Turnstile widget must allow
`polaris-client.pages.dev` and use the `bug-report` action. Production CORS and hostname checks
allow only that origin, so `npm run site` previews cannot submit the form; use a separate
development Worker or add the preview hostname to both allowlists temporarily. The Worker needs `TURNSTILE_SECRET`; if it is missing or verification
is unavailable, the endpoint fails closed. Set the secret before deploying:

```sh
npx wrangler secret put TURNSTILE_SECRET --name polaris-api
```

`build/icon.svg` is the source for the original Polaris mark. `scripts/render-icons.cjs`
(`npm run icons`) generates the 1024px PNG and multi-size ICO; the renderer uses
`src/renderer/public/polaris.svg`, and the site uses `site/assets/polaris.svg`.

## Logging and failure handling

- `Logger` writes to the launcher log and console; console/file failures are non-fatal.
- `process.stdout` and `process.stderr` have error listeners to absorb EPIPE when the app is
  launched detached. This fixed a busy loop caused by recursively logging uncaught EPIPE errors.
- The `latest.log` stream is only written while open; stop and quit paths await their cleanup.
- IPC handlers throw typed errors that the renderer converts into toasts; the renderer does not
  receive stack traces or filesystem paths it did not request.

## Testing

`tests/core.test.ts` covers rule evaluation, Maven parsing, version merging, native resolution,
argument flattening, offline UUIDs, JVM flags, profile options, heap clamping, in-game
`options.txt` round-trips and clamping, pack hardware gates and server targets,
ZGC generation gating, `.mrpack` parsing/loader rejection and path guards. Live integration testing
was performed against Minecraft 26.3 with Fabric 0.19.5, Java 25 and a 17-mod performance/QoL
stack, including launch, in-game mod initialization, stop, playtime persistence and log capture.
