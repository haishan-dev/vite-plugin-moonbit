import fs from 'node:fs'
import path from 'node:path'
import { mooncError, type NormalizedOptions } from './options.js'
import { MoonWorkspace, findMoonRoot, isInside, normalizePath } from './workspace.js'

/** 一个已解析的 MoonBit 模块（moon.mod 所在目录）。 */
export interface MoonModule {
  /** moon.mod 中的 name，如 "itang/vite-moonc" */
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
  /** 旧 API 下的包路径（仅主模块 legacy packages 有值） */
  legacyPkgPath?: string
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
    throw mooncError(
      `无法解析 ${normalizePath(file)}：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const deps = (pkg as { moonbit?: { dependencies?: unknown } })?.moonbit?.dependencies
  if (deps === undefined) return new Map()
  if (!deps || typeof deps !== 'object' || Array.isArray(deps)) {
    throw mooncError('package.json 的 moonbit.dependencies 必须是 { "<module>": "<spec>" } 对象')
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
  /** 旧 API（options.packages）所属的模块 */
  readonly primary?: MoonModule
  readonly legacyPackages: { module: MoonModule; pkgPath: string }[] = []
  private readonly byName = new Map<string, MoonModule>()

  constructor(init: MoonProjectInit) {
    this.viteRoot = path.resolve(init.root)
    this.options = init.options

    for (const [name, spec] of readMoonbitDependencies(this.viteRoot)) {
      if (typeof spec !== 'string') {
        throw mooncError(`package.json 的 moonbit.dependencies["${name}"] 必须是字符串`)
      }
      const local = resolveLocalSpec(spec)
      if (local === null) {
        throw mooncError(
          `moonbit.dependencies["${name}"] = "${spec}" 仅支持本地路径（local:<path> / file:<path> / 相对路径）。` +
            'mooncakes 依赖请在 moon.mod 中声明，并用 foreign_library 包装包暴露给 JS',
        )
      }
      const depRoot = path.isAbsolute(local) ? local : path.resolve(this.viteRoot, local)
      if (!fs.existsSync(depRoot)) {
        throw mooncError(`moonbit.dependencies["${name}"] 指向的路径不存在：${normalizePath(depRoot)}`)
      }
      this.register(name, depRoot, `package.json moonbit.dependencies["${name}"] = "${spec}"`)
    }

    if (this.options.packages.length > 0) {
      const primary = this.registerPrimary()
      for (const spec of this.options.packages) {
        this.legacyPackages.push({ module: primary, pkgPath: spec.path })
      }
    }

    if (this.modules.length === 0) {
      throw mooncError(
        '未找到 MoonBit 模块：请在 package.json 声明 moonbit.dependencies（如 "itang/vite-moonc": "local:../moonbit"），或设置 options.projectRoot + options.packages',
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
        throw mooncError(
          `请导入模块 "${module.name}" 下的具体包，例如 "${module.name}/<pkg>"`,
        )
      }
      if (!bare.startsWith(`${module.name}/`)) continue
      const pkgPath = bare.slice(module.name.length + 1).replace(/\/+$/, '')
      if (!pkgPath) {
        throw mooncError(
          `请导入模块 "${module.name}" 下的具体包，例如 "${module.name}/<pkg>"`,
        )
      }
      this.assertPackage(module, pkgPath)
      return { module, pkgPath, specifier: bare }
    }
    return null
  }

  /** 兼容旧写法 `virtual:moonbit/<pkg>` 与 `virtual:moonbit/<module>/<pkg>`。 */
  resolveVirtual(rest: string): ResolvedMoonPackage {
    const byImport = this.resolveImportIfKnown(rest)
    if (byImport) return byImport
    if (!this.primary) {
      throw mooncError(
        `无法解析 "${rest}"：未能匹配任何模块。请在 import 中使用 "<module>/<pkg>" 形式`,
      )
    }
    const pkgPath = rest.replace(/\/+$/, '')
    this.assertPackage(this.primary, pkgPath)
    return { module: this.primary, pkgPath, specifier: `${this.primary.name}/${pkgPath}` }
  }

  private resolveImportIfKnown(id: string): ResolvedMoonPackage | null {
    try {
      return this.resolveImport(id)
    } catch {
      return null
    }
  }

  /** 运行期 import 过的包（用于 env 模块与状态展示）。 */
  allPackages(): TypePackage[] {
    const result: TypePackage[] = []
    const seen = new Set<string>()
    const add = (module: MoonModule, pkgPath: string, legacyPkgPath?: string) => {
      const key = `${module.name}/${pkgPath}`
      if (seen.has(key)) return
      seen.add(key)
      result.push({ module, pkgPath, legacyPkgPath })
    }
    for (const module of this.modules) {
      for (const meta of module.workspace.listPackages()) {
        if (meta.kind !== 'foreign_library') continue
        add(module, meta.path)
      }
    }
    for (const legacy of this.legacyPackages) {
      add(legacy.module, legacy.pkgPath, legacy.pkgPath)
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

  private registerPrimary(): MoonModule {
    const start = this.options.projectRoot
      ? path.resolve(this.viteRoot, this.options.projectRoot)
      : this.viteRoot
    const root = findMoonRoot(start)
    const existing = this.modules.find((module) => path.resolve(module.root) === path.resolve(root))
    if (existing) return existing
    const workspace = new MoonWorkspace({ root: this.viteRoot, moonRoot: root })
    return this.register(
      workspace.moduleName,
      root,
      this.options.projectRoot ? 'options.projectRoot' : '自动查找 moon.mod',
    )
  }

  private register(name: string, root: string, source: string): MoonModule {
    const existing = this.byName.get(name)
    if (existing) {
      if (path.resolve(existing.root) !== path.resolve(root)) {
        throw mooncError(
          `MoonBit 模块 "${name}" 被声明到两个不同目录：${normalizePath(existing.root)} 与 ${normalizePath(root)}`,
        )
      }
      return existing
    }
    const workspace = new MoonWorkspace({ root: this.viteRoot, moonRoot: root })
    if (workspace.moduleName !== name) {
      throw mooncError(
        `${source} 中声明为 "${name}"，但对应 moon.mod 的 name 是 "${workspace.moduleName}"；两者必须一致`,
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
      throw mooncError(`模块 "${module.name}" 中找不到包 "${pkgPath}"：${message}`)
    }
  }
}
