import { resolve } from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

/**
 * Renderer-only preview. Runs the UI in a normal browser against the mock API
 * for design review without launching Electron. The app's CSP has build-time
 * placeholders, so this plugin fills them and swaps the entry for preview.ts,
 * which installs the mock before importing the real app.
 */
const previewPlugin = {
  name: 'polaris-web-preview',
  transformIndexHtml(html: string, ctx: { server?: unknown }): string {
    const dev = Boolean(ctx.server)
    const script = dev ? "'self' 'unsafe-inline'" : "'self'"
    const connect = dev
      ? "'self' ws://localhost:* ws://127.0.0.1:* http://localhost:* http://127.0.0.1:*"
      : "'self'"
    return html
      .replace('__POLARIS_SCRIPT_SRC__', script)
      .replace('__POLARIS_CONNECT_SRC__', connect)
  }
}

// Both dev and preview servers otherwise serve index.html at /. That entry
// expects the Electron preload bridge, so point the root at the mock preview.
const previewEntryPlugin: Plugin = {
  name: 'polaris-preview-entry',
  configureServer(server) {
    server.middlewares.use((req, _res, next) => {
      if (req.url === '/' || req.url === '/index.html') req.url = '/preview.html'
      next()
    })
  },
  configurePreviewServer(server) {
    server.middlewares.use((req, _res, next) => {
      if (req.url === '/' || req.url === '/index.html') req.url = '/preview.html'
      next()
    })
  }
}

export default defineConfig({
  root: resolve(__dirname, 'src/renderer'),
  plugins: [react(), previewPlugin, previewEntryPlugin],
  resolve: {
    alias: {
      '@shared': resolve(__dirname, 'src/shared')
    }
  },
  server: {
    port: 5178,
    strictPort: true
  },
  preview: {
    port: 4181,
    strictPort: true
  },
  build: {
    outDir: resolve(__dirname, 'out/web-preview'),
    emptyOutDir: true,
    rollupOptions: {
      // Build only the browser preview entry. The Electron index.html (which
      // loads the real preload bridge) is never an input here.
      input: { preview: resolve(__dirname, 'src/renderer/preview.html') }
    }
  }
})
