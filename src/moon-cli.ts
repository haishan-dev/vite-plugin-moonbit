import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import type { MoonDiagnostic } from './logger.js'
import { moonbitError, type MoonBitBackend, type MoonBitProfile } from './options.js'

export interface MoonArtifact {
  package: string
  target_backend: string
  path: string
  /** Package path that requested this artifact (filled in by the scheduler) */
  pkgPath?: string
}

export interface MoonBuildRequest {
  moonRoot: string
  backend: MoonBitBackend
  profile: MoonBitProfile
  packages: string[]
  targetDir?: string
}

export interface MoonBuildResult {
  ok: boolean
  backend: MoonBitBackend
  profile: MoonBitProfile
  artifacts: MoonArtifact[]
  diagnostics: MoonDiagnostic[]
  durationMs: number
  exitCode: number | null
  command: string
  stderr: string
}

export type MoonSpawn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess

export interface MoonCLIOptions {
  moonBin: string
  extraArgs: string[]
  timeout: number
  debug: (message: string) => void
  warn: (message: string) => void
  /** Process spawner; injectable so tests can simulate moon without a real toolchain. */
  spawn?: MoonSpawn
  /** Retry delays for transient dependency-install failures; injectable so tests run instantly. */
  retryDelaysMs?: number[]
}

const EXPECTED_MOON_VERSION = '0.1.20261126'

/**
 * Retry schedule for a build that failed while installing dependencies (i.e. before compiling).
 *
 * moon installs a package by extracting it into a staging directory (`.mooncakes/.source-*`) and then
 * renaming that directory into place. On Windows, `MoveFileExW` reports ERROR_ACCESS_DENIED while any
 * file inside the staging tree is open — even with full sharing — so a process that momentarily reads
 * the freshly extracted files (scanner, indexer, another watcher) can make the install fail. Vite's
 * own watcher is kept out of `.mooncakes` and `_build` (see `server.watch.ignored` in index.ts);
 * this retry is a backstop for every other process.
 */
const INSTALL_RETRY_DELAYS_MS = [500, 1500, 3000]

/**
 * Only file-lock/access races are retried. Network, version and configuration failures fail fast:
 * moon reports those without an `os error` code.
 */
const TRANSIENT_INSTALL_FAILURES: RegExp[] = [
  /os error (5|32|145)\b/i,
  /\baccess is denied\b/i,
  /being used by another process/i,
  /拒绝访问/,
  /另一个程序正在使用此文件/,
]

/** A retry is only worthwhile for an I/O race before compilation (no structured diagnostics). */
function isTransientInstallFailure(result: MoonBuildResult): boolean {
  if (result.ok) return false
  if (result.diagnostics.some((diagnostic) => diagnostic.level === 'error')) return false
  return TRANSIENT_INSTALL_FAILURES.some((pattern) => pattern.test(result.stderr))
}

function summarizeFailure(result: MoonBuildResult): string {
  const lines = result.stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const last = lines[lines.length - 1] ?? 'moon build failed'
  return last.length > 160 ? `${last.slice(0, 157)}...` : last
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function targetForBackend(backend: MoonBitBackend): string {
  switch (backend) {
    case 'js':
      return 'js'
    case 'wasm':
      return 'wasm'
    case 'wasm-gc':
      return 'wasm-gc'
  }
}

/** Artifacts may only be discovered through the artifact events of `moon build --output-json` (D1 / DC-1). */
export class MoonCLI {
  constructor(private readonly opts: MoonCLIOptions) {}

  async build(req: MoonBuildRequest): Promise<MoonBuildResult> {
    const startedAt = Date.now()
    const retryDelays = this.opts.retryDelaysMs ?? INSTALL_RETRY_DELAYS_MS
    const totalAttempts = retryDelays.length + 1
    let result = await this.buildOnce(req, startedAt)
    for (const [index, retryDelay] of retryDelays.entries()) {
      if (!isTransientInstallFailure(result)) break
      this.opts.warn(
        `moon build could not install dependencies (${summarizeFailure(result)}); retrying in ${retryDelay}ms (attempt ${index + 2}/${totalAttempts})`,
      )
      await delay(retryDelay)
      result = await this.buildOnce(req, startedAt)
    }
    return result
  }

  private async buildOnce(req: MoonBuildRequest, startedAt: number): Promise<MoonBuildResult> {
    const args = [
      'build',
      '--target',
      targetForBackend(req.backend),
      ...(req.profile === 'release' ? ['--release'] : []),
      ...this.opts.extraArgs,
      ...(req.targetDir ? ['--target-dir', req.targetDir] : []),
      '--output-json',
      ...[...req.packages].sort(),
    ]
    const command = `${this.opts.moonBin} ${args.join(' ')}`
    const { code, stdout, stderr } = await this.spawnMoon(args, req.moonRoot)
    const artifacts: MoonArtifact[] = []
    const diagnostics: MoonDiagnostic[] = []

    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let message: unknown
      try {
        message = JSON.parse(trimmed)
      } catch {
        this.opts.debug(`moon stdout: ${trimmed}`)
        continue
      }
      if (!message || typeof message !== 'object') continue
      const record = message as Record<string, unknown>
      if (record.$message_type === 'artifact') {
        artifacts.push({
          package: String(record.package ?? ''),
          target_backend: String(record.target_backend ?? ''),
          path: String(record.path ?? ''),
        })
      } else if (record.$message_type === 'diagnostic') {
        diagnostics.push({
          level: String(record.level ?? 'error'),
          error_code:
            typeof record.error_code === 'number' ? record.error_code : undefined,
          path: typeof record.path === 'string' ? record.path : undefined,
          loc: typeof record.loc === 'string' ? record.loc : undefined,
          message: String(record.message ?? ''),
          context: typeof record.context === 'string' ? record.context : undefined,
        })
      } else {
        this.opts.debug(`moon message: ${trimmed}`)
      }
    }

    const hasError = diagnostics.some((d) => d.level === 'error')
    return {
      ok: code === 0 && !hasError,
      backend: req.backend,
      profile: req.profile,
      artifacts,
      diagnostics,
      durationMs: Date.now() - startedAt,
      exitCode: code,
      command,
      stderr: stderr.trim(),
    }
  }

  /** Read the moon version (returns null on failure; used only for warnings, non-blocking). */
  async version(moonRoot: string): Promise<string | null> {
    try {
      const { code, stdout } = await this.spawnMoon(['version'], moonRoot)
      if (code !== 0) return null
      const match = /moon\s+(\d+\.\d+\.\d+(?:[-+][\w.]+)?)/.exec(stdout)
      return match?.[1] ?? null
    } catch {
      return null
    }
  }

  static isOlderVersion(version: string | null): boolean {
    if (!version) return false
    const normalize = (v: string) => {
      const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v)
      return m ? Number(`${m[1].padStart(4, '0')}${m[2].padStart(4, '0')}${m[3].padStart(4, '0')}`) : null
    }
    const actual = normalize(version)
    const expected = normalize(EXPECTED_MOON_VERSION)
    return actual !== null && expected !== null && actual < expected
  }

  private spawnMoon(
    args: string[],
    cwd: string,
  ): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolvePromise, reject) => {
      let child: ChildProcess
      const runner = this.opts.spawn ?? spawn
      try {
        child = runner(this.opts.moonBin, args, {
          cwd,
          windowsHide: true,
          env: {
            ...process.env,
            NO_COLOR: '1',
            RUST_LOG: 'error',
          },
        })
      } catch (error) {
        reject(this.binError(error))
        return
      }

      let stdout = ''
      let stderr = ''
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        child.kill()
        reject(
          moonbitError(
            `moon build timed out after ${this.opts.timeout}ms; adjust options.timeout. Command: ${this.opts.moonBin} ${args.join(' ')}`,
          ),
        )
      }, this.opts.timeout)

      child.stdout?.setEncoding('utf8')
      child.stderr?.setEncoding('utf8')
      child.stdout?.on('data', (chunk: string) => {
        stdout += chunk
      })
      child.stderr?.on('data', (chunk: string) => {
        stderr += chunk
      })
      child.on('error', (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(this.binError(error))
      })
      child.on('close', (code) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolvePromise({ code, stdout, stderr })
      })
    })
  }

  private binError(error: unknown): Error {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT') {
      return moonbitError(
        `Could not find the moon executable; install the MoonBit toolchain or set options.moonBin (current: ${this.opts.moonBin})`,
      )
    }
    return error instanceof Error ? error : new Error(String(error))
  }
}
