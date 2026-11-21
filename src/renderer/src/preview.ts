import type { PolarisAPI } from '@shared/api'
import { createMockApi } from './mock'

// The browser preview has no Electron preload. Install one stable mock before
// the app module evaluates. App.getApi() runs during render, so creating the
// mock there would reset its state on every render.
const target = window as unknown as { polaris?: PolarisAPI }
if (!target.polaris) target.polaris = createMockApi()

void import('./main')
