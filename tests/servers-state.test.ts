import { describe, expect, it } from 'vitest'
import { PROXY_MAX_ROUTES } from '@shared/proxy'
import { createButtonState } from '../src/renderer/src/pages/serversState'

const ready = { creating: false, loading: false, relayReady: true, atLimit: false }

describe('createButtonState', () => {
  it('enables creation only when the relay is known ready', () => {
    expect(createButtonState(ready)).toEqual({ label: 'Create proxy', disabled: false })
    expect(createButtonState({ ...ready, relayReady: false })).toEqual({
      label: 'Relay not ready',
      disabled: true
    })
    expect(createButtonState({ ...ready, relayReady: null })).toEqual({
      label: 'Relay status unavailable',
      disabled: true
    })
  })

  it('reports checking, creating and the route limit', () => {
    expect(createButtonState({ ...ready, loading: true })).toEqual({
      label: 'Checking relay...',
      disabled: true
    })
    expect(createButtonState({ ...ready, creating: true })).toEqual({
      label: 'Creating...',
      disabled: true
    })
    expect(createButtonState({ ...ready, atLimit: true })).toEqual({
      label: `Limit of ${PROXY_MAX_ROUTES} reached`,
      disabled: true
    })
  })

  it('uses the most specific blocking state first', () => {
    expect(
      createButtonState({ creating: true, loading: true, relayReady: false, atLimit: true })
    ).toEqual({ label: 'Creating...', disabled: true })
    expect(
      createButtonState({ creating: false, loading: true, relayReady: false, atLimit: true })
    ).toEqual({ label: 'Checking relay...', disabled: true })
    expect(
      createButtonState({ creating: false, loading: false, relayReady: false, atLimit: true })
    ).toEqual({ label: 'Relay not ready', disabled: true })
  })
})
