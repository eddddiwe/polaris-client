# Polaris Minecraft relay

This directory runs the public TCP side of the Servers tab. It turns routes
claimed in the launcher into `name.embermc.site` Minecraft Java addresses.

## What it is

- [`itzg/mc-router`](https://github.com/itzg/mc-router) 1.56.1 (MIT) accepts
  Minecraft TCP connections, reads the handshake hostname, and forwards the
  raw stream to the matching backend.
- `sync.mjs` polls the Polaris Worker's relay feed every 15 seconds, resolves
  every target once, rejects private/reserved addresses, and updates
  mc-router's authenticated REST API. Routes become active immediately and the
  sync re-adds them if mc-router restarts.
- Pinning the resolved IP in the route prevents a DNS rebind between the sync
  and the actual connection.

The relay does not terminate Minecraft encryption. It only reads the first
handshake packet to choose a backend, then pipes bytes in both directions.

## Requirements

- A VPS with a public IPv4 address, Ubuntu 22.04/24.04 or Debian 12.
- 1 vCPU and 1 GB RAM is enough for a small relay. Bandwidth is the real cost:
  every player's traffic passes through the VPS.
- Docker Engine with the Compose plugin.
- Inbound TCP `25565` and your SSH port. No UDP port is needed; Bedrock is not
  supported.
- The Worker must have a `RELAY_SECRET` secret and the `PROXY_REGISTRY`
  Durable Object binding/migration from `website/api/wrangler.toml`.

## 1. Create both secrets

Generate two independent random values on the VPS:

```sh
openssl rand -base64 48
openssl rand -base64 48
```

The first is `POLARIS_RELAY_SECRET` (Worker ⇄ sync). Store it as the Worker
secret from the repository:

```sh
npx wrangler secret put RELAY_SECRET --name polaris-api
```

The second is `POLARIS_ROUTER_KEY` (sync ⇄ mc-router). It never leaves the
VPS.

Create `.env` in this directory:

```sh
POLARIS_RELAY_SECRET=the-first-value
POLARIS_ROUTER_KEY=the-second-value
POLARIS_RELAY_PUBLIC_IPS=203.0.113.10
POLARIS_RELAY_ENABLE_IPV6=false
```

`POLARIS_RELAY_PUBLIC_IPS` is the VPS's public IPv4 address and, if it has
one, its public IPv6 address, comma-separated. The example above is a
placeholder; replace it with the real address. Literal public IPs only; the
sync exits if the value is empty, contains a hostname, or contains a private
address. The relay refuses to create a route that points back at itself.

`POLARIS_RELAY_ENABLE_IPV6` defaults to `false` because Docker's default
bridge has no IPv6 route. With it off, a target that resolves only to AAAA is
skipped as `ipv6-only`. Enable it only after confirming the container has
working outbound IPv6.

Then restrict the file:

```sh
chmod 600 .env
```

Do not commit `.env`. It is ignored by the repository's root `.gitignore`
because it matches the `.env` rule; verify with `git check-ignore .env` before
committing anything.

## 2. Point the wildcard at the VPS

In the Cloudflare dashboard for `embermc.site`, add:

| Type | Name | Content | Proxy status | TTL |
| --- | --- | --- | --- | --- |
| A | `*` | `<VPS public IPv4>` | **DNS only** (grey cloud) | Auto |

`*.embermc.site` covers every claimed name. Existing explicit records (such as
`www` or `api`) still win over the wildcard.

**Do not enable the orange-cloud proxy.** Cloudflare's normal proxy only handles
HTTP(S) ports. Minecraft TCP would be refused; only the paid Spectrum product
can proxy arbitrary TCP. The record must be DNS-only.

## 3. Start the relay

Copy this directory to the VPS, then:

```sh
cd website/relay
cp .env.example .env
# edit .env and paste both secrets
docker compose up -d
docker compose logs -f
```

The sync logs `routes updated: +N -M` when routes change. A route claimed in
the launcher appears within roughly 15–30 seconds.

The mc-router API is bound to the private Compose network only. Do not add a
`ports:` entry for `8080`; the sync container reaches it at `router:8080`.

## 4. Verify

From another machine:

```sh
dig +short myserver.embermc.site
# must return the VPS IPv4

nc -vz myserver.embermc.site 25565
```

Then join `myserver.embermc.site` in Minecraft Java Edition. The default port
is 25565, so players do not type a port.

If the client says "Connection refused", check:

1. The A record is DNS-only and resolves to the VPS.
2. The VPS firewall allows TCP 25565.
3. `docker compose ps` shows both containers running.
4. `docker compose logs router` shows the hostname and a backend dial attempt.
5. The backend is reachable from the VPS (`nc -vz <target> <port>`).

## Backend visibility and SRV

- Backends see the relay VPS as the connection source. If your server relies on
  real player IPs for bans or allowlists, enable PROXY protocol on the backend
  and set `USE_PROXY_PROTOCOL: "true"` on the router. That is a global switch:
  only enable it when every backend supports it, otherwise Minecraft reads the
  header as garbage and connections fail.
- The relay resolves A/AAAA records only. Enter the actual server hostname and
  port; SRV-only addresses are not followed.

## Abuse and safety

- Targets are validated in the Worker (public IPv4/DNS only, port ≥ 1024,
  reserved names, five routes per verified Minecraft account, 2,000 routes
  globally) and again in `sync.mjs` after DNS resolution.
- Hosts resolving to loopback, RFC 1918, link-local, CGNAT, multicast,
  documentation, NAT64 or IPv6 unique-local ranges are skipped.
- AAAA-only targets are skipped as `ipv6-only` unless
  `POLARIS_RELAY_ENABLE_IPV6=true` and the container has working IPv6.
- mc-router rate-limits new connections. Add `CLIENTS_TO_DENY` or firewall
  rules if a source becomes abusive.
- Deleting a route in the launcher removes it from the next sync, usually
  within 30 seconds. A route can continue until the next successful sync.
- The sync writes a heartbeat after every successful update. If the relay or
  VPS stops, `relayReady` turns false and the launcher refuses new addresses.
- The relay sees player IPs and forwards traffic in plain TCP. It does not log
  player identities. Treat the VPS as production infrastructure and keep it
  patched.

## Operational notes

- Update the pinned mc-router image deliberately; review its release notes and
  change the tag in `docker-compose.yml`.
- The sync container runs as uid 1000 with a read-only root filesystem and only
  needs outbound HTTPS plus access to `router:8080`. It writes no files.
- To rotate the relay secret, update the Worker secret and `.env` together,
  then `docker compose up -d routes`.
- To rotate the router key, update both `.env` values and
  `docker compose up -d`.
- If the Worker or router is temporarily unreachable, the sync keeps the
  router's current routes and retries every 15 seconds.
