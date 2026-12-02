import fs from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createFixture, type Fixture } from '../helpers/fixture.js'
import { buildMoon } from '../helpers/server.js'

function walk(dir: string, predicate: (file: string) => boolean): string[] {
  if (!fs.existsSync(dir)) return []
  const out: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(full, predicate))
    else if (predicate(full)) out.push(full)
  }
  return out
}

describe('vite build', () => {
  let fixture: Fixture

  beforeAll(() => {
    fixture = createFixture()
  })

  afterAll(() => {
    fixture.cleanup()
  })

  it(
    'js 后端：bundle、声明文件与 manifest',
    async () => {
      const outDir = await buildMoon(fixture, 'js')
      const chunks = walk(outDir, (file) => file.endsWith('.js'))
      expect(chunks.length).toBeGreaterThan(0)
      const combined = chunks.map((file) => fs.readFileSync(file, 'utf8')).join('\n')
      expect(combined).toContain('This greeting comes from MoonBit')
      expect(walk(outDir, (file) => file.endsWith('.wasm'))).toHaveLength(0)

      const dts = fs.readFileSync(path.join(fixture.dir, 'src', 'moonbit-env.d.ts'), 'utf8')
      expect(dts).toContain('declare module "itang/hello_lib/hello_mbt"')

      const manifest = JSON.parse(
        fs.readFileSync(path.join(outDir, 'moonbit-manifest.json'), 'utf8'),
      ) as { backend: string; packages: { path: string }[] }
      expect(manifest.backend).toBe('js')
      expect(manifest.packages.map((entry) => entry.path)).toContain('itang/hello_lib/hello_mbt')
    },
    180_000,
  )

  it(
    'wasm-gc 后端：wasm 资源、mbti 声明与 manifest',
    async () => {
      const outDir = await buildMoon(fixture, 'wasm-gc')
      const wasmFiles = walk(outDir, (file) => file.endsWith('.wasm'))
      expect(wasmFiles.length).toBeGreaterThan(0)
      for (const file of wasmFiles) {
        expect(fs.statSync(file).size).toBeGreaterThan(0)
      }

      const dts = fs.readFileSync(path.join(fixture.dir, 'src', 'moonbit-env.d.ts'), 'utf8')
      expect(dts).toContain('declare module "itang/hello_lib/hello_mbt"')
      expect(dts).toContain('export function hello(name: string): string')
      expect(dts).toContain('declare module "itang/hello_lib/hello_mbt?url"')

      const manifest = JSON.parse(
        fs.readFileSync(path.join(outDir, 'moonbit-manifest.json'), 'utf8'),
      ) as { backend: string; packages: { path: string; backend: string }[] }
      expect(manifest.backend).toBe('wasm-gc')
      expect(manifest.packages.every((entry) => entry.backend === 'wasm-gc')).toBe(true)
    },
    180_000,
  )
})
