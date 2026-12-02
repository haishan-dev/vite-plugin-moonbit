import { EventEmitter } from 'node:events'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { MoonCLI, type MoonBuildRequest, type MoonSpawn } from '../../src/moon-cli.js'

interface FakeChild extends EventEmitter {
  stdout: PassThrough
  stderr: PassThrough
  killed: boolean
  kill: () => void
}

interface SpawnCall {
  command: string
  args: string[]
  options: SpawnOptions
}

function makeSpawn(
  script: (call: number, child: FakeChild) => void,
): { spawn: MoonSpawn; calls: SpawnCall[] } {
  const calls: SpawnCall[] = []
  const spawn: MoonSpawn = (command, args, options) => {
    const child = new EventEmitter() as FakeChild
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.killed = false
    child.kill = () => {
      child.killed = true
    }
    calls.push({ command, args: [...args], options })
    const call = calls.length
    setTimeout(() => script(call, child), 0)
    return child as unknown as ChildProcess
  }
  return { spawn, calls }
}

function finish(child: FakeChild, code: number | null, stdout = '', stderr = ''): void {
  if (stdout) child.stdout.write(stdout)
  if (stderr) child.stderr.write(stderr)
  setTimeout(() => child.emit('close', code), 0)
}

function makeCli(spawn: MoonSpawn, overrides: { timeout?: number } = {}): {
  cli: MoonCLI
  warns: string[]
} {
  const warns: string[] = []
  const cli = new MoonCLI({
    moonBin: 'moon',
    extraArgs: [],
    timeout: overrides.timeout ?? 5000,
    debug: () => {},
    warn: (message) => warns.push(message),
    spawn,
    retryDelaysMs: [0, 0, 0],
  })
  return { cli, warns }
}

const request: MoonBuildRequest = {
  moonRoot: '/moon',
  backend: 'js',
  profile: 'debug',
  packages: ['b', 'a'],
}

describe('MoonCLI.build', () => {
  it('构造参数并解析 artifact / diagnostic', async () => {
    const { spawn, calls } = makeSpawn((_call, child) => {
      finish(
        child,
        0,
        [
          'noise line',
          JSON.stringify({
            $message_type: 'artifact',
            package: 'itang/hello_lib/hello_mbt',
            target_backend: 'js',
            path: '/x/hello_mbt.js',
          }),
          JSON.stringify({
            $message_type: 'diagnostic',
            level: 'warning',
            message: 'warned',
          }),
        ].join('\n'),
      )
    })
    const { cli } = makeCli(spawn)
    const result = await cli.build({ ...request, targetDir: '/out' })

    expect(calls[0]?.command).toBe('moon')
    expect(calls[0]?.args).toEqual([
      'build',
      '--target',
      'js',
      '--target-dir',
      '/out',
      '--output-json',
      'a',
      'b',
    ])
    expect(result.ok).toBe(true)
    expect(result.artifacts[0]).toMatchObject({
      package: 'itang/hello_lib/hello_mbt',
      target_backend: 'js',
      path: '/x/hello_mbt.js',
    })
    expect(result.diagnostics[0]?.level).toBe('warning')
    expect(result.command).toContain('moon build')
    expect(result.exitCode).toBe(0)
  })

  it('release profile 与 extraArgs 顺序', async () => {
    const { spawn, calls } = makeSpawn((_call, child) => finish(child, 0))
    const cli = new MoonCLI({
      moonBin: 'moon',
      extraArgs: ['--deny-warn'],
      timeout: 5000,
      debug: () => {},
      warn: () => {},
      spawn,
      retryDelaysMs: [0],
    })
    await cli.build({ ...request, profile: 'release' })
    expect(calls[0]?.args).toEqual([
      'build',
      '--target',
      'js',
      '--release',
      '--deny-warn',
      '--output-json',
      'a',
      'b',
    ])
  })

  it('diagnostic error 使构建失败', async () => {
    const { spawn } = makeSpawn((_call, child) => {
      finish(
        child,
        0,
        JSON.stringify({ $message_type: 'diagnostic', level: 'error', message: 'type error' }),
      )
    })
    const { cli } = makeCli(spawn)
    const result = await cli.build(request)
    expect(result.ok).toBe(false)
  })

  it('依赖安装瞬时失败会重试并在成功后返回', async () => {
    const { spawn, calls } = makeSpawn((call, child) => {
      if (call <= 3) {
        finish(child, 1, '', 'error: 拒绝访问。 (os error 5)\n')
        return
      }
      finish(
        child,
        0,
        JSON.stringify({
          $message_type: 'artifact',
          package: 'itang/hello_lib/hello_mbt',
          target_backend: 'js',
          path: '/x/hello_mbt.js',
        }),
      )
    })
    const { cli, warns } = makeCli(spawn)
    const result = await cli.build(request)
    expect(calls).toHaveLength(4)
    expect(warns).toHaveLength(3)
    expect(result.ok).toBe(true)
  })

  it('非文件锁错误不重试', async () => {
    const { spawn, calls } = makeSpawn((_call, child) => {
      finish(child, 1, '', 'error: failed to download registry index: network timeout\n')
    })
    const { cli } = makeCli(spawn)
    const result = await cli.build(request)
    expect(calls).toHaveLength(1)
    expect(result.ok).toBe(false)
  })

  it('超时会 kill 子进程并报错', async () => {
    const children: FakeChild[] = []
    const { spawn } = makeSpawn((_call, child) => {
      children.push(child)
    })
    const { cli } = makeCli(spawn, { timeout: 30 })
    await expect(cli.build(request)).rejects.toThrow(/timed out after 30ms/)
    expect(children[0]?.killed).toBe(true)
  })

  it('缺少 moon 可执行文件时给出可操作错误', async () => {
    const { spawn } = makeSpawn((_call, child) => {
      const error = Object.assign(new Error('spawn moon ENOENT'), { code: 'ENOENT' })
      setTimeout(() => child.emit('error', error), 0)
    })
    const { cli } = makeCli(spawn)
    await expect(cli.build(request)).rejects.toThrow(/Could not find the moon executable/)
  })
})

describe('MoonCLI.version / isOlderVersion', () => {
  it('解析 moon 版本', async () => {
    const { spawn } = makeSpawn((_call, child) => {
      finish(child, 0, 'moon 0.1.20261126 (ccd306a 2026-11-26)\n')
    })
    const { cli } = makeCli(spawn)
    expect(await cli.version('/moon')).toBe('0.1.20261126')
  })

  it('版本过旧判定', () => {
    expect(MoonCLI.isOlderVersion('0.1.20250101')).toBe(true)
    expect(MoonCLI.isOlderVersion('0.1.20261126')).toBe(false)
    expect(MoonCLI.isOlderVersion(null)).toBe(false)
  })
})
