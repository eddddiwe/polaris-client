import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import type { ProxyRoute } from '@shared/types'
import {
  PROXY_DEFAULT_PORT,
  PROXY_DOMAIN,
  PROXY_MAX_ROUTES,
  normalizeProxyName,
  proxyAddress,
  validateProxyInput
} from '@shared/proxy'
import { errorMessage, formatRelative, useApp } from '../context'
import { Icon } from '../components/Icons'
import { EmptyState } from '../components/Feedback'

export function ServersPage(): JSX.Element {
  const { api, boot, toast, confirm, openAccount } = useApp()
  const active = boot.accounts.find((account) => account.id === boot.activeAccountId)
  const canUse = Boolean(active && active.type === 'microsoft' && active.friendCode)
  const accountId = active?.id ?? null

  const [routes, setRoutes] = useState<ProxyRoute[]>([])
  // null means "not checked yet or the check failed"; only a successful list
  // is allowed to say the relay is down.
  const [relayReady, setRelayReady] = useState<boolean | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [host, setHost] = useState('')
  const [port, setPort] = useState(String(PROXY_DEFAULT_PORT))
  const [creating, setCreating] = useState(false)
  const [deleting, setDeleting] = useState<string | null>(null)
  const [copied, setCopied] = useState<string | null>(null)
  const requestSeq = useRef(0)
  const accountRef = useRef(accountId)
  accountRef.current = accountId

  const refresh = useCallback(
    async (silent = false): Promise<void> => {
      const seq = ++requestSeq.current
      const requestAccount = accountId
      if (!canUse) {
        setRoutes([])
        setRelayReady(null)
        setError(null)
        setLoading(false)
        return
      }
      if (!silent) setLoading(true)
      try {
        const list = await api.proxiesList()
        if (seq !== requestSeq.current || requestAccount !== accountRef.current) return
        setRoutes(list.routes)
        setRelayReady(list.relayReady)
        setError(null)
      } catch (err) {
        if (seq !== requestSeq.current || requestAccount !== accountRef.current) return
        setError(errorMessage(err))
        // A failed load tells us nothing about relay readiness. Leave it
        // unknown so the form is disabled without claiming the relay is down.
        setRelayReady(null)
      } finally {
        if (seq === requestSeq.current && requestAccount === accountRef.current) {
          setLoading(false)
        }
      }
    },
    [api, canUse, accountId]
  )

  useEffect(() => {
    // Switching Microsoft accounts must never display the previous account's
    // routes or let a delete carry over to the new account.
    setRoutes([])
    setRelayReady(null)
    setError(null)
    void refresh()
    return () => {
      // Invalidate an in-flight list when the page unmounts or the account changes.
      requestSeq.current += 1
    }
  }, [refresh, accountId])

  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(null), 1800)
    return () => window.clearTimeout(timer)
  }, [copied])

  const previewName = normalizeProxyName(name) || 'yourname'
  const previewPort = Number(port)
  const atLimit = routes.length >= PROXY_MAX_ROUTES
  const disabled = atLimit || creating || relayReady !== true || loading

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (creating || relayReady !== true) return
    const input = { name: normalizeProxyName(name), host: host.trim().toLowerCase(), port: previewPort }
    const validation = validateProxyInput(input)
    if (validation) {
      toast(validation, 'error')
      return
    }
    setCreating(true)
    try {
      const route = await api.proxiesCreate(input)
      setRoutes((current) => [...current.filter((item) => item.name !== route.name), route].sort((a, b) => a.name.localeCompare(b.name)))
      setName('')
      setHost('')
      setPort(String(PROXY_DEFAULT_PORT))
      setError(null)
      toast(`${route.address} created. The relay will pick it up within 30 seconds.`, 'success')
    } catch (err) {
      toast(errorMessage(err), 'error')
    } finally {
      setCreating(false)
    }
  }

  const remove = async (route: ProxyRoute): Promise<void> => {
    if (deleting) return
    const confirmed = await confirm({
      title: 'Delete proxy?',
      message: `${route.address} will stop working within about 30 seconds. Your Minecraft server keeps running and is not changed.`,
      confirmLabel: 'Delete proxy',
      danger: true
    })
    if (!confirmed) return
    setDeleting(route.name)
    try {
      await api.proxiesRemove(route.name)
      setRoutes((current) => current.filter((item) => item.name !== route.name))
      toast('Proxy deleted')
    } catch (err) {
      toast(errorMessage(err), 'error')
    } finally {
      setDeleting(null)
    }
  }

  const copy = async (address: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(address)
      setCopied(address)
    } catch {
      toast('Could not copy to clipboard', 'error')
    }
  }

  return (
    <div className="servers-page">
      <div className="page-head">
        <div>
          <span className="eyebrow">Network</span>
          <h1>Servers</h1>
          <p className="page-sub">
            Give a Minecraft Java server a public address on {PROXY_DOMAIN}. No IP, no port, no DNS setup.
          </p>
        </div>
        {canUse && (
          <div className="page-actions">
            <button className="btn btn-ghost" onClick={() => void refresh()} disabled={loading}>
              <Icon name="refresh" size={15} /> Refresh
            </button>
          </div>
        )}
      </div>

      {!canUse ? (
        <EmptyState
          icon="server"
          title="Sign in to create a proxy"
          body={
            active?.type === 'offline'
              ? 'Offline accounts are local-only. Sign in with Microsoft so Polaris can tie proxy names to an account you own.'
              : 'Proxy addresses are tied to your Polaris account. Add a Microsoft account to claim a name.'
          }
          action={
            <button className="btn btn-primary" onClick={openAccount}>
              <Icon name="user" size={15} /> Add account
            </button>
          }
        />
      ) : (
        <>
          <div className="proxy-layout">
            <section className="panel proxy-create">
              <div className="panel-head">
                <div>
                  <span className="eyebrow">New address</span>
                  <h2>Create a proxy</h2>
                </div>
                <span className="panel-hint">
                  {routes.length}/{PROXY_MAX_ROUTES}
                </span>
              </div>

              {!loading && !error && relayReady === false && (
                <div className="proxy-notice" role="status">
                  <Icon name="info" size={14} />
                  <span>
                    New addresses are disabled until the relay reports in. Existing addresses may keep working.
                  </span>
                </div>
              )}

              <form onSubmit={(event) => void submit(event)}>
                <div className="form-grid">
                  <div className="field">
                    <label htmlFor="proxy-name">Subdomain</label>
                    <div className="proxy-name-field">
                      <input
                        id="proxy-name"
                        value={name}
                        onChange={(event) => setName(event.target.value)}
                        placeholder="myserver"
                        autoComplete="off"
                        spellCheck={false}
                        maxLength={40}
                        disabled={disabled}
                      />
                      <span>.{PROXY_DOMAIN}</span>
                    </div>
                  </div>
                  <div className="field">
                    <label htmlFor="proxy-port">Server port</label>
                    <input
                      id="proxy-port"
                      value={port}
                      onChange={(event) => setPort(event.target.value.replace(/[^0-9]/g, ''))}
                      inputMode="numeric"
                      autoComplete="off"
                      maxLength={5}
                      disabled={disabled}
                    />
                  </div>
                </div>

                <div className="field">
                  <label htmlFor="proxy-host">Server IP or hostname</label>
                  <input
                    id="proxy-host"
                    value={host}
                    onChange={(event) => setHost(event.target.value)}
                    placeholder="play.example.com"
                    autoComplete="off"
                    spellCheck={false}
                    maxLength={253}
                    disabled={disabled}
                  />
                  <span className="hint">Use the address your Minecraft server listens on. IPv4 and hostnames are supported.</span>
                </div>

                <div className="proxy-preview" aria-live="polite">
                  <span className="eyebrow">Players join</span>
                  <strong>{proxyName(previewName)}</strong>
                  <span>
                    {host.trim() ? `${host.trim()}:${previewPort || PROXY_DEFAULT_PORT}` : 'Your server IP and port'}
                  </span>
                </div>

                <button className="btn btn-primary proxy-submit" type="submit" disabled={disabled}>
                  {creating ? <span className="spinner spinner-sm" /> : <Icon name="plus" size={15} />}
                  {creating
                    ? 'Creating...'
                    : loading
                      ? 'Checking relay...'
                      : relayReady === false
                        ? 'Relay not ready'
                        : relayReady === null
                          ? 'Relay status unavailable'
                          : atLimit
                            ? `Limit of ${PROXY_MAX_ROUTES} reached`
                            : 'Create proxy'}
                </button>
                <p className="fine-print">
                  Java Edition only. The relay reads the Minecraft handshake, then forwards the raw TCP stream to your
                  server. Bedrock (UDP) is not supported. Polaris verifies your Minecraft account once before the
                  first address is created.
                </p>
              </form>
            </section>

            <section className="panel proxy-list-panel">
              <div className="panel-head">
                <div>
                  <span className="eyebrow">Your addresses</span>
                  <h2>Claimed names</h2>
                </div>
                <span className="panel-hint">{routes.length}</span>
              </div>

              {error && (
                <div className="inline-error" role="alert">
                  {error}
                </div>
              )}

              {loading ? (
                <div className="proxy-empty">
                  <span className="spinner" /> Loading proxies...
                </div>
              ) : routes.length === 0 ? (
                error ? null : (
                  <div className="proxy-empty">
                    <Icon name="globe" size={22} />
                    <strong>No proxies yet</strong>
                    <span>Create one and it will appear here with a copyable address.</span>
                  </div>
                )
              ) : (
                <div className="proxy-list">
                  {routes.map((route) => (
                    <div className="proxy-row" key={route.name}>
                      <span className="proxy-icon">
                        <Icon name="globe" size={16} />
                      </span>
                      <div className="proxy-copy">
                        <strong>{route.address}</strong>
                        <span>
                          {route.host}:{route.port} · added {formatRelative(route.createdAt)}
                        </span>
                      </div>
                      <button
                        className="icon-btn"
                        aria-label={`Copy ${route.address}`}
                        title="Copy address"
                        onClick={() => void copy(route.address)}
                      >
                        <Icon name={copied === route.address ? 'check' : 'copy'} size={14} />
                      </button>
                      <button
                        className="icon-btn"
                        aria-label={`Delete ${route.address}`}
                        title="Delete proxy"
                        disabled={deleting === route.name}
                        onClick={() => void remove(route)}
                      >
                        {deleting === route.name ? <span className="spinner spinner-sm" /> : <Icon name="trash" size={14} />}
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>

          <section className="panel proxy-help">
            <div className="panel-head">
              <div>
                <span className="eyebrow">How it works</span>
                <h2>One address, any host</h2>
              </div>
            </div>
            <div className="proxy-steps">
              <div>
                <span>01</span>
                <strong>Point</strong>
                <p>Enter the IP and port of a Minecraft Java server you run.</p>
              </div>
              <div>
                <span>02</span>
                <strong>Share</strong>
                <p>Players type your {PROXY_DOMAIN} address. The default port is hidden.</p>
              </div>
              <div>
                <span>03</span>
                <strong>Route</strong>
                <p>Polaris matches the handshake hostname and relays TCP to the right backend.</p>
              </div>
            </div>
            <p className="fine-print">
              Keep your server online for the proxy to work. Deleting a proxy only removes the public address; it never
              stops or modifies the backend server.
            </p>
          </section>
        </>
      )}
    </div>
  )
}

function proxyName(name: string): string {
  return name === 'yourname' ? `yourname.${PROXY_DOMAIN}` : proxyAddress(name)
}
