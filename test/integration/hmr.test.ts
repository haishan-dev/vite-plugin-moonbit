import fs from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createFixture, type Fixture } from '../helpers/fixture.js'
import { createMoonServer, type MoonServer } from '../helpers/server.js'
import { pollUntil } from '../helpers/wait.js'

const b64 = (value: string): string => Buffer.from(value, 'utf8').toString('base64url')

function internalApiUrl(moduleName: string, pkgPath: string): string {
  return `/@id/__x00__moonbit:api:${b64(moduleName)}:${b64(pkgPath)}`
}

async function getModule(server: MoonServer, url: string): Promise<string> {
  const response = await fetch(server.url + url)
  if (!response.ok) throw new Error(`GET ${url} -> ${response.status}`)
  return response.text()
}

describe('HMR (server side)', () => {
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
    '修改 .mbt 后虚拟模块重新导出带时间戳的产物',
    async () => {
      const apiUrl = internalApiUrl('itang/hello_lib', 'hello_mbt')
      const warm = await getModule(server, apiUrl)
      expect(warm).toContain('hello_mbt')

      const mbt = path.join(fixture.dir, 'src', 'hello_mbt', 'hello.mbt')
      fs.writeFileSync(mbt, fs.readFileSync(mbt, 'utf8').replace('Hello,', 'Hi there,'))

      const updated = await pollUntil(
        () => getModule(server, apiUrl),
        (code) => /hello_mbt\.js\?t=\d+/.test(code),
        { timeoutMs: 120_000, label: '虚拟模块产物 import 出现 ?t=' },
      )
      const match = /["']([^"']*hello_mbt\.js\?t=[^"']*)["']/.exec(updated)
      expect(match).not.toBeNull()

      const artifact = await getModule(server, match![1]!)
      expect(artifact).toContain('Hi there,')
    },
    180_000,
  )
})
