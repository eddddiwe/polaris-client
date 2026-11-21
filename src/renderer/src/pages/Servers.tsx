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
import { createButtonState } from './serversState'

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
  const [refreshing, setRefreshing] = useState(false)
  const [deleting, setDeleting] = useState<string | null>(null)
  const [copied, setCopied] = useState<{ address: string; nonce: number } | null>(null)
  const requestSeq = useRef(0)
  const mutationSeq = useRef(0)
  const copyNonce = useRef(0)
  const confirmingDelete = useRef(false)
  const accountRef = useRef(accountId)
  accountRef.current = accountId

  const refresh = useCallback(
    async (silent = false): Promise<void> => {
      const seq = ++requestSeq.current
      const requestAccount = accountId
      const mutation = mutationSeq.current
      if (!canUse) {
        setRoutes([])
        setRelayReady(null)
        setError(null)
        setLoading(false)
        setRefreshing(false)
        return
      }
      if (!silent) setLoading(true)
      else setRefreshing(true)
      try {
        const list = await api.proxiesList()
        if (
          seq !== requestSeq.current ||
          requestAccount !== accountRef.current ||
          mutation !== mutationSeq.current
        ) {
          return
        }
        setRoutes(list.routes)
        setRelayReady(list.relayReady)
        setError(null)
      } catch (err) {
        if (
          seq !== requestSeq.current ||
          requestAccount !== accountRef.current ||
          mutation !== mutationSeq.current
        ) {
          return
        }
        setError(errorMessage(err))
        // A failed load tells us nothing about relay readiness. Leave it
        // unknown so the form is disabled without claiming the relay is down.
        setRelayReady(null)
      } finally {
        if (seq === requestSeq.current && requestAccount === accountRef.current) {
          setLoading(false)
          setRefreshing(false)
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
    setRefreshing(false)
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
  const previewPort = port.trim() ? Number(port) : PROXY_DEFAULT_PORT
  const displayPort = previewPort >= 1 ? previewPort : PROXY_DEFAULT_PORT
  const atLimit = routes.length >= PROXY_MAX_ROUTES
  const disabled = atLimit || creating || relayReady !== true
  const createState = createButtonState({ creating, loading, relayReady, atLimit })
  const isMicrosoft = active?.type === 'microsoft'

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (creating || relayReady !== true || atLimit) return
    const requestAccount = accountId
    const input = { name: normalizeProxyName(name), host: host.trim().toLowerCase(), port: previewPort }
    const validation = validateProxyInput(input)
    if (validation) {
      toast(validation, 'error')
      return
    }
    setCreating(true)
    try {
      const route = await api.proxiesCreate(input)
      if (accountRef.current !== requestAccount) return
      mutationSeq.current += 1
      setRoutes((current) =>
        [...current.filter((item) => item.name !== route.name), route].sort((a, b) =>
          a.name.localeCompare(b.name)
        )
      )
      setName('')
      setHost('')
      setPort(String(PROXY_DEFAULT_PORT))
      setError(null)
      toast(`${route.address} created. The relay will pick it up within 30 seconds.`, 'success')
      void refresh(true)
    } catch (err) {
      if (accountRef.current === requestAccount) toast(errorMessage(err), 'error')
    } finally {
      setCreating(false)
    }
  }

  const remove = async (route: ProxyRoute): Promise<void> => {
    if (deleting || confirmingDelete.current) return
    const requestAccount = accountId
    confirmingDelete.current = true
    try {
      const confirmed = await confirm({
        title: 'Delete proxy?',
        message: `${route.address} will stop working within about 30 seconds. Your Minecraft server keeps running and is not changed.`,
        confirmLabel: 'Delete proxy',
        danger: true
      })
      if (!confirmed || accountRef.current !== requestAccount) return
      setDeleting(route.name)
      try {
        await api.proxiesRemove(route.name)
        if (accountRef.current !== requestAccount) return
        mutationSeq.current += 1
        setRoutes((current) => current.filter((item) => item.name !== route.name))
        toast('Proxy deleted')
        void refresh(true)
      } catch (err) {
        if (accountRef.current === requestAccount) toast(errorMessage(err), 'error')
      } finally {
        setDeleting(null)
      }
    } finally {
      confirmingDelete.current = false
    }
  }

  const copy = async (address: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(address)
      setCopied({ address, nonce: ++copyNonce.current })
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
            <button
              className="btn btn-ghost"
              onClick={() => void refresh(true)}
              disabled={loading || refreshing || creating || deleting !== null}
            >
              {refreshing ? (
                <span className="spinner spinner-sm" />
              ) : (
                <Icon name="refresh" size={15} />
              )}{' '}
              Refresh
            </button>
          </div>
        )}
      </div>

      {!canUse ? (
        <EmptyState
          icon="server"
          title="Sign in to create a proxy"
          body={
            isMicrosoft
              ? 'This Microsoft account has no Polaris profile yet. Sign in again to create one.'
              : active?.type === 'offline'
                ? 'Offline accounts are local-only. Sign in with Microsoft so Polaris can tie proxy names to an account you own.'
                : 'Proxy addresses are tied to your Polaris account. Add a Microsoft account to claim a name.'
          }
          action={
            <button className="btn btn-primary" onClick={openAccount}>
              <Icon name="user" size={15} /> {isMicrosoft ? 'Sign in again' : 'Add account'}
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
                  <span className="sr-only"> addresses used</span>
                </span>
              </div>

              {!loading && relayReady !== true && (
                <div className="proxy-notice">
                  <Icon name="info" size={14} />
                  <span role="status">
                    {error
                      ? 'Relay status is unavailable. Check again.'
                      : relayReady === false
                        ? 'New addresses are disabled until the relay reports in. Existing addresses may keep working.'
                        : 'Relay status is unavailable.'}
                  </span>
                  <button
                    className="btn btn-ghost btn-sm"
                    onClick={() => void refresh(true)}
                    disabled={refreshing}
                  >
                    Check again
                  </button>
                </div>
              )}

              <form onSubmit={(event) => void submit(event)}>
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
                      aria-describedby="proxy-preview"
                    />
                    <span>.{PROXY_DOMAIN}</span>
                  </div>
                </div>

                <div className="form-grid">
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
                      aria-describedby="proxy-preview"
                    />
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
                <span className="hint">
                  Use the address your Minecraft server listens on. IPv4 and hostnames are supported.
                </span>

                <div className="proxy-preview" id="proxy-preview">
                  <span className="eyebrow">Players join</span>
                  <strong>{proxyName(previewName)}</strong>
                  <span>
                    {host.trim() ? `${host.trim()}:${displayPort}` : 'Your server IP and port'}
                  </span>
                </div>

                <button
                  className="btn btn-primary proxy-submit"
                  type="submit"
                  disabled={createState.disabled}
                >
                  {creating ? <span className="spinner spinner-sm" /> : <Icon name="plus" size={15} />}
                  {createState.label}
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
                <span className="panel-hint">
                  {routes.length}
                  <span className="sr-only"> claimed addresses</span>
                </span>
                {refreshing && routes.length > 0 && (
                  <span className="spinner spinner-sm" title="Checking relay" />
                )}
              </div>

              {error && (
                <div className="inline-error" role="alert">
                  {error}
                </div>
              )}

              <span role="status" className="sr-only" key={copied?.nonce ?? 0}>
                {copied ? `${copied.address} copied` : ''}
              </span>

              {loading && routes.length === 0 ? (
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
                <div className="proxy-list" role="list">
                  {routes.map((route) => (
                    <div className="proxy-row" key={route.name} role="listitem">
                      <span className="proxy-icon">
                        <Icon name="globe" size={16} />
                      </span>
                      <div className="proxy-copy">
                        <strong title={route.address}>{route.address}</strong>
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
                        <Icon
                          name={copied?.address === route.address ? 'check' : 'copy'}
                          size={14}
                        />
                      </button>
                      <button
                        className="icon-btn"
                        aria-label={`Delete ${route.address}`}
                        title="Delete proxy"
                        disabled={deleting !== null}
                        onClick={() => void remove(route)}
                      >
                        {deleting === route.name ? (
                          <span className="spinner spinner-sm" />
                        ) : (
                          <Icon name="trash" size={14} />
                        )}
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
                <h2>One address, any public host</h2>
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
