import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createFixture, type Fixture } from '../helpers/fixture.js'
import { createMoonServer, type MoonServer } from '../helpers/server.js'

const b64 = (value: string): string => Buffer.from(value, 'utf8').toString('base64url')

function internalUrl(kind: 'api' | 'url' | 'raw' | 'env', moduleName = '', pkgPath = ''): string {
  if (kind === 'env') return '/@id/__x00__moonbit:env'
  return `/@id/__x00__moonbit:${kind}:${b64(moduleName)}:${b64(pkgPath)}`
}

/** Fetch a module the same way the browser does (the dev middleware unwraps `/@id/__x00__`). */
async function getModule(server: MoonServer, url: string): Promise<string> {
  const response = await fetch(server.url + url)
  if (!response.ok) throw new Error(`GET ${url} -> ${response.status}: ${await response.text()}`)
  return response.text()
}

function matchUrl(code: string, pattern: RegExp): string {
  const match = pattern.exec(code)
  if (!match) throw new Error(`URL not found in module code:\n${code.slice(0, 600)}`)
  return match[1]!
}

describe('dev server (js backend)', () => {
  let fixture: Fixture
  let server: MoonServer

  beforeAll(async () => {
    fixture = createFixture()
    server = await createMoonServer(fixture, 'js')
  })

  afterAll(async () => {
    await server.close()
    fixture.cleanup()
  })

  it(
    '提供页面、虚拟模块与产物，并暴露 status',
    async () => {
      const html = await (await fetch(`${server.url}/`)).text()
      expect(html).toContain('/src/main.tsx')

      const app = await getModule(server, '/src/App.tsx')
      expect(app).toContain('/@id/__x00__moonbit:')

      const env = await getModule(server, internalUrl('env'))
      expect(env).toContain('"backend": "js"')

      const api = await getModule(server, internalUrl('api', 'itang/hello_lib', 'hello_mbt'))
      const artifactUrl = matchUrl(api, /["']([^"']*hello_mbt\.js(?:\?[^"']*)?)["']/)
      const artifact = await getModule(server, artifactUrl)
      expect(artifact).toContain('This greeting comes from MoonBit')

      const raw = await getModule(server, internalUrl('raw', 'itang/hello_lib', 'hello_mbt'))
      expect(raw).toContain('This greeting comes from MoonBit')

      const status = (await (
        await fetch(`${server.url}/__moonbit/status`)
      ).json()) as { ok: boolean; backend: string }
      expect(status.ok).toBe(true)
      expect(status.backend).toBe('js')
    },
    180_000,
  )
})

describe('dev server (wasm-gc backend)', () => {
  let fixture: Fixture
  let server: MoonServer

  beforeAll(async () => {
    fixture = createFixture()
    server = await createMoonServer(fixture, 'wasm-gc')
  })

  afterAll(async () => {
    await server.close()
    fixture.cleanup()
  })

  it(
    'wasm loader、?url 与 wasm 中间件（含 ETag/304）',
    async () => {
      const api = await getModule(server, internalUrl('api', 'itang/hello_lib', 'hello_mbt'))
      expect(api).toContain('WebAssembly.instantiateStreaming')
      expect(api).toContain('export const hello = __exports["hello"]')
      const wasmUrl = matchUrl(api, /["'](\/__moonbit\/wasm\/[^"']+\.wasm\?v=[^"']*)["']/)

      const response = await fetch(server.url + wasmUrl)
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toBe('application/wasm')
      const etag = response.headers.get('etag')
      expect(etag).toBeTruthy()
      expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0)

      const cached = await fetch(server.url + wasmUrl, {
        headers: { 'if-none-match': etag! },
      })
      expect(cached.status).toBe(304)

      const urlModule = await getModule(server, internalUrl('url', 'itang/hello_lib', 'hello_mbt'))
      expect(urlModule).toContain('export default url')

      const rawModule = await getModule(server, internalUrl('raw', 'itang/hello_lib', 'hello_mbt'))
      expect(rawModule).toMatch(/^export default "[A-Za-z0-9+/=]+"/)

      const status = (await (
        await fetch(`${server.url}/__moonbit/status`)
      ).json()) as { ok: boolean; backend: string }
      expect(status.ok).toBe(true)
      expect(status.backend).toBe('wasm-gc')
    },
    180_000,
  )
})
