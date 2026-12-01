import fs from 'node:fs'
import path from 'node:path'
import type { EnvironmentModuleNode, Plugin, ResolvedConfig, ViteDevServer } from 'vite'
import {
  mooncError,
  normalizeOptions,
  type MooncBackend,
  type MooncOptions,
  type MooncProfile,
} from './options.js'
import { isInside, normalizePath } from './workspace.js'
import { MoonCLI, type MoonBuildResult } from './moon-cli.js'
import { BuildScheduler } from './scheduler.js'
import { createLogger, formatDiagnostics, type MooncLogger } from './logger.js'
import { analyzePackage, emitDts, writeDts, type DtsEntry } from './dts.js'
import { MoonProject, splitSpecifier, type MoonModule } from './project.js'
import {
  INTERNAL_PREFIX,
  PUBLIC_API_PREFIX,
  internalApiId,
  internalEnvId,
  internalRawId,
  internalUrlId,
  parseArtifactPublicId,
  parseInternalId,
  renderApiModule,
  renderEnvModule,
  renderRawModule,
  renderUrlModule,
} from './virtual.js'

export type {
  MooncBackend,
  MooncOptions,
  MooncPackageSpec,
  MooncProfile,
  MooncWasmOptions,
} from './options.js'

const NAME = 'vite-plugin-moonbit'

export default function moonc(rawOptions: MooncOptions): Plugin {
  const options = normalizeOptions(rawOptions)

  let config: ResolvedConfig
  let project: MoonProject
  let cli: MoonCLI
  let log: MooncLogger = createLogger('info')
  let devServer: ViteDevServer | undefined
  let moonRootForConfigAllow: string | undefined

  /** module.name → 该模块的构建调度器 */
  const schedulers = new Map<string, BuildScheduler>()
  /** 每个 environment 一份 emitFile 缓存，避免同一 wasm 重复 emit */
  const emitCaches = new Map<string, Map<string, string>>()
  /** 已校验过的包，避免重复 warn */
  const validated = new Set<string>()
  /** 正在进行 hotUpdate 的模块：此时由 hotUpdate 返回受影响的模块，跳过整页刷新 */
  const hotUpdateModules = new Set<string>()
  /** 最近一次构建中内容变化的包（按模块名） */
  const lastChangedPackages = new Map<string, string[]>()

  const profileFor = (): MooncProfile =>
    config.command === 'build' ? options.profile.build : options.profile.dev

  function schedulerFor(module: MoonModule): BuildScheduler {
    let scheduler = schedulers.get(module.name)
    if (scheduler) return scheduler
    scheduler = new BuildScheduler({ cli, ws: module.workspace, options, log })
    scheduler.onBuild = (_result, info) => {
      lastChangedPackages.set(module.name, [
        ...new Set(info.changedPackages.map((pkg) => pkg.pkgPath)),
      ])
      if (
        config.command === 'serve' &&
        devServer &&
        info.changed &&
        !hotUpdateModules.has(module.name)
      ) {
        log.info(
          `MoonBit 重编译完成（${info.backend}/${info.profile}，${info.durationMs}ms），刷新页面`,
        )
        invalidateMoonModules()
      }
      writeTypes()
    }
    scheduler.onError = (result) => {
      log.error(formatDiagnostics(result.diagnostics, [module.root, config.root]))
      if (devServer) sendErrorOverlay(result)
    }
    schedulers.set(module.name, scheduler)
    return scheduler
  }

  function legacySpecBackend(module: MoonModule, pkgPath: string): MooncBackend | undefined {
    if (!project.primary || module.name !== project.primary.name) return undefined
    return options.packages.find((pkg) => pkg.path === pkgPath)?.backend
  }

  function resolveBackend(envName: string, module: MoonModule, pkgPath: string): MooncBackend {
    const fromSpec = legacySpecBackend(module, pkgPath)
    if (fromSpec) return fromSpec
    if (options.backend === 'auto') return envName === 'ssr' ? 'js' : 'wasm-gc'
    if (envName === 'ssr') {
      if (options.ssr === 'error' && options.backend === 'wasm-gc') {
        throw mooncError(
          'SSR 环境不能使用 wasm-gc 后端（Node 不支持 js-string builtins）；请设置 ssr: "js" 或 backend: "auto"',
        )
      }
      return options.ssr === 'wasm-gc' ? 'wasm-gc' : 'js'
    }
    return options.backend
  }

  function envNameOf(ctxEnvironment?: { name?: string }): string {
    return ctxEnvironment?.name ?? 'client'
  }

  function validateOnce(module: MoonModule, pkgPath: string, backend: MooncBackend): void {
    const key = `${module.name}/${pkgPath}|${backend}`
    if (validated.has(key)) return
    validated.add(key)
    for (const warning of module.workspace.validatePackage(pkgPath, backend)) log.warn(warning)
  }

  async function ensurePackage(
    envName: string,
    module: MoonModule,
    pkgPath: string,
  ): Promise<MoonBuildResult> {
    const backend = resolveBackend(envName, module, pkgPath)
    validateOnce(module, pkgPath, backend)
    return schedulerFor(module).ensure(backend, profileFor(), [pkgPath])
  }

  /** 构建旧 API 声明的包；新用法（裸 import）在 load 时按需构建。 */
  async function ensureLegacyPackages(envName: string): Promise<MoonBuildResult[]> {
    const groups = new Map<string, { module: MoonModule; backend: MooncBackend; packages: string[] }>()
    for (const legacy of project.legacyPackages) {
      const backend = resolveBackend(envName, legacy.module, legacy.pkgPath)
      validateOnce(legacy.module, legacy.pkgPath, backend)
      const key = `${legacy.module.name}|${backend}`
      const group = groups.get(key)
      if (group) group.packages.push(legacy.pkgPath)
      else groups.set(key, { module: legacy.module, backend, packages: [legacy.pkgPath] })
    }
    const results: MoonBuildResult[] = []
    for (const group of groups.values()) {
      results.push(
        await schedulerFor(group.module).ensure(group.backend, profileFor(), group.packages),
      )
    }
    return results
  }

  function typesOutFile(): string {
    if (options.types === false) return ''
    return options.types.outFile
      ? path.resolve(config.root, options.types.outFile)
      : path.join(config.root, 'moonbit-env.d.ts')
  }

  function typeBackend(): MooncBackend {
    const first = project.modules[0]
    return first ? resolveBackend('client', first, '') : 'js'
  }

  function writeTypes(): void {
    if (options.types === false) return
    const backend = typeBackend()
    const entries: DtsEntry[] = []
    let moonbitDeclarations: string | undefined
    let skipped = 0
    try {
      for (const entry of project.allPackages()) {
        if (backend === 'js') {
          const artifact = schedulers.get(entry.module.name)?.getArtifact(entry.pkgPath, 'js')
          const dtsFile = artifact ? artifact.path.replace(/\.js$/, '.d.ts') : ''
          const moonbitFile = dtsFile ? path.join(path.dirname(dtsFile), 'moonbit.d.ts') : ''
          if (!dtsFile || !fs.existsSync(dtsFile) || !fs.existsSync(moonbitFile)) {
            skipped += 1
            continue
          }
          moonbitDeclarations ??= fs.readFileSync(moonbitFile, 'utf8')
          entries.push({
            kind: 'js',
            moduleName: entry.module.name,
            pkgPath: entry.pkgPath,
            legacyPkgPath: entry.legacyPkgPath,
            declarations: fs.readFileSync(dtsFile, 'utf8'),
          })
          continue
        }
        entries.push({
          kind: 'wasm-gc',
          moduleName: entry.module.name,
          pkgPath: entry.pkgPath,
          legacyPkgPath: entry.legacyPkgPath,
          api: analyzePackage(entry.module.workspace.packageMeta(entry.pkgPath)),
        })
      }
    } catch (error) {
      log.warn(
        `生成类型声明失败：${error instanceof Error ? error.message : String(error)}`,
      )
      return
    }
    if (entries.length === 0) {
      log.debug(`暂不生成类型声明：${skipped} 个包尚无 js 产物`)
      return
    }
    if (skipped > 0) log.debug(`类型声明跳过 ${skipped} 个尚未构建的包`)
    const outFile = typesOutFile()
    if (writeDts(outFile, emitDts(entries, moonbitDeclarations))) {
      const shown = isInside(outFile, config.root)
        ? normalizePath(path.relative(config.root, outFile))
        : normalizePath(outFile)
      log.info(`类型声明已生成：${shown}`)
    }
  }

  function warnEmptyExports(): void {
    for (const entry of project.allPackages()) {
      const api = analyzePackage(entry.module.workspace.packageMeta(entry.pkgPath))
      if (api.exports.length === 0) {
        log.warn(
          `包 "${entry.module.name}/${entry.pkgPath}" 没有任何 #export_name 导出；请给要暴露给 JS 的函数加 #export_name("name")`,
        )
      }
    }
  }

  function invalidateMoonModules(): void {
    if (!devServer) return
    for (const environment of Object.values(devServer.environments)) {
      const graph = environment.moduleGraph as unknown as {
        idToModuleMap?: Map<string, { id?: string | null }>
        invalidateModule?: (mod: unknown, seen?: Set<unknown>, timestamp?: number, isHmr?: boolean) => void
      }
      if (!graph?.idToModuleMap || !graph.invalidateModule) continue
      for (const mod of graph.idToModuleMap.values()) {
        if (typeof mod.id === 'string' && mod.id.startsWith(INTERNAL_PREFIX)) {
          graph.invalidateModule(mod)
        }
      }
    }
    devServer.environments.client?.hot?.send?.({ type: 'full-reload' })
  }

  /** 只失效指定包相关的虚拟模块，返回节点供 Vite 做 HMR 传播。 */
  function invalidatePackageModules(
    pkgPaths: string[],
    environment: { moduleGraph: unknown },
  ): EnvironmentModuleNode[] {
    const graph = environment.moduleGraph as {
      idToModuleMap?: Map<string, { id?: string | null }>
      invalidateModule?: (mod: unknown) => void
    }
    if (!graph?.idToModuleMap || !graph.invalidateModule) return []
    const wanted = new Set(pkgPaths)
    const updated: EnvironmentModuleNode[] = []
    for (const mod of graph.idToModuleMap.values()) {
      const id = typeof mod.id === 'string' ? mod.id : ''
      const parsed = id ? parseInternalId(id) : null
      if (!parsed) continue
      if (parsed.kind !== 'env' && (!parsed.pkgPath || !wanted.has(parsed.pkgPath))) continue
      graph.invalidateModule(mod)
      updated.push(mod as EnvironmentModuleNode)
    }
    return updated
  }

  function sendErrorOverlay(result: MoonBuildResult): void {
    const message = formatDiagnostics(result.diagnostics, moduleBaseDirs())
    const err = { message, stack: '', plugin: NAME }
    devServer?.environments.client?.hot?.send?.({ type: 'error', err })
  }

  function moduleBaseDirs(): string[] {
    return [...project.moduleRoots(), config.root]
  }

  function checkTsconfigInclude(): void {
    const outFile = typesOutFile()
    if (!outFile) return
    const candidates = ['tsconfig.json', 'tsconfig.app.json']
      .map((name) => path.join(config.root, name))
      .filter((file) => fs.existsSync(file))
    if (candidates.length === 0) return
    const outName = path.basename(outFile)
    const relOut = normalizePath(path.relative(config.root, outFile))
    const included = candidates.some((file) => {
      const text = fs.readFileSync(file, 'utf8')
      if (text.includes(relOut) || text.includes(outName)) return true
      const match = /"include"\s*:\s*\[([^\]]*)\]/.exec(text)
      if (!match) return false
      const entries = [...match[1].matchAll(/"([^"]+)"/g)].map((item) =>
        normalizePath(item[1]).replace(/\/+$/, ''),
      )
      return entries.some((entry) => {
        if (!entry) return false
        if (entry === '.' || entry === '**/*' || entry.includes('**')) return true
        return relOut === entry || relOut.startsWith(`${entry}/`)
      })
    })
    if (!included) {
      log.warn(
        `未在 tsconfig 的 include 中包含 ${outName}，TypeScript 将无法获得 MoonBit 类型声明`,
      )
    }
  }

  function getProject(root: string): MoonProject {
    if (!project || path.resolve(root) !== project.viteRoot) {
      project = new MoonProject({
        root,
        options,
      })
    }
    return project
  }

  function packageInternalId(
    module: MoonModule,
    pkgPath: string,
    query: string,
  ): string {
    if (!query) return internalApiId(module.name, pkgPath)
    if (query === 'url') return internalUrlId(module.name, pkgPath)
    if (query === 'raw') return internalRawId(module.name, pkgPath)
    throw mooncError(
      `不支持的 query "?${query}"（包 "${module.name}/${pkgPath}"，仅支持 ?url / ?raw）`,
    )
  }

  function createMiddleware() {
    return (
      req: { url?: string; headers: Record<string, string | string[] | undefined> },
      res: {
        statusCode: number
        setHeader: (name: string, value: string) => void
        end: (body?: unknown) => void
      },
      next: () => void,
    ): void => {
      const rawUrl = req.url ?? '/'
      const pathname = new URL(rawUrl, 'http://localhost').pathname
      const normalized = pathname.replace(/^\/__moonc/, '') || '/'

      if (normalized === '/status') {
        const body = JSON.stringify(aggregateStatus(), null, 2)
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.setHeader('Cache-Control', 'no-cache')
        res.end(body)
        return
      }

      const match = /^\/wasm\/([^/]+?)\.wasm$/.exec(normalized)
      if (!match) {
        next()
        return
      }

      let moduleName: string
      let pkgPath: string
      try {
        const decoded = Buffer.from(match[1], 'base64url').toString('utf8')
        const sep = decoded.indexOf('\n')
        if (sep < 0) throw new Error('bad key')
        moduleName = decoded.slice(0, sep)
        pkgPath = decoded.slice(sep + 1)
      } catch {
        res.statusCode = 400
        res.end('bad wasm id')
        return
      }

      const module = project.getModule(moduleName)
      const scheduler = module ? schedulers.get(module.name) : undefined
      // 只允许访问已登记的 artifact，不接受任意路径（§7.6）
      const artifact = scheduler?.getArtifact(pkgPath, 'wasm-gc')
      if (!artifact) {
        res.statusCode = 404
        res.end(`[vite-plugin-moonbit] 未登记的 wasm 产物：${moduleName}/${pkgPath}`)
        return
      }
      const hash = scheduler?.getHash(pkgPath, 'wasm-gc') ?? '0'
      const etag = `"${hash}"`
      if (req.headers['if-none-match'] === etag) {
        res.statusCode = 304
        res.setHeader('ETag', etag)
        res.end()
        return
      }
      const bytes = fs.readFileSync(artifact.path)
      res.statusCode = 200
      res.setHeader('Content-Type', 'application/wasm')
      res.setHeader('Cache-Control', 'no-cache')
      res.setHeader('ETag', etag)
      res.end(bytes)
    }
  }

  function aggregateStatus() {
    const states = [...schedulers.values()].map((scheduler) => scheduler.status())
    const errors = states.reduce((sum, state) => sum + state.errors, 0)
    const built = states.filter((state) => state.lastBuildAt !== null)
    const lastBuildAt = built.reduce<number | null>(
      (latest, state) =>
        state.lastBuildAt !== null && (latest === null || state.lastBuildAt > latest)
          ? state.lastBuildAt
          : latest,
      null,
    )
    const latest = built[built.length - 1]
    return {
      ok: errors === 0 && states.length > 0 && built.length === states.length,
      backend: latest?.backend ?? null,
      profile: latest?.profile ?? null,
      lastBuildAt,
      errors,
    }
  }

  function attachWatcher(server: ViteDevServer): void {
    for (const module of project.modules) server.watcher.add(module.root)
    const onChange = (file: string) => {
      // Vite root 内的变更由 hotUpdate 处理；这里只兜底 root 外的本地依赖模块
      if (isInside(file, config.root)) return
      const module = project.findModuleForFile(file)
      if (!module || !module.workspace.isWatchedFile(file)) return
      log.debug(`检测到 MoonBit 变更：${normalizePath(file)}`)
      schedulerFor(module).schedule(file)
    }
    server.watcher.on('change', onChange)
    server.watcher.on('add', onChange)
    server.watcher.on('unlink', onChange)
    const cleanup = () => {
      server.watcher.off('change', onChange)
      server.watcher.off('add', onChange)
      server.watcher.off('unlink', onChange)
      for (const scheduler of schedulers.values()) scheduler.dispose()
    }
    server.httpServer?.once('close', cleanup)
  }

  return {
    name: NAME,
    enforce: 'pre',
    sharedDuringBuild: true,
    perEnvironmentStartEndDuringDev: true,

    config(userConfig) {
      const root = userConfig.root ? path.resolve(userConfig.root) : process.cwd()
      try {
        getProject(root)
      } catch (error) {
        throw error
      }
      moonRootForConfigAllow = project.moduleRoots()[0]
      const allow = userConfig.server?.fs?.allow ?? []
      const extra = [...project.moduleRoots()]
      if (options.targetDir) extra.push(options.targetDir)
      const merged = [...new Set([...allow, ...extra])]

      if (options.wasm.loadMode === 'tla') {
        const target = userConfig.build?.target
        if (typeof target === 'string') {
          const low = ['es2015', 'es2016', 'es2017', 'es2018', 'es2019', 'es2020', 'es2021']
          if (low.includes(target.toLowerCase())) {
            log.warn(
              `build.target=${target} 不支持顶层 await，wasm 的 TLA 加载入口会失败；请改为 es2022/esnext，或设置 wasm.loadMode: "manual"`,
            )
          }
        }
      }
      return { server: { fs: { allow: merged } } }
    },

    configResolved(resolved) {
      config = resolved
      log = createLogger(options.logLevel, resolved.logger)
      getProject(resolved.root)
      if (!moonRootForConfigAllow) moonRootForConfigAllow = project.moduleRoots()[0]

      cli = new MoonCLI({
        moonBin: options.moonBin,
        extraArgs: options.extraArgs,
        timeout: options.timeout,
        debug: (message) => log.debug(message),
      })

      for (const legacy of project.legacyPackages) {
        const backend = resolveBackend('client', legacy.module, legacy.pkgPath)
        validateOnce(legacy.module, legacy.pkgPath, backend)
      }

      if (typeBackend() === 'wasm-gc') writeTypes()
      warnEmptyExports()
      checkTsconfigInclude()

      const firstRoot = project.moduleRoots()[0] ?? resolved.root
      void cli.version(firstRoot).then((version) => {
        if (MoonCLI.isOlderVersion(version)) {
          log.warn(
            `moon 版本 ${version} 低于期望的 0.1.20261126，--output-json 的 artifact 事件可能不可用`,
          )
        }
      })
    },

    configureServer(server) {
      devServer = server
      server.middlewares.use('/__moonc', createMiddleware())
      if (options.watch !== false) attachWatcher(server)

      // 首次构建不阻塞 server 启动；buildStart 会 await 同一个 in-flight Promise
      void ensureLegacyPackages('client')
        .then((results) => {
          const failed = results.filter((result) => !result.ok)
          if (failed.length > 0) {
            log.error(formatDiagnostics(failed.flatMap((result) => result.diagnostics), moduleBaseDirs()))
          }
          writeTypes()
        })
        .catch((error: unknown) => {
          log.error(error instanceof Error ? error.message : String(error))
        })
    },

    async buildStart() {
      const envName = envNameOf(this.environment)
      const results = await ensureLegacyPackages(envName)
      const failed = results.filter((result) => !result.ok)
      if (failed.length > 0) {
        this.error(formatDiagnostics(failed.flatMap((result) => result.diagnostics), moduleBaseDirs()))
      }
      const missing = project.legacyPackages.filter((legacy) => {
        const backend = resolveBackend(envName, legacy.module, legacy.pkgPath)
        return !schedulers.get(legacy.module.name)?.getArtifact(legacy.pkgPath, backend)
      })
      if (missing.length > 0) {
        this.error(
          `moon build 成功但没有产物：${missing
            .map((legacy) => `${legacy.module.name}/${legacy.pkgPath}`)
            .join(', ')}；请确认包为 pkgtype(kind: "foreign_library") 且导出函数带 #export_name`,
        )
      }
      writeTypes()
    },

    async resolveId(id, _importer, resolveOptions) {
      if (id.startsWith('\0')) return null
      const envName = envNameOf(this.environment) || (resolveOptions?.ssr ? 'ssr' : 'client')

      if (id.startsWith('virtual:')) {
        const { bare, query } = splitSpecifier(id)
        if (bare === 'virtual:moonbit/env') return internalEnvId()

        const artifact = parseArtifactPublicId(bare)
        if (artifact) {
          const module = project.getModule(artifact.moduleName)
          if (!module) throw mooncError(`未知的 MoonBit 模块 "${artifact.moduleName}"`)
          const result = await ensurePackage(envName, module, artifact.pkgPath)
          if (!result.ok) {
            throw mooncError(formatDiagnostics(result.diagnostics, moduleBaseDirs()))
          }
          const backend = resolveBackend(envName, module, artifact.pkgPath)
          const record = schedulerFor(module).getArtifact(artifact.pkgPath, backend)
          if (!record) {
            throw mooncError(
              `未找到包 "${artifact.moduleName}/${artifact.pkgPath}" 的 ${backend} 产物`,
            )
          }
          return normalizePath(record.path)
        }

        if (!bare.startsWith(PUBLIC_API_PREFIX)) return null
        const rest = bare.slice(PUBLIC_API_PREFIX.length)
        const resolved = project.resolveVirtual(rest)
        return packageInternalId(resolved.module, resolved.pkgPath, query)
      }

      const resolved = project.resolveImport(id)
      if (!resolved) return null
      return packageInternalId(resolved.module, resolved.pkgPath, splitSpecifier(id).query)
    },

    async load(id) {
      const parsed = parseInternalId(id)
      if (!parsed) return null
      const envName = envNameOf(this.environment)

      if (parsed.kind === 'env') {
        const hashes: Record<string, string> = {}
        const packages: string[] = []
        for (const entry of project.allPackages()) {
          const specifier = `${entry.module.name}/${entry.pkgPath}`
          packages.push(specifier)
          const backend = resolveBackend(envName, entry.module, entry.pkgPath)
          hashes[specifier] =
            schedulers.get(entry.module.name)?.getHash(entry.pkgPath, backend) ?? ''
        }
        return renderEnvModule({
          backend: resolveBackend(envName, project.modules[0], ''),
          profile: profileFor(),
          packages,
          hashes,
        })
      }

      const module = parsed.moduleName ? project.getModule(parsed.moduleName) : undefined
      const pkgPath = parsed.pkgPath
      if (!module || !pkgPath) return null

      const result = await ensurePackage(envName, module, pkgPath)
      if (!result.ok) {
        throw mooncError(formatDiagnostics(result.diagnostics, moduleBaseDirs()))
      }
      writeTypes()
      const backend = resolveBackend(envName, module, pkgPath)
      const scheduler = schedulerFor(module)
      const artifact = scheduler.getArtifact(pkgPath, backend)
      if (!artifact) {
        throw mooncError(
          `未找到包 "${module.name}/${pkgPath}" 的 ${backend} 产物；请确认 moon build 成功且包为 pkgtype(kind: "foreign_library")`,
        )
      }

      if (config.command === 'serve') {
        const environment = this.environment as unknown as { addSafeModule?: (id: string) => void }
        environment.addSafeModule?.(normalizePath(artifact.path))
      }

      let cache = emitCaches.get(envName)
      if (!cache) {
        cache = new Map()
        emitCaches.set(envName, cache)
      }

      const ctx = {
        command: config.command === 'build' ? ('build' as const) : ('serve' as const),
        envName,
        base: config.base,
        options,
        moduleName: module.name,
        meta: module.workspace.packageMeta(pkgPath),
        artifact,
        api: analyzePackage(module.workspace.packageMeta(pkgPath)),
        hash: scheduler.getHash(pkgPath, backend) ?? '0',
        emitCache: cache,
        emitFile: (file: { type: 'asset'; name: string; source: Uint8Array }): string =>
          this.emitFile(file),
      }

      switch (parsed.kind) {
        case 'api':
          return renderApiModule(ctx)
        case 'url':
          return renderUrlModule(ctx)
        case 'raw':
          return renderRawModule(ctx)
      }
      return null
    },

    async hotUpdate(context) {
      if (!project.isMoonSource(context.file)) return
      const module = project.findModuleForFile(context.file)
      if (!module || !module.workspace.isWatchedFile(context.file)) return []
      hotUpdateModules.add(module.name)
      try {
        await schedulerFor(module).rebuildAll()
      } catch (error) {
        log.error(
          `MoonBit 重编译失败：${error instanceof Error ? error.message : String(error)}`,
        )
        return []
      } finally {
        hotUpdateModules.delete(module.name)
      }
      const changed = lastChangedPackages.get(module.name) ?? []
      if (changed.length === 0) return []
      const updated = invalidatePackageModules(changed, this.environment)
      if (updated.length === 0) return []
      log.info(`MoonBit 热更新：${changed.join(', ')}`)
      return updated
    },

    generateBundle(_outputOptions, bundle) {
      const envName = envNameOf(this.environment)
      const packages = project.allPackages().map((entry) => {
        const backend = resolveBackend(envName, entry.module, entry.pkgPath)
        const scheduler = schedulers.get(entry.module.name)
        const artifact = scheduler?.getArtifact(entry.pkgPath, backend)
        return {
          path: `${entry.module.name}/${entry.pkgPath}`,
          backend,
          hash: scheduler?.getHash(entry.pkgPath, backend) ?? null,
          artifact: artifact ? normalizePath(path.relative(entry.module.root, artifact.path)) : null,
        }
      })
      const manifest = {
        name: NAME,
        generatedAt: new Date().toISOString(),
        backend: resolveBackend(envName, project.modules[0], ''),
        profile: profileFor(),
        packages,
      }
      ;(this as unknown as { emitFile: (file: Record<string, unknown>) => string }).emitFile({
        type: 'asset',
        fileName: 'moonc-manifest.json',
        name: 'moonc-manifest.json',
        source: `${JSON.stringify(manifest, null, 2)}\n`,
      })

      const entries = Object.values(bundle)
        .filter((file) => file.type === 'asset')
        .map((file) => {
          const size =
            typeof file.source === 'string'
              ? Buffer.byteLength(file.source)
              : file.source.byteLength
          return `${file.fileName} (${size} B)`
        })
      if (entries.length > 0) log.info(`构建产物：${entries.join(', ')}`)
    },
  }
}
