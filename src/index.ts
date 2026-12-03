import fs from 'node:fs'
import path from 'node:path'
import type { EnvironmentModuleNode, Plugin, ResolvedConfig, ViteDevServer } from 'vite'
import {
  moonbitError,
  normalizeOptions,
  type MoonBitBackend,
  type MoonBitOptions,
  type MoonBitProfile,
} from './options.js'
import { isInside, normalizePath } from './workspace.js'
import { MoonCLI, type MoonBuildResult } from './moon-cli.js'
import { BuildScheduler } from './scheduler.js'
import { createLogger, formatBuildFailure, type MoonBitLogger } from './logger.js'
import { analyzePackage, emitDts, packageSpecifier, writeDts, type DtsEntry } from './dts.js'
import { MoonProject, splitSpecifier, type MoonModule } from './project.js'
import {
  INTERNAL_PREFIX,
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
  MoonBitBackend,
  MoonBitOptions,
  MoonBitProfile,
  MoonBitWasmOptions,
} from './options.js'

const NAME = 'vite-plugin-moonbit'

export default function moonbit(rawOptions?: MoonBitOptions): Plugin {
  const options = normalizeOptions(rawOptions)

  let config: ResolvedConfig
  let project: MoonProject
  let cli: MoonCLI
  let log: MoonBitLogger = createLogger('info')
  let devServer: ViteDevServer | undefined
  let warnedSharedDeclarations = false

  /** build unit root → scheduler (one shared _build per workspace) */
  const schedulers = new Map<string, BuildScheduler>()
  /** One emitFile cache per environment, so the same wasm is not emitted twice */
  const emitCaches = new Map<string, Map<string, string>>()
  /** Packages already validated, to avoid repeated warnings */
  const validated = new Set<string>()
  /** Modules currently inside hotUpdate: hotUpdate returns the affected modules, so a full page reload is skipped */
  const hotUpdateModules = new Set<string>()
  /** Concurrent hotUpdate calls for the same module share a single rebuild, so a later empty build cannot overwrite the change result */
  const hotUpdateTasks = new Map<string, Promise<string[]>>()

  const profileFor = (): MoonBitProfile =>
    config.command === 'build' ? options.profile.build : options.profile.dev

  function schedulerFor(module: MoonModule): BuildScheduler {
    let scheduler = schedulers.get(module.unit.root)
    if (scheduler) return scheduler
    scheduler = new BuildScheduler({ cli, unit: module.unit, options, log })
    scheduler.onBuild = (_result, info) => {
      if (
        config.command === 'serve' &&
        devServer &&
        info.changed &&
        !hotUpdateModules.has(module.name)
      ) {
        log.info(
          `MoonBit rebuild finished (${info.backend}/${info.profile}, ${info.durationMs}ms), reloading page`,
        )
        invalidateMoonModules()
      }
      writeTypes()
    }
    scheduler.onError = (result) => {
      log.error(formatBuildFailure(result, [module.root, config.root]))
      if (devServer) sendErrorOverlay(result)
    }
    schedulers.set(module.unit.root, scheduler)
    return scheduler
  }

  function resolveBackend(envName: string): MoonBitBackend {
    if (options.backend === 'auto') return envName === 'ssr' ? 'js' : 'wasm-gc'
    if (envName === 'ssr') {
      if (options.ssr === 'error' && options.backend === 'wasm-gc') {
        throw moonbitError(
          'The wasm-gc backend cannot be used in SSR environments (Node does not support js-string builtins); set ssr: "js" or backend: "auto"',
        )
      }
      return options.ssr === 'wasm-gc' ? 'wasm-gc' : 'js'
    }
    return options.backend
  }

  function envNameOf(ctxEnvironment?: { name?: string }): string {
    return ctxEnvironment?.name ?? 'client'
  }

  function validateOnce(module: MoonModule, pkgPath: string, backend: MoonBitBackend): void {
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
    const backend = resolveBackend(envName)
    validateOnce(module, pkgPath, backend)
    return schedulerFor(module).ensure(module, backend, profileFor(), [pkgPath])
  }

  function typesOutFile(): string {
    if (options.types === false) return ''
    return options.types.outFile
      ? path.resolve(config.root, options.types.outFile)
      : path.join(config.root, 'moonbit-env.d.ts')
  }

  function typeBackend(): MoonBitBackend {
    return resolveBackend('client')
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
          const artifact = schedulers
            .get(entry.module.unit.root)
            ?.getArtifact(entry.module.name, entry.pkgPath, 'js')
          const dtsFile = artifact ? artifact.path.replace(/\.js$/, '.d.ts') : ''
          const moonbitFile = dtsFile ? path.join(path.dirname(dtsFile), 'moonbit.d.ts') : ''
          if (!dtsFile || !fs.existsSync(dtsFile) || !fs.existsSync(moonbitFile)) {
            skipped += 1
            continue
          }
          const declarations = fs.readFileSync(moonbitFile, 'utf8')
          if (moonbitDeclarations === undefined) {
            moonbitDeclarations = declarations
          } else if (moonbitDeclarations !== declarations && !warnedSharedDeclarations) {
            warnedSharedDeclarations = true
            log.warn(
              'Multiple modules produced different moonbit.d.ts runtime declarations; using the first one. Align moon versions if imports fail.',
            )
          }
          entries.push({
            kind: 'js',
            moduleName: entry.module.name,
            pkgPath: entry.pkgPath,
            declarations: fs.readFileSync(dtsFile, 'utf8'),
          })
          continue
        }
        entries.push({
          kind: 'wasm-gc',
          moduleName: entry.module.name,
          pkgPath: entry.pkgPath,
          api: analyzePackage(entry.module.workspace.packageMeta(entry.pkgPath)),
        })
      }
    } catch (error) {
      log.warn(
        `Failed to generate type declarations: ${error instanceof Error ? error.message : String(error)}`,
      )
      return
    }
    if (entries.length === 0) {
      log.debug(`Skipping type declarations: ${skipped} package(s) have no js output yet`)
      return
    }
    if (skipped > 0) log.debug(`Skipped type declarations for ${skipped} unbuilt package(s)`)
    const outFile = typesOutFile()
    if (writeDts(outFile, emitDts(entries, moonbitDeclarations))) {
      const shown = isInside(outFile, config.root)
        ? normalizePath(path.relative(config.root, outFile))
        : normalizePath(outFile)
      log.info(`Type declarations generated: ${shown}`)
    }
  }

  function warnEmptyExports(): void {
    for (const entry of project.allPackages()) {
      const api = analyzePackage(entry.module.workspace.packageMeta(entry.pkgPath))
      if (api.exports.length === 0) {
        log.warn(
          `Package "${packageSpecifier(entry.module.name, entry.pkgPath)}" has no #export_name exports; add #export_name("name") to the functions you want to expose to JS`,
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

  function hashSnapshot(): Map<string, string> {
    const snapshot = new Map<string, string>()
    for (const entry of project.allPackages()) {
      const scheduler = schedulers.get(entry.module.unit.root)
      if (!scheduler) continue
      for (const backend of ['js', 'wasm-gc'] as const) {
        const hash = scheduler.getHash(entry.module.name, entry.pkgPath, backend)
        if (hash) snapshot.set(`${entry.module.name}|${entry.pkgPath}|${backend}`, hash)
      }
    }
    return snapshot
  }

  function changedPackagesSince(before: Map<string, string>, moduleName: string): string[] {
    const changed = new Set<string>()
    for (const [key, hash] of hashSnapshot()) {
      const [name, pkgPath] = key.split('|')
      if (name === moduleName && before.get(key) !== hash) changed.add(pkgPath)
    }
    return [...changed]
  }

  /** Concurrent hotUpdate calls for the same module share a single rebuild; returns the packages whose content changed. */
  function rebuildForHotUpdate(module: MoonModule): Promise<string[]> {
    const running = hotUpdateTasks.get(module.name)
    if (running) return running
    const task = (async () => {
      const before = hashSnapshot()
      await schedulerFor(module).rebuildAll()
      return changedPackagesSince(before, module.name)
    })()
    hotUpdateTasks.set(module.name, task)
    void task.finally(() => {
      if (hotUpdateTasks.get(module.name) === task) hotUpdateTasks.delete(module.name)
    })
    return task
  }

  /**
   * Invalidate the virtual modules of the given packages plus the built artifacts they re-export.
   * The artifact nodes must be part of the returned list: Vite stamps them with the HMR timestamp,
   * and the virtual api module is re-transformed with a `?t=` query on its artifact import. Without
   * that, the browser keeps the stale artifact module (its URL is unchanged) and the edit is invisible.
   */
  function invalidatePackageModules(
    moduleName: string,
    pkgPaths: string[],
    environment: { name?: string; moduleGraph: unknown },
  ): EnvironmentModuleNode[] {
    const graph = environment.moduleGraph as {
      idToModuleMap?: Map<string, { id?: string | null }>
      invalidateModule?: (mod: unknown) => void
    }
    if (!graph?.idToModuleMap || !graph.invalidateModule) return []
    const backend = resolveBackend(envNameOf(environment))
    const module = project.getModule(moduleName)
    const scheduler = module ? schedulers.get(module.unit.root) : undefined
    const wanted = new Set(pkgPaths)
    const artifacts = new Set<string>()
    for (const pkgPath of pkgPaths) {
      const artifact = scheduler?.getArtifact(moduleName, pkgPath, backend)
      if (artifact) artifacts.add(normalizePath(artifact.path))
    }
    const updated: EnvironmentModuleNode[] = []
    for (const mod of graph.idToModuleMap.values()) {
      const id = typeof mod.id === 'string' ? mod.id : ''
      if (!id) continue
      const isArtifact = artifacts.has(normalizePath(id))
      const parsed = isArtifact ? null : parseInternalId(id)
      const isInternal =
        parsed &&
        (parsed.kind === 'env' ||
          (parsed.pkgPath !== undefined && wanted.has(parsed.pkgPath)))
      if (!isArtifact && !isInternal) continue
      graph.invalidateModule(mod)
      updated.push(mod as EnvironmentModuleNode)
    }
    return updated
  }

  function sendErrorOverlay(result: MoonBuildResult): void {
    const message = formatBuildFailure(result, moduleBaseDirs())
    const err = { message, stack: '', plugin: NAME }
    devServer?.environments.client?.hot?.send?.({ type: 'error', err })
  }

  function moduleBaseDirs(): string[] {
    return [...new Set([...project.unitRoots(), ...project.moduleRoots(), config.root])]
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
        `${outName} is not included in tsconfig "include"; TypeScript will not see the MoonBit type declarations`,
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
    throw moonbitError(
      `Unsupported query "?${query}" (package "${packageSpecifier(module.name, pkgPath)}", only ?url / ?raw are supported)`,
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
      const normalized = pathname.replace(/^\/__moonbit/, '') || '/'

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
      const scheduler = module ? schedulers.get(module.unit.root) : undefined
      // Only allow access to registered artifacts; arbitrary paths are rejected (§7.6)
      const artifact = scheduler?.getArtifact(moduleName, pkgPath, 'wasm-gc')
      if (!artifact) {
        res.statusCode = 404
        res.end(`[vite-plugin-moonbit] Unregistered wasm artifact: ${packageSpecifier(moduleName, pkgPath)}`)
        return
      }
      const hash = scheduler?.getHash(moduleName, pkgPath, 'wasm-gc') ?? '0'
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
    for (const root of new Set([...project.unitRoots(), ...project.moduleRoots()])) {
      server.watcher.add(root)
    }
    const onChange = (file: string) => {
      // Changes inside the Vite root are handled by hotUpdate; here we only cover local dependency modules outside the root
      if (isInside(file, config.root)) return
      const module = project.findModuleForFile(file)
      if (!module || !module.workspace.isWatchedFile(file)) return
      log.debug(`MoonBit change detected: ${normalizePath(file)}`)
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
      getProject(root)
      const allow = userConfig.server?.fs?.allow ?? []
      const extra = [...new Set([...project.unitRoots(), ...project.moduleRoots()])]
      if (options.targetDir) extra.push(options.targetDir)
      const merged = [...new Set([...allow, ...extra])]

      if (options.wasm.loadMode === 'tla') {
        const target = userConfig.build?.target
        if (typeof target === 'string') {
          const low = ['es2015', 'es2016', 'es2017', 'es2018', 'es2019', 'es2020', 'es2021']
          if (low.includes(target.toLowerCase())) {
            log.warn(
              `build.target=${target} does not support top-level await, so the wasm TLA entry will fail; use es2022/esnext or set wasm.loadMode: "manual"`,
            )
          }
        }
      }
      // moon installs dependencies by extracting into `.mooncakes/.source-*` and then renaming that
      // directory into place. On Windows that rename fails with ERROR_ACCESS_DENIED ("os error 5")
      // while any handle inside the staging tree is open — including the fs.watch handles that
      // chokidar (Vite's file watcher) attaches to the subdirectories that appear during extraction.
      // `.mooncakes` and `_build` are generated and never served, so keep Vite from watching them.
      return {
        server: {
          fs: { allow: merged },
          watch: { ignored: ['**/.mooncakes/**', '**/_build/**'] },
        },
      }
    },

    configResolved(resolved) {
      config = resolved
      log = createLogger(options.logLevel, resolved.logger)
      getProject(resolved.root)
      for (const warning of project.warnings) log.warn(warning)

      cli = new MoonCLI({
        moonBin: options.moonBin,
        extraArgs: options.extraArgs,
        timeout: options.timeout,
        debug: (message) => log.debug(message),
        warn: (message) => log.warn(message),
      })

      if (typeBackend() === 'wasm-gc') writeTypes()
      warnEmptyExports()
      checkTsconfigInclude()

      const firstRoot = project.unitRoots()[0] ?? project.moduleRoots()[0] ?? resolved.root
      void cli.version(firstRoot).then((version) => {
        if (MoonCLI.isOlderVersion(version)) {
          log.warn(
            `moon version ${version} is older than the expected 0.1.20261126; --output-json artifact events may be unavailable`,
          )
        }
      })
    },

    configureServer(server) {
      devServer = server
      server.middlewares.use('/__moonbit', createMiddleware())
      if (options.watch !== false) attachWatcher(server)
    },

    async resolveId(id, _importer, resolveOptions) {
      if (id.startsWith('\0')) return null
      const envName = envNameOf(this.environment) || (resolveOptions?.ssr ? 'ssr' : 'client')

      if (id.startsWith('virtual:')) {
        const bare = splitSpecifier(id).bare
        if (bare === 'virtual:moonbit/env') return internalEnvId()

        const artifact = parseArtifactPublicId(bare)
        if (artifact) {
          const module = project.getModule(artifact.moduleName)
          if (!module) throw moonbitError(`Unknown MoonBit module "${artifact.moduleName}"`)
          const result = await ensurePackage(envName, module, artifact.pkgPath)
          if (!result.ok) {
            throw moonbitError(formatBuildFailure(result, moduleBaseDirs()))
          }
          const backend = resolveBackend(envName)
          const record = schedulerFor(module).getArtifact(module.name, artifact.pkgPath, backend)
          if (!record) {
            throw moonbitError(
              `No ${backend} artifact found for package "${packageSpecifier(artifact.moduleName, artifact.pkgPath)}"`,
            )
          }
          return normalizePath(record.path)
        }
        return null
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
          const specifier = packageSpecifier(entry.module.name, entry.pkgPath)
          packages.push(specifier)
          const backend = resolveBackend(envName)
          hashes[specifier] =
            schedulers.get(entry.module.unit.root)?.getHash(entry.module.name, entry.pkgPath, backend) ?? ''
        }
        return renderEnvModule({
          backend: resolveBackend(envName),
          profile: profileFor(),
          packages,
          hashes,
        })
      }

      const module = parsed.moduleName ? project.getModule(parsed.moduleName) : undefined
      const pkgPath = parsed.pkgPath
      if (!module || pkgPath === undefined) return null

      const result = await ensurePackage(envName, module, pkgPath)
      if (!result.ok) {
        throw moonbitError(formatBuildFailure(result, moduleBaseDirs()))
      }
      writeTypes()
      const backend = resolveBackend(envName)
      const scheduler = schedulerFor(module)
      const artifact = scheduler.getArtifact(module.name, pkgPath, backend)
      if (!artifact) {
        throw moonbitError(
          `No ${backend} artifact found for package "${packageSpecifier(module.name, pkgPath)}"; make sure moon build succeeds and the package uses pkgtype(kind: "foreign_library")`,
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
        hash: scheduler.getHash(module.name, pkgPath, backend) ?? '0',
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
      let changed: string[]
      try {
        changed = await rebuildForHotUpdate(module)
      } catch (error) {
        log.error(
          `MoonBit rebuild failed: ${error instanceof Error ? error.message : String(error)}`,
        )
        return []
      } finally {
        hotUpdateModules.delete(module.name)
      }
      if (changed.length === 0) return []
      const updated = invalidatePackageModules(module.name, changed, this.environment)
      if (updated.length === 0) return []
      log.info(`MoonBit hot update: ${changed.join(', ')}`)
      return updated
    },

    generateBundle(_outputOptions, bundle) {
      const envName = envNameOf(this.environment)
      const packages = project.allPackages().map((entry) => {
        const backend = resolveBackend(envName)
        const scheduler = schedulers.get(entry.module.unit.root)
        const artifact = scheduler?.getArtifact(entry.module.name, entry.pkgPath, backend)
        return {
          path: packageSpecifier(entry.module.name, entry.pkgPath),
          backend,
          hash: scheduler?.getHash(entry.module.name, entry.pkgPath, backend) ?? null,
          artifact: artifact ? normalizePath(path.relative(entry.module.root, artifact.path)) : null,
        }
      })
      const manifest = {
        name: NAME,
        generatedAt: new Date().toISOString(),
        backend: resolveBackend(envName),
        profile: profileFor(),
        packages,
      }
      ;(this as unknown as { emitFile: (file: Record<string, unknown>) => string }).emitFile({
        type: 'asset',
        fileName: 'moonbit-manifest.json',
        name: 'moonbit-manifest.json',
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
      if (entries.length > 0) log.info(`Build artifacts: ${entries.join(', ')}`)
    },
  }
}
