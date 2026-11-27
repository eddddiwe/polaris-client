import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import type { Settings } from '@shared/types'
import { errorMessage, useApp } from '../context'
import { Icon, PolarisMark, type IconName } from '../components/Icons'
import { SkinAvatar } from '../components/SkinAvatar'
import { Switch } from '../components/Feedback'
import { ACCENTS, ACCENT_LABELS, WALLPAPERS } from '@shared/appearance'
import { rangeFill } from '../components/rangeFill'

const SPACE_THEMES: { id: string; name: string; preview: string }[] = [
  {
    id: 'default',
    name: 'Default (Mixed)',
    preview: 'radial-gradient(2px 2px at 18% 22%, rgba(255,255,255,0.75), transparent 100%), radial-gradient(1.5px 1.5px at 74% 30%, rgba(255,255,255,0.6), transparent 100%), radial-gradient(1.5px 1.5px at 46% 72%, rgba(255,255,255,0.5), transparent 100%), radial-gradient(2px 2px at 84% 62%, rgba(103,232,249,0.7), transparent 100%), radial-gradient(ellipse 120% 80% at 28% 24%, rgba(139,92,246,0.4), transparent 58%), radial-gradient(ellipse 90% 70% at 76% 78%, rgba(34,211,238,0.28), transparent 55%), radial-gradient(ellipse 60% 44% at 52% 52%, rgba(236,72,153,0.18), transparent 60%), radial-gradient(ellipse 140% 90% at 50% 125%, rgba(13,10,32,0.7), transparent 72%), #05060d'
  },
  {
    id: 'constellations',
    name: 'Star Constellations',
    preview: 'radial-gradient(2px 2px at 22% 26%, #ffffff, transparent 100%), radial-gradient(1.5px 1.5px at 27% 30%, rgba(255,255,255,0.85), transparent 100%), radial-gradient(2px 2px at 34% 24%, rgba(255,255,255,0.95), transparent 100%), radial-gradient(1.5px 1.5px at 41% 31%, rgba(196,181,253,0.85), transparent 100%), radial-gradient(2px 2px at 64% 40%, rgba(255,255,255,0.95), transparent 100%), radial-gradient(1.5px 1.5px at 72% 33%, rgba(255,255,255,0.75), transparent 100%), radial-gradient(2px 2px at 82% 50%, rgba(103,232,249,0.9), transparent 100%), radial-gradient(1.2px 1.2px at 52% 58%, rgba(255,255,255,0.65), transparent 100%), linear-gradient(24deg, transparent 20%, rgba(255,255,255,0.16) 20.9%, transparent 21.6%), linear-gradient(156deg, transparent 31%, rgba(255,255,255,0.13) 31.9%, transparent 32.8%), linear-gradient(-8deg, transparent 45%, rgba(103,232,249,0.2) 45.9%, transparent 46.7%), linear-gradient(100deg, transparent 62%, rgba(196,181,253,0.15) 62.8%, transparent 63.6%), radial-gradient(ellipse 70% 46% at 20% 12%, rgba(139,92,246,0.24), transparent 62%), radial-gradient(ellipse 70% 52% at 82% 88%, rgba(34,211,238,0.12), transparent 60%), #03040b'
  },
  {
    id: 'nebula',
    name: 'Atmospheric Nebula',
    preview: 'radial-gradient(1.2px 1.2px at 12% 18%, rgba(255,255,255,0.7), transparent 100%), radial-gradient(1.5px 1.5px at 88% 64%, rgba(255,255,255,0.6), transparent 100%), radial-gradient(1.2px 1.2px at 46% 12%, rgba(255,255,255,0.55), transparent 100%), radial-gradient(56% 46% at 24% 26%, rgba(139,92,246,0.52), transparent 62%), radial-gradient(46% 40% at 70% 16%, rgba(34,211,238,0.34), transparent 62%), radial-gradient(52% 48% at 76% 74%, rgba(236,72,153,0.3), transparent 64%), radial-gradient(44% 38% at 22% 78%, rgba(168,85,247,0.28), transparent 66%), radial-gradient(38% 30% at 50% 50%, rgba(125,58,237,0.2), transparent 70%), radial-gradient(100% 66% at 50% 6%, rgba(59,130,246,0.16), transparent 70%), radial-gradient(ellipse 130% 80% at 50% 122%, rgba(9,8,22,0.68), transparent 70%), #05060d'
  },
  {
    id: 'scifi',
    name: 'High-Tech Sci-Fi',
    preview: 'linear-gradient(rgba(139,92,246,0.16) 1px, transparent 1px) 0 0 / 20px 20px, linear-gradient(90deg, rgba(34,211,238,0.13) 1px, transparent 1px) 0 0 / 20px 20px, repeating-linear-gradient(0deg, rgba(255,255,255,0.035) 0 1px, transparent 1px 3px), radial-gradient(ellipse 90% 58% at 50% 106%, rgba(34,211,238,0.42), transparent 68%), radial-gradient(ellipse 120% 60% at 50% -18%, rgba(139,92,246,0.3), transparent 60%), radial-gradient(44% 38% at 14% 42%, rgba(236,72,153,0.16), transparent 60%), radial-gradient(ellipse 100% 52% at 50% 2%, rgba(59,130,246,0.22), transparent 56%), #04050c'
  },
  {
    id: 'myth',
    name: 'Cosmic Myth',
    preview: 'radial-gradient(1.5px 1.5px at 24% 30%, rgba(253,230,138,0.9), transparent 100%), radial-gradient(1.2px 1.2px at 70% 26%, rgba(255,255,255,0.7), transparent 100%), radial-gradient(1.5px 1.5px at 62% 74%, rgba(253,230,138,0.7), transparent 100%), radial-gradient(1.2px 1.2px at 36% 66%, rgba(255,255,255,0.6), transparent 100%), radial-gradient(1.2px 1.2px at 78% 48%, rgba(251,191,36,0.7), transparent 100%), radial-gradient(46% 36% at 30% 26%, rgba(251,191,36,0.42), transparent 62%), radial-gradient(48% 40% at 72% 70%, rgba(217,70,239,0.32), transparent 64%), radial-gradient(58% 44% at 50% 50%, rgba(168,85,247,0.28), transparent 64%), radial-gradient(32% 26% at 58% 44%, rgba(59,130,246,0.22), transparent 60%), radial-gradient(ellipse 120% 84% at 50% 120%, rgba(24,10,6,0.6), transparent 70%), #05050c'
  }
]

export function SettingsPage(): JSX.Element {
  const { boot, api, refresh, toast, openAccount, confirm } = useApp()

  const [choosingJava, setChoosingJava] = useState(false)
  const [downloadingJava, setDownloadingJava] = useState(false)
  const [javaVersion, setJavaVersion] = useState(21)
  const [spaceTheme, setSpaceTheme] = useState(localStorage.getItem('polaris-space-theme') || 'default')
  const [wallpaperUrl, setWallpaperUrl] = useState(boot.settings.wallpaperUrl)
  const [wallDim, setWallDim] = useState(boot.settings.wallpaperDim)
  const [wallBlur, setWallBlur] = useState(boot.settings.wallpaperBlur)
  const [activeSection, setActiveSection] = useState('accounts')
  const [installing, setInstalling] = useState(false)
  const [checkingUpdates, setCheckingUpdates] = useState(false)
  const [rescanning, setRescanning] = useState(false)
  const [removingAccount, setRemovingAccount] = useState<string | null>(null)
  const [switchingAccount, setSwitchingAccount] = useState<string | null>(null)
  const [applyingWallpaper, setApplyingWallpaper] = useState(false)

  // Apply space theme to body
  useEffect(() => {
    document.body.setAttribute('data-theme', spaceTheme)
    localStorage.setItem('polaris-space-theme', spaceTheme)
  }, [spaceTheme])

  const setSetting = useCallback(async (patch: Partial<Settings>): Promise<void> => {
    try {
      await api.updateSettings(patch)
      await refresh()
    } catch (error) {
      toast(errorMessage(error), 'error')
    }
  }, [api, refresh, toast])

  // One stable handler per boolean setting: rows can bail out of unrelated updates.
  const toggles = useMemo(
    () => ({
      mirrorVanillaCache: (value: boolean) => void setSetting({ mirrorVanillaCache: value }), showSnapshots: (value: boolean) => void setSetting({ showSnapshots: value }),
      autoUpdateMods: (value: boolean) => void setSetting({ autoUpdateMods: value }), inGameChat: (value: boolean) => void setSetting({ inGameChat: value }),
      closeLauncherOnPlay: (value: boolean) => void setSetting({ closeLauncherOnPlay: value }), lowerLauncherPriority: (value: boolean) => void setSetting({ lowerLauncherPriority: value }),
      pauseUiDuringGame: (value: boolean) => void setSetting({ pauseUiDuringGame: value }), wallpaperMotion: (value: boolean) => void setSetting({ wallpaperMotion: value }),
      reduceMotion: (value: boolean) => void setSetting({ reduceMotion: value })
    }),
    [setSetting]
  )

  const selectTheme = useCallback((id: string): void => {
    // Themes and wallpapers are independent now; picking a theme must not
    // overwrite a wallpaper preset the user explicitly chose.
    setSpaceTheme(id)
  }, [])

  const wallTimer = useRef<number | undefined>(undefined)
  const wallPending = useRef<Partial<Settings>>({})
  const applyTuning = useCallback((patch: Partial<Settings>) => {
    // Merge instead of replace: dragging Dim then Blur inside the debounce
    // window must persist both values.
    wallPending.current = { ...wallPending.current, ...patch }
    window.clearTimeout(wallTimer.current)
    wallTimer.current = window.setTimeout(() => {
      const pending = wallPending.current
      wallPending.current = {}
      void setSetting(pending)
    }, 140)
  }, [setSetting])

  useEffect(() => () => {
    window.clearTimeout(wallTimer.current)
    // Flush the pending tuning instead of dropping the last drag when the
    // user navigates away inside the debounce window.
    if (Object.keys(wallPending.current).length > 0) void setSetting(wallPending.current)
  }, [setSetting])

  const chooseJava = async (): Promise<void> => {
    setChoosingJava(true)
    try {
      const result = await api.chooseJava()
      if (result.path) {
        await refresh()
        toast('Java runtime updated', 'success')
      }
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setChoosingJava(false)
    }
  }

  const rescan = async (): Promise<void> => {
    if (rescanning) return
    setRescanning(true)
    try {
      const list = await api.rescanJava()
      await refresh()
      toast(list.length ? `${list.length} Java runtime${list.length === 1 ? '' : 's'} found` : 'No Java runtime found', list.length ? 'success' : 'error')
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setRescanning(false)
    }
  }

  const downloadJava = async (): Promise<void> => {
    setDownloadingJava(true)
    try {
      const list = await api.downloadJava(javaVersion)
      await refresh()
      toast(list.length ? `Java ${javaVersion} downloaded and installed` : 'Java download failed', list.length ? 'success' : 'error')
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setDownloadingJava(false)
    }
  }

  const saveWallpaper = async (): Promise<void> => {
    if (applyingWallpaper) return
    const url = wallpaperUrl.trim()
    const lowered = url.toLowerCase()
    // Normalize to https: the CSP only serves remote media over https, so
    // the saved value is the one that will actually render.
    let normalized = url
    if (lowered.startsWith('http://')) normalized = 'https://' + url.slice(7)
    if (normalized !== '' && !normalized.toLowerCase().startsWith('https://')) {
      toast('Wallpaper URL must be a direct https:// media link', 'error')
      return
    }
    setApplyingWallpaper(true)
    try {
      await setSetting({ wallpaperUrl: normalized })
      toast(normalized ? 'Custom wallpaper applied' : 'Custom wallpaper cleared', 'success')
    } finally {
      setApplyingWallpaper(false)
    }
  }

  const checkForUpdates = async (): Promise<void> => {
    if (checkingUpdates) return
    setCheckingUpdates(true)
    try {
      const info = await api.checkForUpdates()
      if (info.hasUpdate) {
        toast(`Update available: v${info.latestVersion}`, 'info')
      } else {
        toast('You are on the latest version', 'success')
      }
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setCheckingUpdates(false)
    }
  }

  const switchAccount = async (id: string): Promise<void> => {
    if (switchingAccount) return
    setSwitchingAccount(id)
    try {
      await api.setActiveAccount(id)
      await refresh()
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setSwitchingAccount((current) => (current === id ? null : current))
    }
  }

  const removeAccount = async (id: string, name: string): Promise<void> => {
    if (removingAccount) return
    const confirmed = await confirm({
      title: 'Remove account?',
      message: `${name} will be removed from this launcher. Cached Minecraft data stays on disk. Polaris will also try to delete this account's public proxy addresses.`,
      confirmLabel: 'Remove account',
      danger: true
    })
    if (!confirmed) return
    setRemovingAccount(id)
    try {
      await api.removeAccount(id)
      await refresh()
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setRemovingAccount((current) => (current === id ? null : current))
    }
  }

  return (
    <div className="settings-page">
      <div className="page-head">
        <div>
          <span className="eyebrow">Client configuration</span>
          <h1>Settings</h1>
          <p className="page-sub">Accounts, Java runtimes, launcher behavior and appearance.</p>
        </div>
        <button className="btn btn-ghost" onClick={() => void api.openRootFolder()}>
          <Icon name="folder" size={15} /> Open data folder
        </button>
      </div>

      <nav className="settings-nav" aria-label="Settings sections">
        {(
          [
            ['accounts', 'Accounts', 'user'],
            ['java', 'Java', 'coffee'],
            ['data', 'Game data', 'folder'],
            ['behavior', 'Behavior', 'sliders'],
            ['appearance', 'Appearance', 'sparkles'],
            ['updates', 'Updates', 'download'],
            ['about', 'About', 'star']
          ] as [string, string, IconName][]
        ).map(([id, label, icon]) => (
          <button
            key={id}
            className={`settings-nav-item ${activeSection === id ? 'active' : ''}`}
            aria-current={activeSection === id ? 'true' : undefined}
            onClick={() => setActiveSection(id)}
          >
            <Icon name={icon} size={14} />
            {label}
          </button>
        ))}
      </nav>

      <div className="settings-grid">
        {activeSection === 'accounts' && (
        <section className="panel" id="settings-accounts">
          <div className="panel-head">
            <div>
              <span className="eyebrow">Identity</span>
              <h2>Accounts</h2>
            </div>
            <button className="btn btn-primary btn-sm" onClick={openAccount}>
              <Icon name="plus" size={14} /> Add account
            </button>
          </div>
          <div className="settings-rows">
            {boot.accounts.length === 0 && <p className="empty-line">No account yet. Offline mode works without Azure setup.</p>}
            {boot.accounts.map((account) => (
              <div key={account.id} className={`setting-row account-card ${account.active ? 'active' : ''}`}>
                <div className="account-avatar">
                  <SkinAvatar skinUrl={account.skinUrl} name={account.name} uuid={account.uuid} className="avatar avatar-md" />
                  <span className={`account-type-badge ${account.type === 'microsoft' ? 'ms' : 'off'}`}>{account.type === 'microsoft' ? 'MS' : 'OFF'}</span>
                </div>
                <div className="account-info">
                  <strong className="account-name">
                    {account.name}
                  </strong>
                  <span className="account-type">
                    {account.type === 'microsoft' ? 'Microsoft' : 'Offline'} account
                  </span>
                  {account.uuid && <span className="account-uuid">{account.uuid}</span>}
                </div>
                {account.active ? (
                  <span className="badge badge-violet">Active</span>
                ) : (
                  <button
                    className="btn btn-soft btn-sm"
                    onClick={() => void switchAccount(account.id)}
                    disabled={switchingAccount !== null}
                    aria-busy={switchingAccount === account.id}
                  >
                    {switchingAccount === account.id ? <span className="spinner spinner-sm" /> : null}
                    {switchingAccount === account.id ? 'Switching…' : 'Use'}
                  </button>
                )}
                <button
                  className="icon-btn danger"
                  aria-label={`Remove ${account.name}`}
                  title={`Remove ${account.name}`}
                  disabled={removingAccount !== null}
                  onClick={() => void removeAccount(account.id, account.name)}
                >
                  {removingAccount === account.id ? <span className="spinner spinner-sm" /> : <Icon name="trash" size={14} />}
                </button>
              </div>
            ))}
          </div>
          <div className="fine-print">
            Microsoft tokens are stored locally in <code>accounts.json</code>. The Minecraft access token is also sent to
            Polaris' proxy service to verify ownership when you manage a public proxy or remove an account.
          </div>
        </section>
        )}

        {activeSection === 'java' && (
        <section className="panel" id="settings-java">
          <div className="panel-head">
            <div>
              <span className="eyebrow">Runtime</span>
              <h2>Java</h2>
            </div>
            <div className="panel-actions">
              <button
                className="btn btn-ghost btn-sm"
                onClick={() => void rescan()}
                disabled={rescanning}
                aria-busy={rescanning}
              >
                {rescanning ? <span className="spinner spinner-sm" /> : <Icon name="refresh" size={14} />}{' '}
                {rescanning ? 'Rescanning…' : 'Rescan'}
              </button>
              <select
                className="java-version-select"
                aria-label="Java version to download"
                value={javaVersion}
                onChange={(e) => setJavaVersion(Number(e.target.value))}
                disabled={downloadingJava}
              >
                <option value={8}>Java 8</option>
                <option value={16}>Java 16</option>
                <option value={17}>Java 17</option>
                <option value={21}>Java 21</option>
                <option value={25}>Java 25</option>
              </select>
              <button className="btn btn-primary btn-sm" onClick={() => void downloadJava()} disabled={downloadingJava}>
                {downloadingJava ? <span className="spinner spinner-sm" /> : <Icon name="download" size={14} />}{' '}
                {downloadingJava ? 'Downloading…' : 'Download'}
              </button>
              <button className="btn btn-soft btn-sm" onClick={() => void chooseJava()} disabled={choosingJava}>
                {choosingJava ? <span className="spinner spinner-sm" /> : <Icon name="folder" size={14} />} Choose
              </button>
            </div>
          </div>
          <div className="settings-rows">
            {boot.java.length === 0 && (
              <p className="empty-line">
                No Java runtime found. Select a version and click "Download" to install Eclipse Temurin automatically, or install manually and rescan.
              </p>
            )}
            {boot.java.map((entry) => {
              const selected = (boot.settings.javaPath || boot.java[0]?.path) === entry.path
              return (
                <button
                  key={entry.path}
                  className={`setting-row java-row ${selected ? 'selected' : ''}`}
                  aria-pressed={selected}
                  onClick={() => void setSetting({ javaPath: entry.path })}
                >
                  <span className="hw-icon">
                    <Icon name="coffee" size={16} />
                  </span>
                  <div className="grow">
                    <strong>
                      Java {entry.major} · {entry.vendor}
                    </strong>
                    <span className="mono-path">{entry.path}</span>
                  </div>
                  {selected && <Icon name="check" size={16} />}
                </button>
              )
            })}
          </div>
          <div className="fine-print">
            Minecraft 26.x requires Java 25; older versions run on 17 or 21. Polaris picks the closest compatible runtime per
            instance.
          </div>
        </section>
        )}

        {activeSection === 'data' && (
        <section className="panel" id="settings-data">
          <div className="panel-head">
            <div>
              <span className="eyebrow">Storage</span>
              <h2>Game data</h2>
            </div>
          </div>
          <div className="settings-rows">
            <div className="setting-row">
              <div>
                <strong>Polaris data folder</strong>
                <span className="mono-path">{boot.dataDir}</span>
              </div>
              <button className="btn btn-ghost btn-sm" onClick={() => void api.openRootFolder()}>
                <Icon name="folder" size={14} /> Open
              </button>
            </div>
            <ToggleRow
              title="Reuse official launcher cache"
              body="Hard-link matching libraries, assets and client jars from the official Minecraft cache. Saves bandwidth and disk."
              checked={boot.settings.mirrorVanillaCache}
              onChange={toggles.mirrorVanillaCache}
            />
            <ToggleRow
              title="Show snapshots"
              body="Include snapshots and release candidates in version pickers."
              checked={boot.settings.showSnapshots}
              onChange={toggles.showSnapshots}
            />
            <ToggleRow
              title="Check for mod updates automatically"
              body="Show available Modrinth updates when an instance is opened. Nothing is installed until you confirm."
              checked={boot.settings.autoUpdateMods}
              onChange={toggles.autoUpdateMods}
            />
            <ToggleRow
              title="In-game chat mod"
              body="Install the bundled Polaris Chat mod in Fabric instances so friend messages appear in Minecraft. Turn off to remove it."
              checked={boot.settings.inGameChat !== false}
              onChange={toggles.inGameChat}
            />
          </div>
        </section>
        )}

        {activeSection === 'behavior' && (
        <section className="panel" id="settings-behavior">
          <div className="panel-head">
            <div>
              <span className="eyebrow">Behavior</span>
              <h2>Launcher discipline</h2>
            </div>
          </div>
          <div className="settings-rows">
            <ToggleRow
              title="Minimize while playing"
              body="Get the launcher off-screen and restore it when the game exits."
              checked={boot.settings.closeLauncherOnPlay}
              onChange={toggles.closeLauncherOnPlay}
            />
            <ToggleRow
              title="Lower launcher priority"
              body="Run Polaris below normal priority while Minecraft is active."
              checked={boot.settings.lowerLauncherPriority}
              onChange={toggles.lowerLauncherPriority}
            />
            <ToggleRow
              title="Pause UI during game"
              body="Stop launcher animations and timers while a session is running."
              checked={boot.settings.pauseUiDuringGame}
              onChange={toggles.pauseUiDuringGame}
            />
          </div>
        </section>
        )}

        {activeSection === 'updates' && (
        <section className="panel" id="settings-updates">
          <div className="panel-head">
            <div>
              <span className="eyebrow">Updates</span>
              <h2>Client Updates</h2>
            </div>
          </div>
          <div className="settings-rows">
            <div className="setting-row">
              <div>
                <strong>Current version</strong>
                <span className="mono-path">{boot.appVersion}</span>
              </div>
              <button
                className="btn btn-soft btn-sm"
                onClick={() => void checkForUpdates()}
                disabled={checkingUpdates}
                aria-busy={checkingUpdates}
              >
                {checkingUpdates ? <span className="spinner spinner-sm" /> : <Icon name="refresh" size={14} />}{' '}
                {checkingUpdates ? 'Checking…' : 'Check for updates'}
              </button>
            </div>
            {boot.updateInfo?.hasUpdate && (
              <div className="update-banner">
                <div className="update-info">
                  <strong>Update available: v{boot.updateInfo.latestVersion}</strong>
                  <span>Current: v{boot.updateInfo.currentVersion}</span>
                  {boot.updateInfo.releaseNotes && <p className="release-notes">{boot.updateInfo.releaseNotes}</p>}
                </div>
                <button
                  className="btn btn-primary"
                  disabled={installing}
                  aria-busy={installing}
                  onClick={async () => {
                    if (installing) return
                    setInstalling(true)
                    try {
                      const result = await api.installUpdate()
                      if (result.status === 'installing') {
                        toast(`Downloaded v${result.version}. Installing and restarting Polaris...`, 'success')
                      } else if (result.status === 'up-to-date') {
                        toast('You are already on the latest version', 'success')
                        setInstalling(false)
                      } else {
                        toast('No installer is available for this release', 'error')
                        setInstalling(false)
                      }
                    } catch (error) {
                      toast(errorMessage(error), 'error')
                      setInstalling(false)
                    }
                  }}
                >
                  {installing ? <span className="spinner spinner-sm" /> : <Icon name="download" size={14} />}{' '}
                  {installing ? 'Downloading…' : 'Download update'}
                </button>
              </div>
            )}
          </div>
        </section>
        )}

        {activeSection === 'appearance' && (

<section className="panel appearance-panel" id="settings-appearance">
          <div className="panel-head">
            <div>
              <span className="eyebrow">Appearance</span>
              <h2>Space Theme</h2>
            </div>
          </div>
          <ThemeGrid theme={spaceTheme} accent={boot.settings.accent} onSelect={selectTheme} />

          <div className="field">
            <label>Accent color</label>
            <div className="swatches">
              {ACCENTS.map((color) => {
                const name = ACCENT_LABELS[color] ?? color
                return (
                  <button
                    key={color}
                    className={`swatch ${boot.settings.accent === color ? 'active' : ''}`}
                    style={{ background: color }}
                    aria-label={`Use ${name} accent`}
                    aria-pressed={boot.settings.accent === color}
                    title={`Use ${name} accent`}
                    onClick={() => void setSetting({ accent: color })}
                  >
                    {boot.settings.accent === color && <Icon name="check" size={14} />}
                  </button>
                )
              })}
            </div>
          </div>

          <div className="field">
            <label id="wallpaper-label">Wallpaper</label>
            <div className="wallpaper-gallery" role="group" aria-labelledby="wallpaper-label">
              {WALLPAPERS.map((preset) => (
                <button
                  key={preset.id}
                  className={`wallpaper-choice ${boot.settings.wallpaper === preset.id ? 'active' : ''}`}
                  aria-pressed={boot.settings.wallpaper === preset.id}
                  onClick={() => void setSetting({ wallpaper: preset.id })}
                >
                  <span
                    className={`wallpaper-thumb wp-${preset.id}${
                      preset.id !== 'custom' && preset.id !== 'none'
                        ? ` wallpaper-${preset.id}`
                        : ''
                    }`}
                    aria-hidden="true"
                  >
                    {preset.id !== 'custom' && preset.id !== 'none' && (
                      <span className="wallpaper-art" />
                    )}
                  </span>
                  <strong>{preset.name}</strong>
                  <small>{preset.blurb}</small>
                  {boot.settings.wallpaper === preset.id && (
                    <span className="wallpaper-check"><Icon name="check" size={12} /></span>
                  )}
                </button>
              ))}
            </div>
          </div>

          {boot.settings.wallpaper === 'custom' && (
            <div className="field">
              <label className="label-row">
                <span>Media URL</span>
              </label>
              <div className="wallpaper-url-row">
                <input
                  aria-label="Wallpaper URL"
                  value={wallpaperUrl}
                  placeholder="https://example.com/nebula.gif"
                  onChange={(event) => setWallpaperUrl(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') void saveWallpaper()
                  }}
                />
                <button
                  className="btn btn-primary btn-sm"
                  onClick={() => void saveWallpaper()}
                  disabled={applyingWallpaper}
                  aria-busy={applyingWallpaper}
                >
                  {applyingWallpaper ? <span className="spinner spinner-sm" /> : null}
                  {applyingWallpaper ? 'Applying…' : 'Apply'}
                </button>
              </div>
            </div>
          )}

          <div className="wallpaper-tuning">
            <div className="field">
              <label className="label-row">
                <span>Dim</span>
                <b>{wallDim}%</b>
              </label>
              <input
                type="range"
                aria-label="Wallpaper dim"
                min={0}
                max={90}
                step={5}
                value={wallDim}
                style={rangeFill(wallDim, 0, 90)}
                onChange={(event) => {
                  const value = Number(event.target.value)
                  setWallDim(value)
                  applyTuning({ wallpaperDim: value })
                }}
              />
            </div>
            <div className="field">
              <label className="label-row">
                <span>Blur</span>
                <b>{wallBlur}px</b>
              </label>
              <input
                type="range"
                aria-label="Wallpaper blur"
                min={0}
                max={30}
                step={1}
                value={wallBlur}
                style={rangeFill(wallBlur, 0, 30)}
                onChange={(event) => {
                  const value = Number(event.target.value)
                  setWallBlur(value)
                  applyTuning({ wallpaperBlur: value })
                }}
              />
            </div>
          </div>

          <div className="settings-rows">
            <ToggleRow
              title="Animated wallpaper"
              body="Let the aurora, nebula and star field drift."
              checked={boot.settings.wallpaperMotion}
              onChange={toggles.wallpaperMotion}
            />
            <ToggleRow
              title="Reduce motion"
              body="Disable ambient rotation, page transitions, hover movement and wallpaper animation."
              checked={boot.settings.reduceMotion}
              onChange={toggles.reduceMotion}
            />
          </div>
        </section>
        )}

      </div>


      {activeSection === 'about' && (
      <section className="about-card" id="settings-about">
        <div className="about-brand">
          <PolarisMark size={38} />
          <div>
            <strong>Polaris Client</strong>
            <span>v{boot.appVersion} · GPL-3.0-only</span>
          </div>
        </div>
        <p>
          An independent, open-source launcher and performance client. Its defaults are based on public documentation,
          clean-room behavioral research and open-source components. No proprietary code or assets from other launchers are
          included.
        </p>
        <p className="fine-print">
          Not affiliated with Mojang Studios, Microsoft, Polyfrost, Prism Launcher or Dawn. Minecraft is a trademark of Mojang
          Studios. Mod metadata and downloads are provided by Modrinth.
        </p>
        <p className="fine-print">
          No analytics or ad tracking. Presence sharing is off by default and can be disabled in-game under General. The
          legal documents ship with the project and are linked below.
        </p>
        <div className="about-links">
          <button className="btn btn-ghost btn-sm" onClick={() => void api.openExternal('https://github.com/eddddiwe/polaris-client/blob/master/site/privacy.html')}>
            <Icon name="external" size={13} /> Privacy
          </button>
          <button className="btn btn-ghost btn-sm" onClick={() => void api.openExternal('https://github.com/eddddiwe/polaris-client/blob/master/site/terms.html')}>
            <Icon name="external" size={13} /> Terms
          </button>
          <button className="btn btn-ghost btn-sm" onClick={() => void api.openExternal('https://github.com/eddddiwe/polaris-client/blob/master/site/cookies.html')}>
            <Icon name="external" size={13} /> Cookies
          </button>
          <button className="btn btn-ghost btn-sm" onClick={() => void api.openExternal('https://github.com/eddddiwe/polaris-client')}>
            <Icon name="external" size={13} /> Source
          </button>
          <button className="btn btn-ghost btn-sm" onClick={() => void api.openExternal('https://www.gnu.org/licenses/gpl-3.0.html')}>
            <Icon name="external" size={13} /> License
          </button>
          <button className="btn btn-ghost btn-sm" onClick={() => void api.openExternal('https://modrinth.com')}>
            <Icon name="external" size={13} /> Modrinth
          </button>
          <button className="btn btn-ghost btn-sm" onClick={() => void api.openExternal('https://fabricmc.net')}>
            <Icon name="external" size={13} /> Fabric
          </button>
        </div>
      </section>
      )}
    </div>
  )
}

const ThemeGrid = memo(({ theme, accent, onSelect }: { theme: string; accent: string; onSelect: (id: string) => void }) => (
  <div className="space-theme-grid">
    {SPACE_THEMES.map((item) => (
      <button
        key={item.id}
        className={`space-theme-card ${theme === item.id ? 'active' : ''}`}
        style={{ background: item.preview, '--preview-accent': accent } as CSSProperties}
        onClick={() => onSelect(item.id)}
        aria-pressed={theme === item.id}
      >
        <span className="theme-preview" aria-hidden="true">
          <span className="theme-preview-sidebar">
            <i />
            <i />
            <i />
            <i />
          </span>
          <span className="theme-preview-main">
            <span className="theme-preview-head" />
            <span className="theme-preview-hero" />
            <span className="theme-preview-stats">
              <i />
              <i />
              <i />
            </span>
          </span>
        </span>
        <span className="space-theme-name">{item.name}</span>
        {theme === item.id && <span className="space-theme-check"><Icon name="check" size={12} /></span>}
      </button>
    ))}
  </div>
))

const ToggleRow = memo(function ToggleRow({
  title,
  body,
  checked,
  onChange
}: {
  title: string
  body: string
  checked: boolean
  onChange: (value: boolean) => void
}): JSX.Element {
  return (
    <div
      className="setting-row toggle-row"
      onClick={(event) => {
        // The switch itself handles its own click; the rest of the row is a
        // larger mouse target that performs the same toggle.
        if ((event.target as HTMLElement).closest('button')) return
        onChange(!checked)
      }}
    >
      <div>
        <strong>{title}</strong>
        <span>{body}</span>
      </div>
      <Switch checked={checked} onChange={onChange} label={title} />
    </div>
  )
})

