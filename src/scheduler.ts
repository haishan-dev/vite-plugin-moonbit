import { createHash } from 'node:crypto'
import fs from 'node:fs'
import type { MooncLogger } from './logger.js'
import type { MoonCLI, MoonBuildResult } from './moon-cli.js'
import type { MooncBackend, MooncProfile, NormalizedOptions } from './options.js'
import type { MoonWorkspace } from './workspace.js'

export interface BuildTarget {
  backend: MooncBackend
  profile: MooncProfile
  packages: string[]
}

export interface BuildEventInfo {
  backend: MooncBackend
  profile: MooncProfile
  packages: string[]
  /** 产物内容 hash 是否变化（首次构建为 true） */
  changed: boolean
  /** 本次构建中内容真正变化的包 */
  changedPackages: { pkgPath: string; backend: MooncBackend }[]
  durationMs: number
}

export interface ArtifactRecord {
  pkgPath: string
  backend: MooncBackend
  profile: MooncProfile
  path: string
  hash: string
}

export interface MooncStatus {
  ok: boolean
  backend: MooncBackend | null
  profile: MooncProfile | null
  lastBuildAt: number | null
  errors: number
}

/**
 * BuildScheduler：同一 moonRoot 的 moon build 串行（_build 文件锁），
 * 带 debounce、in-flight 去重、失败保留旧产物、hash 变化检测。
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
  private lastBackend: MooncBackend | null = null
  private lastProfile: MooncProfile | null = null
  private errorCount = 0
  private lastError: MoonBuildResult | null = null
  /** 上一轮构建是否失败：失败后恢复成功必须视为产物变化，否则错误遮罩不会消失（AC-8） */
  private wasFailed = false

  onBuild?: (result: MoonBuildResult, info: BuildEventInfo) => void
  onError?: (result: MoonBuildResult, info: BuildEventInfo) => void

  constructor(
    private readonly deps: {
      cli: MoonCLI
      ws: MoonWorkspace
      options: NormalizedOptions
      log: MooncLogger
    },
  ) {}

  ensure(
    backend: MooncBackend,
    profile: MooncProfile,
    packages: string[],
  ): Promise<MoonBuildResult> {
    const pkgs = [...packages].sort()
    const key = this.keyOf(backend, profile, pkgs)
    this.requested.set(key, { backend, profile, packages: pkgs })

    const cached = this.results.get(key)
    if (cached && cached.ok) return Promise.resolve(cached)

    const running = this.inflight.get(key)
    if (running) return running

    const task = this.chain.then(() => this.doBuild(key, backend, profile, pkgs))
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

  /** 文件变更后的 debounce 重建（§7.2 schedule）。 */
  schedule(reason: string): void {
    if (this.disposed) return
    const debounce = this.deps.options.watch === false ? 0 : this.deps.options.watch.debounce
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      this.deps.log.debug(`重建触发：${reason}`)
      void this.rebuildAll()
    }, debounce)
  }

  async rebuildAll(): Promise<void> {
    const targets = [...this.requested.values()]
    for (const target of targets) {
      if (this.disposed) return
      const key = this.keyOf(target.backend, target.profile, target.packages)
      this.results.delete(key)
      try {
        await this.ensure(target.backend, target.profile, target.packages)
      } catch (error) {
        this.deps.log.error(
          `重建失败：${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
  }

  getArtifact(pkgPath: string, backend?: MooncBackend): ArtifactRecord | undefined {
    let fallback: ArtifactRecord | undefined
    for (const record of this.artifacts.values()) {
      if (record.pkgPath !== pkgPath) continue
      if (!backend || record.backend === backend) return record
      fallback ??= record
    }
    return fallback
  }

  getArtifactForBackend(pkgPath: string, backend: MooncBackend): ArtifactRecord | undefined {
    return this.getArtifact(pkgPath, backend)
  }

  getHash(pkgPath: string, backend: MooncBackend): string | undefined {
    return this.hashes.get(`${backend}|${pkgPath}`)
  }

  status(): MooncStatus {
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

  private keyOf(backend: MooncBackend, profile: MooncProfile, packages: string[]): string {
    return `${backend}|${profile}|${packages.join(',')}`
  }

  private async doBuild(
    key: string,
    backend: MooncBackend,
    profile: MooncProfile,
    packages: string[],
  ): Promise<MoonBuildResult> {
    if (this.disposed) throw new Error('[vite-plugin-moonbit] 调度器已释放')
    const log = this.deps.log
    const result = await this.deps.cli.build({
      moonRoot: this.deps.ws.moonRoot,
      backend,
      profile,
      packages: packages.map((pkgPath) => this.deps.ws.buildPath(pkgPath)),
      targetDir: this.deps.options.targetDir,
    })
    for (const artifact of result.artifacts) {
      artifact.pkgPath = this.matchPackage(artifact.package, packages)
    }

    let changed = false
    const changedPackages: { pkgPath: string; backend: MooncBackend }[] = []
    const recovered = this.wasFailed
    if (result.ok) {
      if (recovered) changed = true
      this.wasFailed = false
      for (const artifact of result.artifacts) {
        if (!artifact.pkgPath || !artifact.path) continue
        const hash = hashFile(artifact.path)
        const hashKey = `${backend}|${artifact.pkgPath}`
        const previous = this.hashes.get(hashKey)
        if (previous !== hash) {
          changed = true
          changedPackages.push({ pkgPath: artifact.pkgPath, backend })
        }
        this.hashes.set(hashKey, hash)
        this.artifacts.set(hashKey, {
          pkgPath: artifact.pkgPath,
          backend,
          profile,
          path: artifact.path,
          hash,
        })
      }
      // 失败后恢复：内容可能没变，但仍需通知前端清除错误遮罩
      if (recovered) {
        for (const artifact of result.artifacts) {
          if (artifact.pkgPath) changedPackages.push({ pkgPath: artifact.pkgPath, backend })
        }
      }
      this.results.set(key, result)
      this.errorCount = 0
      this.lastError = null
      this.lastBuildAt = Date.now()
      this.lastBackend = backend
      this.lastProfile = profile
      log.debug(
        `moon build 完成：backend=${backend} profile=${profile} ${result.durationMs}ms` +
          (changed ? '（产物已变化）' : '（产物未变化）'),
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
      changedPackages,
      durationMs: result.durationMs,
    }
    if (result.ok) this.onBuild?.(result, info)
    else this.onError?.(result, info)
    return result
  }

  private matchPackage(packageId: string, packages: string[]): string | undefined {
    for (const pkgPath of packages) {
      if (packageId === this.deps.ws.packageId(pkgPath)) return pkgPath
      if (packageId.endsWith(`/${pkgPath}`)) return pkgPath
    }
    return undefined
  }
}

function hashFile(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 8)
}
