import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { createFixture } from '../helpers/fixture.js'
import { createMoonServer } from '../helpers/server.js'

const b64 = (value: string): string => Buffer.from(value, 'utf8').toString('base64url')

describe('first run', () => {
  it(
    '空 .mooncakes 的首次构建能安装依赖并产出模块',
    async () => {
      const fixture = createFixture({ emptyMooncakes: true })
      const server = await createMoonServer(fixture, 'js')
      try {
        const mooncakes = path.join(fixture.dir, '.mooncakes')
        expect(fs.existsSync(mooncakes)).toBe(false)

        const apiUrl = `/@id/__x00__moonbit:api:${b64('itang/hello_lib')}:${b64('hello_mbt')}`
        const response = await fetch(server.url + apiUrl)
        expect(response.ok).toBe(true)
        expect(await response.text()).toContain('hello_mbt')

        expect(fs.existsSync(mooncakes)).toBe(true)
        expect(fs.readdirSync(mooncakes).length).toBeGreaterThan(0)

        const status = (await (
          await fetch(`${server.url}/__moonbit/status`)
        ).json()) as { ok: boolean; errors: number }
        expect(status.ok).toBe(true)
        expect(status.errors).toBe(0)
      } finally {
        await server.close()
        fixture.cleanup()
      }
    },
    300_000,
  )
})
