import path from 'node:path'
import { moonbitError, type NormalizedOptions } from './options.js'
import { canonicalPath, discoverModules, samePath } from './discovery.js'
import { MoonWorkspace, isInside, normalizePath } from './workspace.js'

/** Modules sharing one moon build cwd and one _build directory. */
export interface MoonBuildUnit {
  /** moon build cwd: the module root, or the workspace root for moon.work members */
  root: string
  modules: MoonModule[]
}

/** A resolved MoonBit module (the directory containing moon.mod). */
export interface MoonModule {
  /** The name in moon.mod, e.g. "itang/vite-moonbit" */
  name: string
  /** Absolute path of the module root */
  root: string
  workspace: MoonWorkspace
  /** The build unit this module belongs to */
  unit: MoonBuildUnit
  /** Source description, used for logs and error messages */
  source: string
}

export interface ResolvedMoonPackage {
  module: MoonModule
  /** Package path relative to the source root */
  pkgPath: string
  /** The import specifier actually written in application code (without query) */
  specifier: string
}

export interface TypePackage {
  module: MoonModule
  pkgPath: string
}

export interface MoonProjectInit {
  /** Vite root, used to resolve options.roots and relative paths */
  root: string
  options: NormalizedOptions
}

/** Split the query/hash from an import specifier (e.g. `?url`). */
export function splitSpecifier(id: string): { bare: string; query: string } {
  const index = id.search(/[?#]/)
  if (index < 0) return { bare: id, query: '' }
  return { bare: id.slice(0, index), query: id.slice(index + 1) }
}

/**
 * MoonProject: discovers MoonBit modules from options.roots (moon.work / moon.mod),
 * registers them, and resolves bare imports to <module>/<pkg>.
 */
export class MoonProject {
  readonly viteRoot: string
  readonly options: NormalizedOptions
  readonly modules: MoonModule[] = []
  readonly units: MoonBuildUnit[] = []
  /** Discovery warnings; the caller decides when to print them. */
  readonly warnings: string[] = []
  private readonly byName = new Map<string, MoonModule>()
  private readonly unitByRoot = new Map<string, MoonBuildUnit>()

  constructor(init: MoonProjectInit) {
    this.viteRoot = path.resolve(init.root)
    this.options = init.options

    const discovered = discoverModules({ viteRoot: this.viteRoot, roots: init.options.roots })
    this.warnings.push(...discovered.warnings)
    for (const item of discovered.modules) {
      this.register(item.root, item.unitRoot, item.source)
    }
  }

  getModule(name: string): MoonModule | undefined {
    return this.byName.get(name)
  }

  /** Match bare imports by the longest module-name prefix. */
  resolveImport(id: string): ResolvedMoonPackage | null {
    const { bare } = splitSpecifier(id)
    const modules = this.modules.toSorted((a, b) => b.name.length - a.name.length)
    for (const module of modules) {
      // A package declared at the module root (moon.pkg next to moon.mod) is imported as the module name itself
      if (bare === module.name) {
        this.assertPackage(module, '')
        return { module, pkgPath: '', specifier: bare }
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

  /** Packages imported at runtime (used for the env module and status display). */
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
    return this.modules
      .toSorted((a, b) => b.root.length - a.root.length)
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

  unitRoots(): string[] {
    return this.units.map((unit) => unit.root)
  }

  private register(root: string, unitRoot: string, source: string): MoonModule {
    const workspace = new MoonWorkspace({ moonRoot: root })
    const name = workspace.moduleName
    const existing = this.byName.get(name)
    if (existing) {
      if (!samePath(existing.root, root)) {
        throw moonbitError(
          `MoonBit module "${name}" is discovered in two different directories: ${normalizePath(existing.root)} and ${normalizePath(root)}`,
        )
      }
      return existing
    }
    const unit = this.unitFor(unitRoot)
    const module: MoonModule = {
      name,
      root: workspace.moonRoot,
      workspace,
      unit,
      source,
    }
    this.modules.push(module)
    this.byName.set(name, module)
    unit.modules.push(module)
    return module
  }

  private unitFor(root: string): MoonBuildUnit {
    const key = canonicalPath(root)
    const existing = this.unitByRoot.get(key)
    if (existing) return existing
    const unit: MoonBuildUnit = { root: path.resolve(root), modules: [] }
    this.unitByRoot.set(key, unit)
    this.units.push(unit)
    return unit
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
