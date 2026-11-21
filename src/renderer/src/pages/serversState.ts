import { PROXY_MAX_ROUTES } from '@shared/proxy'

export interface CreateButtonInput {
  creating: boolean
  loading: boolean
  relayReady: boolean | null
  atLimit: boolean
}

/** Pure create-button state so the disabled/label matrix stays testable. */
export function createButtonState({
  creating,
  loading,
  relayReady,
  atLimit
}: CreateButtonInput): { label: string; disabled: boolean } {
  if (creating) return { label: 'Creating...', disabled: true }
  if (loading) return { label: 'Checking relay...', disabled: true }
  if (relayReady === false) return { label: 'Relay not ready', disabled: true }
  if (relayReady === null) return { label: 'Relay status unavailable', disabled: true }
  if (atLimit) return { label: `Limit of ${PROXY_MAX_ROUTES} reached`, disabled: true }
  return { label: 'Create proxy', disabled: false }
}
