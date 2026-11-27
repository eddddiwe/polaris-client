import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import type { HostedServerStatus, HostedTools, ProxyRoute, VersionSummary } from '@shared/types'
import {
  PROXY_DEFAULT_PORT,
  PROXY_DOMAIN,
  PROXY_MAX_ROUTES,
  normalizeProxyName,
  proxyAddress,
  validateProxyInput,
  validateProxyName
} from '@shared/proxy'
import { errorMessage, formatRelative, useApp } from '../context'
import { Icon } from '../components/Icons'
import { EmptyState, Modal } from '../components/Feedback'
import { createButtonState } from './serversState'

type CreateMode = 'host' | 'forward'

export function ServersPage(): JSX.Element {
  const { api, boot, toast, confirm, openAccount, settings } = useApp()
  const active = boot.accounts.find((account) => account.id === boot.activeAccountId)
  const canUse = Boolean(active && active.type === 'microsoft' && active.friendCode)
  const accountId = active?.id ?? null

  const [routes, setRoutes] = useState<ProxyRoute[]>([])
  const [hosted, setHosted] = useState<HostedServerStatus[]>([])
  const [tools, setTools] = useState<HostedTools | null>(null)
  const [versions, setVersions] = useState<VersionSummary[]>([])
  // null means "not checked yet or the check failed"; only a successful list
  // is allowed to say the relay is down.
  const [relayReady, setRelayReady] = useState<boolean | null>(null)
  const [routesLoaded, setRoutesLoaded] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [versionError, setVersionError] = useState<string | null>(null)
  const [mode, setMode] = useState<CreateMode>('host')
  const [name, setName] = useState('')
  const [host, setHost] = useState('')
  const [port, setPort] = useState(String(PROXY_DEFAULT_PORT))
  const [mcVersion, setMcVersion] = useState(boot.latestVersion ?? '')
  const [memoryGb, setMemoryGb] = useState(4)
  const [eula, setEula] = useState(false)
  const [creating, setCreating] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [deleting, setDeleting] = useState<string | null>(null)
  const [acting, setActing] = useState<string | null>(null)
  const [managing, setManaging] = useState(false)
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
        setHosted([])
        setRoutesLoaded(false)
        setRelayReady(null)
        setError(null)
        setLoading(false)
        setRefreshing(false)
        return
      }
      if (!silent) setLoading(true)
      else setRefreshing(true)
      try {
        const [list, hostedList] = await Promise.all([
          api.proxiesList(),
          api.hostedStatus().catch(() => null)
        ])
        if (
          seq !== requestSeq.current ||
          requestAccount !== accountRef.current ||
          mutation !== mutationSeq.current
        ) {
          return
        }
        setRoutes(list.routes)
        setRoutesLoaded(true)
        if (hostedList) setHosted(hostedList)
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
    setHosted([])
    setRoutesLoaded(false)
    setRelayReady(null)
    setError(null)
    setVersionError(null)
    setManaging(false)
    setRefreshing(false)
    void refresh()
    return () => {
      // Invalidate an in-flight list when the page unmounts or the account changes.
      requestSeq.current += 1
    }
  }, [refresh, accountId])

  useEffect(() => {
    if (!canUse) {
      setTools(null)
      return
    }
    let cancelled = false
    void api
      .hostedTools()
      .then((result) => {
        if (!cancelled) setTools(result)
      })
      .catch(() => {
        if (!cancelled) setTools(null)
      })
    return () => {
      cancelled = true
    }
  }, [api, canUse, accountId])

  useEffect(() => {
    if (!canUse) return
    let cancelled = false
    const tick = async (): Promise<void> => {
      try {
        const list = await api.hostedStatus()
        if (!cancelled && accountRef.current === accountId) setHosted(list)
      } catch {
        // Keep the last known state; the next tick retries.
      }
    }
    const timer = window.setInterval(() => void tick(), 4000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [api, canUse, accountId])

  useEffect(() => {
    if (mode !== 'host' || versions.length > 0) return
    let cancelled = false
    void api
      .versions(settings.showSnapshots)
      .then((list) => {
        if (cancelled) return
        setVersions(list)
        setVersionError(null)
        setMcVersion((current) => current || list.find((item) => item.type === 'release')?.id || list[0]?.id || '')
      })
      .catch((err) => {
        if (!cancelled) setVersionError(errorMessage(err))
      })
    return () => {
      cancelled = true
    }
  }, [api, mode, settings.showSnapshots, versions.length])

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

  const memoryMaxGb = useMemo(
    () =>
      Math.max(
        1,
        Math.floor(Math.min(16384, Math.max(4096, boot.hardware.ramGb * 1024 * 0.5)) / 1024)
      ),
    [boot.hardware.ramGb]
  )
  const memoryGigabytes = Math.max(1, Math.min(memoryMaxGb, Math.round(memoryGb || 4)))
  const memory = memoryGigabytes * 1024

  const versionOptions = useMemo(
    () =>
      versions.map((version) => (
        <option key={version.id} value={version.id}>
          {version.id} {version.type !== 'release' ? `(${version.type})` : ''}
        </option>
      )),
    [versions]
  )

  const hostValidation = validateProxyName(name)
  const hostDisabled =
    disabled || creating || !mcVersion || !eula || tools?.available === false

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (creating || relayReady !== true || atLimit) return
    const requestAccount = accountId
    if (mode === 'host') {
      if (hostValidation) {
        toast(hostValidation, 'error')
        return
      }
      if (!mcVersion) {
        toast('Choose a Minecraft version.', 'error')
        return
      }
      if (!eula) {
        toast('Accept the Minecraft EULA before starting a server.', 'error')
        return
      }
      setCreating(true)
      try {
        const status = await api.hostedCreate({
          name: normalizeProxyName(name),
          mcVersion,
          memoryMb: memory,
          eulaAccepted: true
        })
        if (accountRef.current !== requestAccount) return
        mutationSeq.current += 1
        setHosted((current) => [
          ...current.filter((item) => item.routeName !== status.routeName),
          status
        ])
        setName('')
        setEula(false)
        setError(null)
        toast(`${status.address} is live. The relay will route players to this PC.`, 'success')
        setManaging(true)
        void refresh(true)
      } catch (err) {
        if (accountRef.current === requestAccount) toast(errorMessage(err), 'error')
      } finally {
        setCreating(false)
      }
      return
    }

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
      setManaging(true)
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
    const hostedRoute = route.kind === 'hosted'
    confirmingDelete.current = true
    try {
      const confirmed = await confirm({
        title: hostedRoute ? 'Delete hosted address?' : 'Delete proxy?',
        message: hostedRoute
          ? `${route.address} and its tunnel will stop working within about 30 seconds. The Minecraft server on this PC keeps running and its files are not changed.`
          : `${route.address} will stop working within about 30 seconds. Your Minecraft server keeps running and is not changed.`,
        confirmLabel: hostedRoute ? 'Delete address' : 'Delete proxy',
        danger: true
      })
      if (!confirmed || accountRef.current !== requestAccount) return
      setDeleting(route.name)
      try {
        await api.proxiesRemove(route.name)
        if (accountRef.current !== requestAccount) return
        mutationSeq.current += 1
        setRoutes((current) => current.filter((item) => item.name !== route.name))
        setHosted((current) => current.filter((item) => item.routeName !== route.name))
        toast(hostedRoute ? 'Hosted address deleted' : 'Proxy deleted')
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

  const startHosted = async (route: ProxyRoute): Promise<void> => {
    if (acting) return
    const requestAccount = accountId
    setActing(route.name)
    try {
      const status = await api.hostedStart(route.name)
      if (accountRef.current !== requestAccount) return
      setHosted((current) => [
        ...current.filter((item) => item.routeName !== status.routeName),
        status
      ])
      toast(`${status.address} tunnel is ${status.tunnel}.`, 'success')
    } catch (err) {
      if (accountRef.current === requestAccount) toast(errorMessage(err), 'error')
    } finally {
      setActing(null)
    }
  }

  const stopHosted = async (route: ProxyRoute): Promise<void> => {
    const status = hosted.find((item) => item.routeName === route.name)
    if (!status || acting) return
    const requestAccount = accountId
    setActing(route.name)
    try {
      await api.hostedStop(status.instanceId)
      if (accountRef.current !== requestAccount) return
      setHosted((current) =>
        current.map((item) =>
          item.routeName === route.name
            ? { ...item, serverRunning: false, tunnel: 'stopped', message: undefined }
            : item
        )
      )
      toast('Server stopped. The public address is offline until you start it again.')
    } catch (err) {
      if (accountRef.current === requestAccount) toast(errorMessage(err), 'error')
    } finally {
      setActing(null)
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

  const hostedFor = (nameValue: string): HostedServerStatus | undefined =>
    hosted.find((item) => item.routeName === nameValue)
  const hostedWarning = hosted.find(
    (item) => item.tunnel === 'error' || item.tunnel === 'retrying'
  )

  // A local record can outlive its Worker route (deleted from another PC or
  // an admin cleanup). Render it so the user can delete the stale local state.
  const displayRoutes = useMemo(() => {
    const names = new Set(routes.map((route) => route.name))
    const orphans: ProxyRoute[] = routesLoaded
      ? hosted
          .filter((status) => !names.has(status.routeName))
          .map((status) => ({
            name: status.routeName,
            address: status.address,
            kind: 'hosted',
            remotePort: status.remotePort,
            createdAt: 0
          }))
      : []
    return [...routes, ...orphans].sort((a, b) => a.name.localeCompare(b.name))
  }, [routes, hosted, routesLoaded])
  const relayNames = useMemo(() => new Set(routes.map((route) => route.name)), [routes])

  return (
    <div className="servers-page">
      <div className="page-head">
        <div>
          <span className="eyebrow">Network</span>
          <h1>Servers</h1>
          <p className="page-sub">
            Host a Fabric server on this PC or forward an existing one. Players join a{' '}
            {PROXY_DOMAIN} address — no port forwarding, no DNS setup.
          </p>
        </div>
        {canUse && (
          <div className="page-actions">
            <button
              className="btn btn-ghost"
              onClick={() => setManaging(true)}
              aria-haspopup="dialog"
              aria-expanded={managing}
            >
              <Icon name="list" size={15} /> Manage addresses
              {displayRoutes.length > 0 ? ` (${displayRoutes.length})` : ''}
            </button>
            <button
              className="btn btn-ghost"
              onClick={() => void refresh(true)}
              disabled={loading || refreshing || creating || deleting !== null || acting !== null}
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
          <div className="proxy-layout proxy-layout-single">
            <section className="panel proxy-create">
              <div className="panel-head">
                <div>
                  <span className="eyebrow">{mode === 'host' ? 'This PC' : 'Existing server'}</span>
                  <h2>{mode === 'host' ? 'Host a server' : 'Create a proxy'}</h2>
                </div>
                <span className="panel-hint">
                  {routes.length}/{PROXY_MAX_ROUTES}
                  <span className="sr-only"> addresses used</span>
                </span>
              </div>

              <div className="segmented wide proxy-mode" role="group" aria-label="Address type">
                <button
                  type="button"
                  className={mode === 'host' ? 'active' : ''}
                  aria-pressed={mode === 'host'}
                  onClick={() => setMode('host')}
                  disabled={creating}
                >
                  <Icon name="server" size={14} /> Host on this PC
                </button>
                <button
                  type="button"
                  className={mode === 'forward' ? 'active' : ''}
                  aria-pressed={mode === 'forward'}
                  onClick={() => setMode('forward')}
                  disabled={creating}
                >
                  <Icon name="globe" size={14} /> Forward existing
                </button>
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
                    aria-busy={refreshing}
                  >
                    {refreshing ? <span className="spinner spinner-sm" /> : null}
                    {refreshing ? 'Checking…' : 'Check again'}
                  </button>
                </div>
              )}

              {mode === 'host' && tools?.available === false && (
                <div className="proxy-notice proxy-notice-warn" role="status">
                  <Icon name="info" size={14} />
                  <span>{tools.detail}</span>
                </div>
              )}

              {hostedWarning && (
                <div className="proxy-notice proxy-notice-warn" role="status">
                  <Icon name="info" size={14} />
                  <span>
                    A hosted server tunnel is{' '}
                    {hostedWarning.tunnel === 'error' ? 'in error' : 'reconnecting'}.
                    {hostedWarning.message ? ` ${hostedWarning.message}` : ''}
                  </span>
                  <button className="btn btn-ghost btn-sm" onClick={() => setManaging(true)}>
                    Open list
                  </button>
                </div>
              )}

              {mode === 'host' && versionError && (
                <div className="inline-error" role="alert">
                  Could not load Minecraft versions: {versionError}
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
                      disabled={creating}
                      aria-describedby="proxy-preview"
                    />
                    <span>.{PROXY_DOMAIN}</span>
                  </div>
                </div>

                {mode === 'host' ? (
                  <>
                    <div className="form-grid">
                      <div className="field">
                        <label htmlFor="hosted-version">Minecraft version</label>
                        <select
                          id="hosted-version"
                          value={mcVersion}
                          onChange={(event) => setMcVersion(event.target.value)}
                          disabled={creating}
                        >
                          {versionOptions.length === 0 && <option value="">Loading versions…</option>}
                          {versionOptions}
                        </select>
                      </div>
                      <div className="field">
                        <label htmlFor="hosted-memory">Memory (GB)</label>
                        <input
                          id="hosted-memory"
                          type="number"
                          min={1}
                          max={memoryMaxGb}
                          step={1}
                          value={memoryGigabytes}
                          onChange={(event) => setMemoryGb(Number(event.target.value))}
                          disabled={creating}
                        />
                        <span className="hint">4 GB recommended. Up to {memoryMaxGb} GB on this PC.</span>
                      </div>
                    </div>
                    <span className="hint">
                      Fabric + Server Performance pack. The server runs on this PC and stays online only
                      while the PC is awake and Polaris keeps its tunnel open.
                    </span>
                    <label className="eula-row eula-create">
                      <input
                        type="checkbox"
                        checked={eula}
                        onChange={(event) => setEula(event.target.checked)}
                        disabled={creating}
                      />
                      <span>
                        <strong>Accept the Minecraft EULA</strong>
                        <small>
                          Required to start. Read it at{' '}
                          <button
                            type="button"
                            className="link"
                            onClick={() => void api.openExternal('https://www.minecraft.net/en-us/eula')}
                          >
                            minecraft.net/eula
                          </button>
                          .
                        </small>
                      </span>
                    </label>
                  </>
                ) : (
                  <>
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
                          disabled={creating}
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
                          disabled={creating}
                        />
                      </div>
                    </div>
                    <span className="hint">
                      Use the address your Minecraft server listens on. IPv4 and hostnames are supported.
                    </span>
                  </>
                )}

                <div className="proxy-preview" id="proxy-preview">
                  <span className="eyebrow">Players join</span>
                  <strong>{proxyName(previewName)}</strong>
                  <span>
                    {mode === 'host'
                      ? `Fabric ${mcVersion || 'server'} on this PC · ${Math.round(memory / 1024)} GB`
                      : host.trim()
                        ? `${host.trim()}:${displayPort}`
                        : 'Your server IP and port'}
                  </span>
                </div>

                <button
                  className="btn btn-primary proxy-submit"
                  type="submit"
                  disabled={
                    mode === 'host' ? hostDisabled : createState.disabled || creating
                  }
                >
                  {creating ? (
                    <span className="spinner spinner-sm" />
                  ) : (
                    <Icon name={mode === 'host' ? 'server' : 'plus'} size={15} />
                  )}
                  {creating
                    ? mode === 'host'
                      ? 'Creating server…'
                      : 'Creating…'
                    : mode === 'host'
                      ? 'Create and host'
                      : createState.label}
                </button>
                <p className="fine-print">
                  Java Edition only. Bedrock (UDP) is not supported. Polaris verifies your Minecraft
                  account once before the first address is created.
                </p>
              </form>
            </section>

          </div>

          <section className="panel proxy-help">
            <div className="panel-head">
              <div>
                <span className="eyebrow">How it works</span>
                <h2>Your PC, a public address</h2>
              </div>
            </div>
            <div className="proxy-steps">
              <div>
                <span>01</span>
                <strong>Create</strong>
                <p>Polaris installs a Fabric server locally and starts it on a free port.</p>
              </div>
              <div>
                <span>02</span>
                <strong>Tunnel</strong>
                <p>An outbound SSH tunnel reaches the relay. No inbound port or router change.</p>
              </div>
              <div>
                <span>03</span>
                <strong>Share</strong>
                <p>Players join your {PROXY_DOMAIN} address. Keep this PC awake while they play.</p>
              </div>
            </div>
            <p className="fine-print">
              Stopping a hosted server closes its tunnel and the address goes offline; the world stays
              on disk. Deleting an address removes only the public name and tunnel. Forwarded proxies
              keep pointing at their existing backend.
            </p>
          </section>

          {managing && (
            <Modal
              title="Your addresses"
              eyebrow="Only this account can see this list"
              onClose={() => setManaging(false)}
              width={720}
            >
              <p className="modal-copy">
                Copy an address to share it, or start, stop and delete hosted servers here.
              </p>
              {error && (
                <div className="inline-error" role="alert">
                  {error}
                </div>
              )}
              <span role="status" className="sr-only" key={copied?.nonce ?? 0}>
                {copied ? `${copied.address} copied` : ''}
              </span>

              {loading && displayRoutes.length === 0 ? (
                <div className="proxy-empty">
                  <span className="spinner" /> Loading proxies...
                </div>
              ) : displayRoutes.length === 0 ? (
                error ? null : (
                  <div className="proxy-empty">
                    <Icon name="globe" size={22} />
                    <strong>No addresses yet</strong>
                    <span>Create one and it will appear here with a copyable address.</span>
                  </div>
                )
              ) : (
                <div className="proxy-list" role="list">
                  {displayRoutes.map((route) => {
                    const hostedStatus = route.kind === 'hosted' ? hostedFor(route.name) : undefined
                    const busy = acting === route.name || deleting === route.name
                    const orphan = route.kind === 'hosted' && !relayNames.has(route.name)
                    const tunnelActive =
                      hostedStatus?.tunnel === 'online' ||
                      hostedStatus?.tunnel === 'starting' ||
                      hostedStatus?.tunnel === 'retrying'
                    const detail = orphan
                      ? 'Public address is missing on the relay. Delete to clean up.'
                      : hostedStatus
                        ? `${hostedStatus.serverRunning ? 'Server running' : 'Server stopped'} · ${tunnelLabel(hostedStatus)}${
                            hostedStatus.message ? `: ${hostedStatus.message}` : ''
                          }`
                        : 'Hosted address · no local server record on this PC'
                    return (
                      <div className="proxy-row" key={route.name} role="listitem">
                        <span className="proxy-icon">
                          <Icon name={route.kind === 'hosted' ? 'server' : 'globe'} size={16} />
                        </span>
                        <div className="proxy-copy">
                          <strong title={route.address}>{route.address}</strong>
                          {route.kind === 'hosted' ? (
                            <span
                              className={`proxy-status proxy-status-${hostedStatus?.tunnel ?? 'stopped'}`}
                              title={hostedStatus?.message}
                            >
                              {detail}
                            </span>
                          ) : (
                            <span>
                              {route.host}:{route.port} · added {formatRelative(route.createdAt)}
                            </span>
                          )}
                        </div>
                        {route.kind === 'hosted' && hostedStatus && !orphan && (
                          <button
                            className="icon-btn"
                            aria-label={
                              tunnelActive
                                ? `Stop ${route.address}`
                                : `Start ${route.address}`
                            }
                            title={tunnelActive ? 'Stop server and tunnel' : 'Start server and tunnel'}
                            disabled={acting !== null || deleting !== null}
                            onClick={() =>
                              void (tunnelActive ? stopHosted(route) : startHosted(route))
                            }
                          >
                            {busy ? (
                              <span className="spinner spinner-sm" />
                            ) : (
                              <Icon name={tunnelActive ? 'stop' : 'play'} size={14} />
                            )}
                          </button>
                        )}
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
                          className="icon-btn danger"
                          aria-label={`Delete ${route.address}`}
                          title="Delete address"
                          disabled={deleting !== null || acting !== null}
                          onClick={() => void remove(route)}
                        >
                          {deleting === route.name ? (
                            <span className="spinner spinner-sm" />
                          ) : (
                            <Icon name="trash" size={14} />
                          )}
                        </button>
                      </div>
                    )
                  })}
                </div>
              )}
            </Modal>
          )}
        </>
      )}
    </div>
  )
}

function proxyName(name: string): string {
  return name === 'yourname' ? `yourname.${PROXY_DOMAIN}` : proxyAddress(name)
}

function tunnelLabel(status: HostedServerStatus): string {
  switch (status.tunnel) {
    case 'online':
      return 'tunnel online'
    case 'starting':
      return 'tunnel starting'
    case 'retrying':
      return 'tunnel reconnecting'
    case 'error':
      return 'tunnel error'
    default:
      return 'tunnel stopped'
  }
}
