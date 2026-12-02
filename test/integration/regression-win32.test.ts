import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { createFixture } from '../helpers/fixture.js'
import { createMoonServer, resolvedWatchIgnored } from '../helpers/server.js'

describe('Vite watcher ignore rules', () => {
  it('插件 config 注入 .mooncakes 与 _build 忽略', async () => {
    const fixture = createFixture()
    try {
      const ignored = await resolvedWatchIgnored(fixture)
      expect(ignored).toContain('**/.mooncakes/**')
      expect(ignored).toContain('**/_build/**')
    } finally {
      fixture.cleanup()
    }
  }, 60_000)
})

describe('Windows rename race', () => {
  it.skipIf(process.platform !== 'win32')('watcher 运行时暂存目录仍可 rename', async () => {
    const fixture = createFixture()
    const server = await createMoonServer(fixture, 'js')
    try {
      const mooncakes = path.join(fixture.dir, '.mooncakes')
      const staging = path.join(mooncakes, '.source-test')
      for (const sub of ['ci', 'src', 'tools']) {
        fs.mkdirSync(path.join(staging, sub), { recursive: true })
        fs.writeFileSync(path.join(staging, sub, 'x.mbt'), 'pub fn x() -> Unit {\n}\n')
      }
      // Give chokidar time to attach watches to the freshly created subdirectories
      await new Promise((resolve) => setTimeout(resolve, 1000))

      const target = path.join(mooncakes, 'test-pkg')
      expect(() => fs.renameSync(staging, target)).not.toThrow()
      expect(fs.existsSync(path.join(target, 'src', 'x.mbt'))).toBe(true)
    } finally {
      await server.close()
      fixture.cleanup()
    }
  }, 120_000)
})
