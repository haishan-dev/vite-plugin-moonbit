import path from 'node:path'
import { build, createServer, resolveConfig, type PluginOption, type ViteDevServer } from 'vite'
import react from '@vitejs/plugin-react'
import moonbit, { type MoonBitBackend } from '../../dist/index.js'
import type { Fixture } from './fixture.js'
import { freePort } from './process.js'

const TYPES = { outFile: 'src/moonbit-env.d.ts' }

function plugins(backend: MoonBitBackend): PluginOption[] {
  return [react(), moonbit({ backend, types: TYPES })]
}

export interface MoonServer {
  server: ViteDevServer
  url: string
  port: number
  close: () => Promise<void>
}

/** Start a programmatic Vite dev server for a fixture (no config file, explicit plugins). */
export async function createMoonServer(
  fixture: Fixture,
  backend: MoonBitBackend = 'js',
): Promise<MoonServer> {
  const port = await freePort()
  const server = await createServer({
    root: fixture.dir,
    configFile: false,
    logLevel: 'error',
    plugins: plugins(backend),
    build: { target: 'esnext' },
    server: { host: '127.0.0.1', port, strictPort: true },
  })
  await server.listen()
  return {
    server,
    port,
    url: `http://127.0.0.1:${port}`,
    close: () => server.close(),
  }
}

/** Run a production `vite build` for a fixture; returns the output directory. */
export async function buildMoon(fixture: Fixture, backend: MoonBitBackend): Promise<string> {
  const outDir = path.join(fixture.dir, 'dist', backend)
  await build({
    root: fixture.dir,
    configFile: false,
    logLevel: 'error',
    plugins: plugins(backend),
    build: { outDir, emptyOutDir: true, target: 'esnext' },
  })
  return outDir
}

/** The resolved `server.watch.ignored` of the plugin's config hook. */
export async function resolvedWatchIgnored(fixture: Fixture): Promise<string[]> {
  const config = await resolveConfig(
    {
      root: fixture.dir,
      configFile: false,
      logLevel: 'silent',
      plugins: [moonbit({})],
    },
    'serve',
  )
  const ignored = config.server.watch?.ignored
  if (!ignored) return []
  if (typeof ignored === 'string') return [ignored]
  if (Array.isArray(ignored)) {
    return ignored.filter((item): item is string => typeof item === 'string')
  }
  return []
}
