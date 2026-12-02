import fs from 'node:fs'
import path from 'node:path'
import { moonbitError, type NormalizedOptions } from './options.js'
import { MoonWorkspace, findMoonRoot, isInside, normalizePath } from './workspace.js'

/** 一个已解析的 MoonBit 模块（moon.mod 所在目录）。 */
export interface MoonModule {
  /** moon.mod 中的 name，如 "itang/vite-moonbit" */
  name: string
  /** 模块根绝对路径 */
  root: string
  workspace: MoonWorkspace
  /** 来源说明，用于日志与报错 */
  source: string
}

export interface ResolvedMoonPackage {
  module: MoonModule
  /** 相对源码根的包路径 */
  pkgPath: string
  /** 业务代码里实际书写的 import 说明符（不含 query） */
  specifier: string
}

export interface TypePackage {
  module: MoonModule
  pkgPath: string
}

export interface MoonProjectInit {
  /** Vite root，用于解析 package.json 与相对路径 */
  root: string
  options: NormalizedOptions
}

/** 拆分 import 说明符的 query/hash（如 `?url`）。 */
export function splitSpecifier(id: string): { bare: string; query: string } {
  const index = id.search(/[?#]/)
  if (index < 0) return { bare: id, query: '' }
  return { bare: id.slice(0, index), query: id.slice(index + 1) }
}

function readMoonbitDependencies(root: string): Map<string, string> {
  const file = path.join(root, 'package.json')
  if (!fs.existsSync(file)) return new Map()
  let pkg: unknown
  try {
    pkg = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    throw moonbitError(
      `Failed to parse ${normalizePath(file)}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const deps = (pkg as { moonbit?: { dependencies?: unknown } })?.moonbit?.dependencies
  if (deps === undefined) return new Map()
  if (!deps || typeof deps !== 'object' || Array.isArray(deps)) {
    throw moonbitError('package.json "moonbit.dependencies" must be an object of the form { "<module>": "<spec>" }')
  }
  return new Map(Object.entries(deps as Record<string, string>))
}

/** 仅支持本地模块：local:<path> / file:<path> / link:<path> / 相对路径。 */
function resolveLocalSpec(spec: string): string | null {
  for (const prefix of ['local:', 'file:', 'link:']) {
    if (spec.startsWith(prefix)) return spec.slice(prefix.length)
  }
  if (spec.startsWith('.') || path.isAbsolute(spec)) return spec
  return null
}

/**
 * MoonProject：读取 package.json 的 moonbit.dependencies（仅本地模块），
 * 把本地 MoonBit 模块注册进来，并把裸 import 解析为 <module>/<pkg>。
 */
export class MoonProject {
  readonly viteRoot: string
  readonly options: NormalizedOptions
  readonly modules: MoonModule[] = []
  private readonly byName = new Map<string, MoonModule>()

  constructor(init: MoonProjectInit) {
    this.viteRoot = path.resolve(init.root)
    this.options = init.options

    for (const [name, spec] of readMoonbitDependencies(this.viteRoot)) {
      if (typeof spec !== 'string') {
        throw moonbitError(`package.json moonbit.dependencies["${name}"] must be a string`)
      }
      const local = resolveLocalSpec(spec)
      if (local === null) {
        throw moonbitError(
          `moonbit.dependencies["${name}"] = "${spec}" only supports local paths (local:<path> / file:<path> / relative path). ` +
            'Declare mooncakes dependencies in moon.mod and expose them to JS through a foreign_library wrapper package',
        )
      }
      const depRoot = path.isAbsolute(local) ? local : path.resolve(this.viteRoot, local)
      if (!fs.existsSync(depRoot)) {
        throw moonbitError(`moonbit.dependencies["${name}"] points to a path that does not exist: ${normalizePath(depRoot)}`)
      }
      this.register(name, depRoot, `package.json moonbit.dependencies["${name}"] = "${spec}"`)
    }

    if (this.modules.length === 0) {
      const start = this.options.projectRoot
        ? path.resolve(this.viteRoot, this.options.projectRoot)
        : this.viteRoot
      const workspace = new MoonWorkspace({ root: this.viteRoot, moonRoot: findMoonRoot(start) })
      this.register(
        workspace.moduleName,
        workspace.moonRoot,
        this.options.projectRoot ? 'options.projectRoot' : 'automatic moon.mod discovery',
      )
    }
  }

  getModule(name: string): MoonModule | undefined {
    return this.byName.get(name)
  }

  /** 最长模块名前缀匹配裸 import。 */
  resolveImport(id: string): ResolvedMoonPackage | null {
    const { bare } = splitSpecifier(id)
    const modules = [...this.modules].sort((a, b) => b.name.length - a.name.length)
    for (const module of modules) {
      if (bare === module.name) {
        throw moonbitError(
          `Import a concrete package under module "${module.name}", e.g. "${module.name}/<pkg>"`,
        )
      }
      if (!bare.startsWith(`${module.name}/`)) continue
      const pkgPath = bare.slice(module.name.length + 1).replace(/\/+$/, '')
      if (!pkgPath) {
        throw moonbitError(
          `Import a concrete package under module "${module.name}", e.g. "${module.name}/<pkg>"`,
        )
      }
      this.assertPackage(module, pkgPath)
      return { module, pkgPath, specifier: bare }
    }
    return null
  }

  /** 运行期 import 过的包（用于 env 模块与状态展示）。 */
  allPackages(): TypePackage[] {
    const result: TypePackage[] = []
    const seen = new Set<string>()
    const add = (module: MoonModule, pkgPath: string) => {
      const key = `${module.name}/${pkgPath}`
      if (seen.has(key)) return
      seen.add(key)
      result.push({ module, pkgPath })
    }
    for (const module of this.modules) {
      for (const meta of module.workspace.listPackages()) {
        if (meta.kind !== 'foreign_library') continue
        add(module, meta.path)
      }
    }
    return result
  }

  findModuleForFile(file: string): MoonModule | undefined {
    const abs = path.resolve(file)
    return [...this.modules]
      .sort((a, b) => b.root.length - a.root.length)
      .find((module) => isInside(abs, module.root))
  }

  isMoonSource(file: string): boolean {
    return this.findModuleForFile(file)?.workspace.isMoonSource(file) ?? false
  }

  isWatchedFile(file: string): boolean {
    return this.findModuleForFile(file)?.workspace.isWatchedFile(file) ?? false
  }

  moduleRoots(): string[] {
    return this.modules.map((module) => module.root)
  }

  private register(name: string, root: string, source: string): MoonModule {
    const existing = this.byName.get(name)
    if (existing) {
      if (path.resolve(existing.root) !== path.resolve(root)) {
        throw moonbitError(
          `MoonBit module "${name}" is declared in two different directories: ${normalizePath(existing.root)} and ${normalizePath(root)}`,
        )
      }
      return existing
    }
    const workspace = new MoonWorkspace({ root: this.viteRoot, moonRoot: root })
    if (workspace.moduleName !== name) {
      throw moonbitError(
        `${source} declares the name "${name}", but the matching moon.mod has name "${workspace.moduleName}"; they must be identical`,
      )
    }
    const module: MoonModule = {
      name,
      root: workspace.moonRoot,
      workspace,
      source,
    }
    this.modules.push(module)
    this.byName.set(name, module)
    return module
  }

  private assertPackage(module: MoonModule, pkgPath: string): void {
    try {
      module.workspace.packageMeta(pkgPath)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw moonbitError(`Package "${pkgPath}" not found in module "${module.name}": ${message}`)
    }
  }
}
