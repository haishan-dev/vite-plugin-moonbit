import fs from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { withBrowser } from '../helpers/browser.js'
import { createFixture, type Fixture } from '../helpers/fixture.js'
import { createMoonServer, type MoonServer } from '../helpers/server.js'
import { pollUntil } from '../helpers/wait.js'

describe('HMR (browser)', () => {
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
    'tsx 与 .mbt 修改都在不整页刷新的情况下生效',
    async (context) => {
      const result = await withBrowser(server.url, async (session) => {
        await pollUntil(
          () => session.evaluate(`document.querySelector('h1')?.textContent ?? ''`),
          (text) => typeof text === 'string' && text.includes('MoonBit'),
          { timeoutMs: 60_000, label: '初始页面渲染' },
        )
        const baseline = session.countEvent('Page.loadEventFired')

        const app = path.join(fixture.dir, 'src', 'App.tsx')
        const anchor = '<p id="moonbit-output">'
        expect(fs.readFileSync(app, 'utf8')).toContain(anchor)
        fs.writeFileSync(
          app,
          fs.readFileSync(app, 'utf8').replace(anchor, `<p id="hmr-probe">v1</p>\n      ${anchor}`),
        )
        await pollUntil(
          () => session.evaluate(`document.querySelector('#hmr-probe')?.textContent ?? ''`),
          (text) => text === 'v1',
          { timeoutMs: 60_000, label: 'tsx HMR v1' },
        )
        expect(session.countEvent('Page.loadEventFired')).toBe(baseline)

        fs.writeFileSync(app, fs.readFileSync(app, 'utf8').replace('>v1<', '>v2<'))
        await pollUntil(
          () => session.evaluate(`document.querySelector('#hmr-probe')?.textContent ?? ''`),
          (text) => text === 'v2',
          { timeoutMs: 60_000, label: 'tsx HMR v2' },
        )

        const mbt = path.join(fixture.dir, 'src', 'hello_mbt', 'hello.mbt')
        fs.writeFileSync(mbt, fs.readFileSync(mbt, 'utf8').replace('Hello,', 'Browser HMR,'))
        await pollUntil(
          () => session.evaluate(`document.querySelector('h1')?.textContent ?? ''`),
          (text) => typeof text === 'string' && text.includes('Browser HMR'),
          { timeoutMs: 120_000, label: '.mbt HMR' },
        )
        expect(session.countEvent('Page.loadEventFired')).toBe(baseline)

        return true
      })

      if ('skipped' in result) {
        context.skip(result.skipped)
        return
      }
      expect(result.value).toBe(true)
    },
    300_000,
  )
})
