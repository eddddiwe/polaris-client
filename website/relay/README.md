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

## Hosted servers (SSH tunnels)

Hosted routes let a launcher create a Fabric server on the user's PC and
expose it without port forwarding. The relay receives an outbound SSH reverse
tunnel and maps the public name to `172.28.0.1:<allocated port>`.

The Compose network must keep its fixed gateway (`172.28.0.1`) and the sync
container must run as the `polaris-tunnel` uid so it can rewrite the dedicated
key directory. Prepare the VPS once:

```sh
# Choose a uid that is free on the host; the compose file uses 1500.
sudo useradd --system --create-home --home-dir /home/polaris-tunnel \
  --shell /usr/sbin/nologin --uid 1500 --user-group polaris-tunnel
sudo install -d -m 0700 -o polaris-tunnel -g polaris-tunnel /home/polaris-tunnel/keys
sudo install -m 0600 -o polaris-tunnel -g polaris-tunnel /dev/null \
  /home/polaris-tunnel/keys/authorized_keys
sudo install -m 0600 -o polaris-tunnel -g polaris-tunnel /dev/null \
  /home/polaris-tunnel/keys/active_ports

sudo tee /etc/ssh/sshd_config.d/polaris-tunnel.conf >/dev/null <<'EOF'
Match User polaris-tunnel
    PasswordAuthentication no
    KbdInteractiveAuthentication no
    PubkeyAuthentication yes
    AuthorizedKeysFile /home/polaris-tunnel/keys/authorized_keys
    PermitTTY no
    PermitUserRC no
    ForceCommand /bin/false
    AllowAgentForwarding no
    AllowStreamLocalForwarding no
    X11Forwarding no
    PermitTunnel no
    GatewayPorts clientspecified
    AllowTcpForwarding remote
    # Free a dead client's reverse-forward promptly after sleep or a network
    # change instead of waiting for the OS TCP keepalive.
    ClientAliveInterval 30
    ClientAliveCountMax 3
    # Only the bridge gateway, never a public interface. Each key still has an
    # exact permitlisten="172.28.0.1:<port>" in authorized_keys.
    PermitListen 172.28.0.1:*
EOF
sudo sshd -t && sudo systemctl reload ssh
```

`AllowTcpForwarding remote` permits `ssh -R` but rejects local and dynamic
forwarding. `AuthorizedKeysFile` is an absolute path so the user's `.ssh`
directory and `authorized_keys2` are ignored. `ForceCommand` and
`PermitUserRC no` block a shell/SFTP escape while leaving `ssh -N -R` intact.
Do not add `no-port-forwarding` or `restrict` to the `authorized_keys` line:
both disable the remote forward before `permitlisten` can apply. If the
installed OpenSSH does not accept the `172.28.0.1:*` wildcard, emit 100
`PermitListen 172.28.0.1:<port>` lines instead (the pattern is the same; some
older builds only keep one repeated value).

Allow the relay containers to reach the tunnel listeners. The host firewall
must accept traffic from the Compose subnet to the fixed gateway ports. The
existing INPUT policy already rejects public traffic to 30000-30099; do not
add a public ACCEPT:

```sh
sudo tee /usr/local/sbin/polaris-tunnel-firewall.sh >/dev/null <<'EOF'
#!/bin/sh
RULE_ARGS="-s 172.28.0.0/16 -d 172.28.0.1/32 -p tcp -m tcp --dport 30000:30099 -j ACCEPT"
iptables -C INPUT $RULE_ARGS 2>/dev/null || iptables -I INPUT 1 $RULE_ARGS
# Hosts with a default-ACCEPT INPUT policy also need an explicit public deny.
DENY_ARGS="-p tcp -m tcp --dport 30000:30099 -j REJECT --reject-with icmp-host-prohibited"
iptables -C INPUT $DENY_ARGS 2>/dev/null || iptables -A INPUT $DENY_ARGS
EOF
sudo chmod 0755 /usr/local/sbin/polaris-tunnel-firewall.sh
sudo tee /etc/systemd/system/polaris-tunnel-firewall.service >/dev/null <<'EOF'
[Unit]
Description=Polaris hosted-server tunnel firewall rule
After=docker.service
Requires=docker.service

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/polaris-tunnel-firewall.sh
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable --now polaris-tunnel-firewall.service
```

Deleting a route removes its key on the next sync, but an established SSH
session keeps its listener until it disconnects. A small host-side reaper
closes listeners whose port is no longer in the relay's `active_ports` file:

```sh
sudo tee /usr/local/sbin/polaris-tunnel-reaper.sh >/dev/null <<'EOF'
#!/bin/bash
set -u
FILE=/home/polaris-tunnel/keys/active_ports
[ -r "$FILE" ] || exit 0
now=$(date +%s)
mtime=$(stat -c %Y "$FILE" 2>/dev/null) || exit 0
# A stale file means the relay is down; do not kill live tunnels.
[ $((now - mtime)) -le 120 ] || exit 0
active=" $(tr '\n' ' ' < "$FILE") "
ss -H -ltnp 2>/dev/null | while read -r state recvq sendq local peer proc; do
  case "$local" in 172.28.0.1:30[0-9][0-9][0-9]) ;; *) continue ;; esac
  port=${local##*:}
  [ "$port" -ge 30000 ] && [ "$port" -le 30099 ] || continue
  case "$proc" in *sshd*) ;; *) continue ;; esac
  case "$active" in *" $port "*) continue ;; esac
  pid=$(printf '%s' "$proc" | sed -n 's/.*pid=\([0-9][0-9]*\).*/\1/p' | head -n1)
  [ -n "$pid" ] && kill "$pid" 2>/dev/null || true
done
EOF
sudo chmod 0755 /usr/local/sbin/polaris-tunnel-reaper.sh

sudo tee /etc/systemd/system/polaris-tunnel-reaper.service >/dev/null <<'EOF'
[Unit]
Description=Reap stale Polaris hosted-server SSH listeners
After=docker.service

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/polaris-tunnel-reaper.sh
EOF
sudo tee /etc/systemd/system/polaris-tunnel-reaper.timer >/dev/null <<'EOF'
[Unit]
Description=Run the Polaris tunnel reaper every 15 seconds

[Timer]
OnBootSec=30s
OnUnitActiveSec=15s
AccuracySec=1s
Unit=polaris-tunnel-reaper.service

[Install]
WantedBy=timers.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable --now polaris-tunnel-reaper.timer
```

The Worker also quarantines a deleted port for five minutes and skips any port
the relay reports as still listening, so a stale session cannot receive a new
tenant's traffic even if the reaper is delayed.

Verify both directions before claiming a real address:

```sh
# From the VPS, a manually authorized key should show a listener:
sudo ss -ltnp | grep 3000
sudo cat /home/polaris-tunnel/keys/active_ports
# From a Compose container, the gateway port must be reachable:
docker run --rm --network polaris-relay_relay node:22-alpine \
  node -e 'require("net").connect(30000,"172.28.0.1").on("connect",()=>process.exit(0)).on("error",e=>{console.error(e.code);process.exit(1)})'
```

The relay rewrites `authorized_keys` and `active_ports` from the feed; do not
edit either by hand. A route becomes live within roughly 15 seconds.

Upgrading an existing relay: create `/home/polaris-tunnel/keys` and chown it to
uid 1500 **before** `docker compose up`. If Compose starts first, Docker may
create it as root, the sync cannot write the key file, and it will log
`tunnel key sync failed`. Fix ownership with
`sudo chown -R polaris-tunnel:polaris-tunnel /home/polaris-tunnel/keys`.
A proxy-only deployment can omit `POLARIS_TUNNEL_AUTH_KEYS` and the keys mount;
hosted claims will then fail key propagation and be skipped, while ordinary
proxies keep working.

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
- The sync container runs as uid 1500 with a read-only root filesystem. It
  needs outbound HTTPS, `router:8080`, and write access to the mounted
  `/home/polaris-tunnel/keys` directory for `authorized_keys` and
  `active_ports`.
- To rotate the relay secret, update the Worker secret and `.env` together,
  then `docker compose up -d routes`.
- To rotate the router key, update both `.env` values and
  `docker compose up -d`.
- If the Worker or router is temporarily unreachable, the sync keeps the
  router's current routes and retries every 15 seconds.
