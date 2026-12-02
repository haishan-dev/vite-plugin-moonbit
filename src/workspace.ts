import fs from 'node:fs'
import path from 'node:path'
import { moonbitError } from './options.js'

export function normalizePath(p: string): string {
  return p.replace(/\\/g, '/')
}

export function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/** Walk upward from start to find moon.mod; throw if it is not found up to the drive root. */
export function findMoonRoot(start: string): string {
  let dir = path.resolve(start)
  for (;;) {
    if (fs.existsSync(path.join(dir, 'moon.mod'))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) {
      throw moonbitError(
        `Could not find moon.mod in ${normalizePath(path.resolve(start))} or any parent directory; set projectRoot if the project is in a subdirectory`,
      )
    }
    dir = parent
  }
}

export interface PackageMeta {
  /** Package path relative to the moon module root (forward slashes) */
  path: string
  /** Absolute path of the package directory */
  dir: string
  moonPkgFile: string
  mbtiFile: string
  /** The pkgtype kind, defaults to "library" */
  kind: string
  useJsBuiltinString: boolean
  exportMemoryName?: string
  /** Artifact file name (without extension) */
  artifactName: string
  /** moon package identifier: <moduleName>/<pkgPath> */
  packageId: string
  /** mtime of moon.pkg, used for caching */
  mtimeMs: number
}

export interface WorkspaceInit {
  /** Vite root (used for displaying relative paths) */
  root: string
  /** Moon module root explicitly specified by the user */
  projectRoot?: string
  /** Known moon module root (skips the upward search; used for package.json dependency resolution) */
  moonRoot?: string
}

/**
 * MoonWorkspace: moon root discovery, moon.mod / moon.pkg parsing, and package metadata caching.
 * The cwd of every moon build is always moonRoot (DC-4).
 */
export class MoonWorkspace {
  readonly viteRoot: string
  /** Directory containing moon.mod (the cwd of moon build) */
  readonly moonRoot: string
  /** Source root: the source of moon.mod (default "."); package paths are resolved relative to it */
  readonly sourceRoot: string
  readonly moduleName: string
  private readonly cache = new Map<string, PackageMeta>()

  constructor(init: WorkspaceInit) {
    this.viteRoot = path.resolve(init.root)
    const start = init.projectRoot ? path.resolve(init.projectRoot) : this.viteRoot
    this.moonRoot = init.moonRoot ? path.resolve(init.moonRoot) : findMoonRoot(start)
    this.sourceRoot = readModuleSource(this.moonRoot)
    this.moduleName = readModuleName(this.moonRoot)
  }

  packageId(pkgPath: string): string {
    return pkgPath ? `${this.moduleName}/${pkgPath}` : this.moduleName
  }

  packageDir(pkgPath: string): string {
    return path.join(this.sourceRoot, pkgPath)
  }

  /** The package path received by the moon CLI, relative to the module root (prefixed with source when source != "."). */
  buildPath(pkgPath: string): string {
    return normalizePath(path.relative(this.moonRoot, this.packageDir(pkgPath))) || '.'
  }

  /** Read package metadata (cached by moon.pkg mtime). */
  packageMeta(pkgPath: string): PackageMeta {
    const dir = this.packageDir(pkgPath)
    const moonPkgFile = path.join(dir, 'moon.pkg')
    if (!fs.existsSync(dir) || !fs.existsSync(moonPkgFile)) {
      const legacy = path.join(dir, 'moon.pkg.json')
      if (fs.existsSync(legacy)) {
        throw moonbitError(
          `Found legacy moon.pkg.json (package "${packageLabel(pkgPath)}"); run "moon -C ${normalizePath(this.moonRoot)} fmt" to migrate first`,
        )
      }
      throw moonbitError(
        `Package "${packageLabel(pkgPath)}" does not exist or is missing moon.pkg (relative to ${normalizePath(this.moonRoot)})`,
      )
    }

    const mtimeMs = fs.statSync(moonPkgFile).mtimeMs
    const cached = this.cache.get(pkgPath)
    if (cached && cached.mtimeMs === mtimeMs) return cached

    const text = fs.readFileSync(moonPkgFile, 'utf8')
    const kind = /pkgtype\s*\(\s*kind\s*:\s*"([^"]+)"/.exec(text)?.[1] ?? 'library'
    const meta: PackageMeta = {
      path: pkgPath,
      dir,
      moonPkgFile,
      mbtiFile: path.join(dir, 'pkg.generated.mbti'),
      kind,
      useJsBuiltinString: /"use-js-builtin-string"\s*:\s*true/.test(text),
      exportMemoryName: /"export-memory-name"\s*:\s*"([^"]+)"/.exec(text)?.[1],
      artifactName: path.basename(dir),
      packageId: this.packageId(pkgPath),
      mtimeMs,
    }
    this.cache.set(pkgPath, meta)
    return meta
  }

  /** §5.4 validation rules. Returns the list of warnings to print. */
  validatePackage(pkgPath: string, backend: 'js' | 'wasm' | 'wasm-gc'): string[] {
    const meta = this.packageMeta(pkgPath)
    const warnings: string[] = []
    const label = packageLabel(pkgPath)
    if (meta.kind === 'library') {
      throw moonbitError(
        `Package "${label}" is a library and cannot produce a standalone artifact; use pkgtype(kind: "foreign_library") instead`,
      )
    }
    if (meta.kind === 'executable') {
      throw moonbitError(
        `Package "${label}" is an executable; its output contains main and Node built-ins and cannot run in the browser. Create a foreign_library wrapper package`,
      )
    }
    if (backend === 'wasm-gc' && !meta.useJsBuiltinString) {
      warnings.push(
        `Package "${label}" does not enable use-js-builtin-string; strings will cross the boundary as opaque GC objects. Enable it in moon.pkg`,
      )
    }
    return warnings
  }

  /** Scan all moon.pkg packages under the source root (skipping _build / .mooncakes / node_modules). */
  listPackages(): PackageMeta[] {
    const packages: PackageMeta[] = []
    const walk = (dir: string) => {
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      if (fs.existsSync(path.join(dir, 'moon.pkg'))) {
        const rel = normalizePath(path.relative(this.sourceRoot, dir))
        if (!isIgnoredPath(rel)) {
          try {
            packages.push(this.packageMeta(rel))
          } catch {
            // Ignore packages that fail to parse; report the error when they are actually imported
          }
        }
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        if (entry.name === '_build' || entry.name === '.mooncakes' || entry.name === 'node_modules' || entry.name === '.git') {
          continue
        }
        walk(path.join(dir, entry.name))
      }
    }
    walk(this.sourceRoot)
    return packages.sort((a, b) => a.path.localeCompare(b.path))
  }

  /** Whether this is a MoonBit source file (used for hotUpdate swallowing and watch decisions). */
  isMoonSource(file: string): boolean {
    const abs = path.resolve(file)
    if (!isInside(abs, this.sourceRoot)) return false
    if (isIgnoredPath(path.relative(this.sourceRoot, abs))) return false
    return abs.endsWith('.mbt')
  }

  /** Files to watch: .mbt / moon.pkg / moon.mod. */
  isWatchedFile(file: string): boolean {
    const abs = path.resolve(file)
    if (abs === path.join(this.moonRoot, 'moon.mod')) return true
    if (!isInside(abs, this.sourceRoot)) return false
    if (isIgnoredPath(path.relative(this.sourceRoot, abs))) return false
    const base = path.basename(abs)
    return abs.endsWith('.mbt') || base === 'moon.pkg' || base === 'moon.mod'
  }
}

/** Human-readable package path; the module root package has an empty path. */
function packageLabel(pkgPath: string): string {
  return pkgPath || '(module root)'
}

function isIgnoredPath(rel: string): boolean {
  const parts = normalizePath(rel).split('/')
  return parts.some(
    (seg) => seg === '_build' || seg === '.mooncakes' || seg === 'node_modules' || seg === '.git',
  )
}

function readModuleName(moonRoot: string): string {
  const text = fs.readFileSync(path.join(moonRoot, 'moon.mod'), 'utf8')
  const name = /^\s*name\s*=\s*"([^"]+)"/m.exec(text)?.[1]
  return name ?? path.basename(moonRoot)
}

/** The source of moon.mod (default "."), which determines the base directory for package paths. */
function readModuleSource(moonRoot: string): string {
  const text = fs.readFileSync(path.join(moonRoot, 'moon.mod'), 'utf8')
  const source = /^\s*source\s*=\s*"([^"]*)"/m.exec(text)?.[1] ?? '.'
  return path.resolve(moonRoot, source)
}
