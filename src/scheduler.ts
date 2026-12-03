import { createHash } from 'node:crypto'
import fs from 'node:fs'
import type { MoonBitLogger } from './logger.js'
import type { MoonCLI, MoonBuildResult } from './moon-cli.js'
import type { MoonBitBackend, MoonBitProfile, NormalizedOptions } from './options.js'
import type { MoonModule } from './project.js'

export interface BuildTarget {
  backend: MoonBitBackend
  profile: MoonBitProfile
  module: MoonModule
  packages: string[]
}

export interface BuildEventInfo {
  backend: MoonBitBackend
  profile: MoonBitProfile
  packages: string[]
  /** Whether the artifact content hash changed (true on the first build) */
  changed: boolean
  durationMs: number
}

export interface ArtifactRecord {
  pkgPath: string
  backend: MoonBitBackend
  profile: MoonBitProfile
  path: string
  hash: string
}

export interface MoonBitStatus {
  ok: boolean
  backend: MoonBitBackend | null
  profile: MoonBitProfile | null
  lastBuildAt: number | null
  errors: number
}

/**
 * BuildScheduler: serializes moon build for the same moonRoot (_build file lock),
 * with debounce, in-flight deduplication, keeping old artifacts on failure, and hash-change detection.
 */
export class BuildScheduler {
  private chain: Promise<unknown> = Promise.resolve()
  private readonly inflight = new Map<string, Promise<MoonBuildResult>>()
  private readonly results = new Map<string, MoonBuildResult>()
  private readonly requested = new Map<string, BuildTarget>()
  private readonly artifacts = new Map<string, ArtifactRecord>()
  private readonly hashes = new Map<string, string>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private disposed = false
  private lastBuildAt: number | null = null
  private lastBackend: MoonBitBackend | null = null
  private lastProfile: MoonBitProfile | null = null
  private errorCount = 0
  private lastError: MoonBuildResult | null = null
  /** Whether the previous build failed: recovering from failure must count as an artifact change, otherwise the error overlay never disappears (AC-8) */
  private wasFailed = false

  onBuild?: (result: MoonBuildResult, info: BuildEventInfo) => void
  onError?: (result: MoonBuildResult, info: BuildEventInfo) => void

  constructor(
    private readonly deps: {
      cli: MoonCLI
      /** moon build cwd and shared _build root */
      unit: { root: string }
      options: NormalizedOptions
      log: MoonBitLogger
    },
  ) {}

  ensure(
    module: MoonModule,
    backend: MoonBitBackend,
    profile: MoonBitProfile,
    packages: string[],
  ): Promise<MoonBuildResult> {
    const pkgs = packages.toSorted()
    const key = this.keyOf(module, backend, profile, pkgs)
    this.requested.set(key, { backend, profile, module, packages: pkgs })

    const cached = this.results.get(key)
    if (cached && cached.ok) return Promise.resolve(cached)

    const running = this.inflight.get(key)
    if (running) return running

    const task = this.chain.then(() => this.doBuild(key, module, backend, profile, pkgs))
    this.chain = task.then(
      () => undefined,
      () => undefined,
    )
    this.inflight.set(key, task)
    const cleanup = () => {
      if (this.inflight.get(key) === task) this.inflight.delete(key)
    }
    task.then(cleanup, cleanup)
    return task
  }

  /** Debounced rebuild after a file change (§7.2 schedule). */
  schedule(reason: string): void {
    if (this.disposed) return
    const debounce = this.deps.options.watch === false ? 0 : this.deps.options.watch.debounce
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      this.deps.log.debug(`Rebuild triggered: ${reason}`)
      void this.rebuildAll()
    }, debounce)
  }

  async rebuildAll(): Promise<void> {
    const targets = [...this.requested.values()]
    for (const target of targets) {
      if (this.disposed) return
      const key = this.keyOf(target.module, target.backend, target.profile, target.packages)
      this.results.delete(key)
      try {
        await this.ensure(target.module, target.backend, target.profile, target.packages)
      } catch (error) {
        this.deps.log.error(
          `Rebuild failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
  }

  /** Return only artifacts for the given backend, to avoid mixing backends (e.g. returning a js artifact as wasm). */
  getArtifact(
    moduleName: string,
    pkgPath: string,
    backend: MoonBitBackend,
  ): ArtifactRecord | undefined {
    return this.artifacts.get(`${backend}|${moduleName}|${pkgPath}`)
  }

  getHash(moduleName: string, pkgPath: string, backend: MoonBitBackend): string | undefined {
    return this.hashes.get(`${backend}|${moduleName}|${pkgPath}`)
  }

  status(): MoonBitStatus {
    return {
      ok: this.errorCount === 0 && this.lastBuildAt !== null,
      backend: this.lastBackend,
      profile: this.lastProfile,
      lastBuildAt: this.lastBuildAt,
      errors: this.errorCount,
    }
  }

  lastErrors(): MoonBuildResult | null {
    return this.lastError
  }

  dispose(): void {
    this.disposed = true
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private keyOf(
    module: MoonModule,
    backend: MoonBitBackend,
    profile: MoonBitProfile,
    packages: string[],
  ): string {
    return `${backend}|${profile}|${module.name}|${packages.join(',')}`
  }

  private async doBuild(
    key: string,
    module: MoonModule,
    backend: MoonBitBackend,
    profile: MoonBitProfile,
    packages: string[],
  ): Promise<MoonBuildResult> {
    if (this.disposed) throw new Error('[vite-plugin-moonbit] scheduler has been disposed')
    const log = this.deps.log
    const result = await this.deps.cli.build({
      moonRoot: this.deps.unit.root,
      backend,
      profile,
      packages: packages.map((pkgPath) => module.workspace.buildArg(this.deps.unit.root, pkgPath)),
      targetDir: this.deps.options.targetDir,
    })
    for (const artifact of result.artifacts) {
      artifact.pkgPath = this.matchPackage(artifact.package, module, packages)
    }

    let changed = false
    const recovered = this.wasFailed
    if (result.ok) {
      if (recovered) changed = true
      this.wasFailed = false
      for (const artifact of result.artifacts) {
        if (artifact.pkgPath === undefined || !artifact.path) continue
        const hash = hashFile(artifact.path)
        const hashKey = `${backend}|${module.name}|${artifact.pkgPath}`
        const previous = this.hashes.get(hashKey)
        if (previous !== hash) changed = true
        this.hashes.set(hashKey, hash)
        this.artifacts.set(hashKey, {
          pkgPath: artifact.pkgPath,
          backend,
          profile,
          path: artifact.path,
          hash,
        })
      }
      this.results.set(key, result)
      this.errorCount = 0
      this.lastError = null
      this.lastBuildAt = Date.now()
      this.lastBackend = backend
      this.lastProfile = profile
      log.debug(
        `moon build finished: backend=${backend} profile=${profile} ${result.durationMs}ms` +
          (changed ? ' (artifacts changed)' : ' (artifacts unchanged)'),
      )
    } else {
      this.errorCount = result.diagnostics.filter((d) => d.level === 'error').length
      this.lastError = result
      this.wasFailed = true
    }

    const info: BuildEventInfo = {
      backend,
      profile,
      packages,
      changed,
      durationMs: result.durationMs,
    }
    if (result.ok) this.onBuild?.(result, info)
    else this.onError?.(result, info)
    return result
  }

  private matchPackage(
    packageId: string,
    module: MoonModule,
    packages: string[],
  ): string | undefined {
    for (const pkgPath of packages) {
      if (packageId === module.workspace.packageId(pkgPath)) return pkgPath
      if (pkgPath && packageId.endsWith(`/${pkgPath}`)) return pkgPath
    }
    return undefined
  }
}

function hashFile(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 8)
}
