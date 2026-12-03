import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { normalizeOptions } from '../../src/options.js'
import type { MoonBitLogger } from '../../src/logger.js'
import type { MoonBuildResult, MoonCLI } from '../../src/moon-cli.js'
import type { MoonModule } from '../../src/project.js'
import { BuildScheduler } from '../../src/scheduler.js'

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-moonbit-sched-'))
const artifactFile = path.join(tempDir, 'a.js')
fs.writeFileSync(artifactFile, 'v1')
afterAll(() => fs.rmSync(tempDir, { recursive: true, force: true }))

const log: MoonBitLogger = { info() {}, debug() {}, warn() {}, error() {} }

function result(overrides: Partial<MoonBuildResult> = {}): MoonBuildResult {
  return {
    ok: true,
    backend: 'js',
    profile: 'debug',
    artifacts: [{ package: 'itang/hello_lib/a', target_backend: 'js', path: artifactFile }],
    diagnostics: [],
    durationMs: 1,
    exitCode: 0,
    command: 'moon build',
    stderr: '',
    ...overrides,
  }
}

class FakeCLI {
  readonly calls: { backend: string; packages: string[] }[] = []
  private queue: MoonBuildResult[] = []
  private delayMs = 0
  active = 0
  maxActive = 0

  push(...results: MoonBuildResult[]): void {
    this.queue.push(...results)
  }

  setDelay(ms: number): void {
    this.delayMs = ms
  }

  async build(req: { backend: string; profile: string; packages: string[] }): Promise<MoonBuildResult> {
    this.calls.push({ backend: req.backend, packages: req.packages })
    this.active += 1
    this.maxActive = Math.max(this.maxActive, this.active)
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs))
    this.active -= 1
    return this.queue.shift() ?? result({ backend: req.backend as MoonBuildResult['backend'] })
  }
}

const module = {
  name: 'itang/hello_lib',
  root: tempDir,
  unit: { root: tempDir, modules: [] },
  workspace: {
    buildArg: (_buildRoot: string, pkgPath: string) => pkgPath,
    packageId: (pkgPath: string) => `itang/hello_lib/${pkgPath}`,
  },
} as unknown as MoonModule

function makeScheduler(cli: FakeCLI): BuildScheduler {
  return new BuildScheduler({
    cli: cli as unknown as MoonCLI,
    unit: module.unit,
    options: normalizeOptions(),
    log,
  })
}

describe('BuildScheduler', () => {
  it('串行执行不同 target 的构建', async () => {
    const cli = new FakeCLI()
    cli.setDelay(10)
    const scheduler = makeScheduler(cli)
    await Promise.all([
      scheduler.ensure(module, 'js', 'debug', ['a']),
      scheduler.ensure(module, 'wasm-gc', 'debug', ['a']),
    ])
    expect(cli.calls.map((call) => call.backend)).toEqual(['js', 'wasm-gc'])
    expect(cli.maxActive).toBe(1)
  })

  it('同一 target 的成功结果被缓存', async () => {
    const cli = new FakeCLI()
    const scheduler = makeScheduler(cli)
    await scheduler.ensure(module, 'js', 'debug', ['a'])
    await scheduler.ensure(module, 'js', 'debug', ['a'])
    expect(cli.calls).toHaveLength(1)
  })

  it('产物 hash 变化时标记 changed', async () => {
    const cli = new FakeCLI()
    const scheduler = makeScheduler(cli)
    const infos: boolean[] = []
    scheduler.onBuild = (_result, info) => infos.push(info.changed)

    fs.writeFileSync(artifactFile, 'v1')
    await scheduler.ensure(module, 'js', 'debug', ['a'])
    fs.writeFileSync(artifactFile, 'v2')
    await scheduler.rebuildAll()
    await scheduler.rebuildAll()

    expect(infos).toEqual([true, true, false])
  })

  it('构建失败时触发 onError 并保留旧产物', async () => {
    const cli = new FakeCLI()
    const scheduler = makeScheduler(cli)
    const errors: MoonBuildResult[] = []
    scheduler.onError = (failed) => errors.push(failed)

    await scheduler.ensure(module, 'js', 'debug', ['a'])
    expect(scheduler.getArtifact('itang/hello_lib', 'a', 'js')?.path).toBe(artifactFile)

    cli.push(
      result({
        ok: false,
        artifacts: [],
        exitCode: 1,
        diagnostics: [{ level: 'error', message: 'boom' }],
      }),
    )
    await scheduler.rebuildAll()

    expect(errors).toHaveLength(1)
    expect(scheduler.status().errors).toBe(1)
    expect(scheduler.getArtifact('itang/hello_lib', 'a', 'js')?.path).toBe(artifactFile)
  })

  it('dispose 后拒绝新的构建', async () => {
    const cli = new FakeCLI()
    const scheduler = makeScheduler(cli)
    scheduler.dispose()
    await expect(scheduler.ensure(module, 'js', 'debug', ['a'])).rejects.toThrow(/disposed/)
  })
})
