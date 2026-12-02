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

/** 从 start 逐级向上查找 moon.mod；到盘符根仍未找到则抛错。 */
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
  /** 相对 moon 模块根的包路径（正斜杠） */
  path: string
  /** 包目录绝对路径 */
  dir: string
  moonPkgFile: string
  mbtiFile: string
  /** pkgtype 的 kind，默认 "library" */
  kind: string
  useJsBuiltinString: boolean
  exportMemoryName?: string
  /** 产物文件名（不含扩展名） */
  artifactName: string
  /** moon 包标识：<moduleName>/<pkgPath> */
  packageId: string
  /** moon.pkg 的 mtime，用于缓存 */
  mtimeMs: number
}

export interface WorkspaceInit {
  /** Vite root（用于相对路径展示） */
  root: string
  /** 用户显式指定的 moon 模块根 */
  projectRoot?: string
  /** 已知的 moon 模块根（跳过向上查找，用于 package.json 依赖解析） */
  moonRoot?: string
}

/**
 * MoonWorkspace：moon 根发现、moon.mod / moon.pkg 解析、包元数据缓存。
 * 所有 moon build 的 cwd 恒为 moonRoot（DC-4）。
 */
export class MoonWorkspace {
  readonly viteRoot: string
  /** moon.mod 所在目录（moon build 的 cwd） */
  readonly moonRoot: string
  /** 源码根：moon.mod 的 source（默认 "."），包路径相对这里解析 */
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
    return `${this.moduleName}/${pkgPath}`
  }

  packageDir(pkgPath: string): string {
    return path.join(this.sourceRoot, pkgPath)
  }

  /** moon CLI 接收的包路径相对模块根（source != "." 时带 source 前缀）。 */
  buildPath(pkgPath: string): string {
    return normalizePath(path.relative(this.moonRoot, this.packageDir(pkgPath)))
  }

  /** 读取包元数据（按 moon.pkg mtime 缓存）。 */
  packageMeta(pkgPath: string): PackageMeta {
    const dir = this.packageDir(pkgPath)
    const moonPkgFile = path.join(dir, 'moon.pkg')
    if (!fs.existsSync(dir) || !fs.existsSync(moonPkgFile)) {
      const legacy = path.join(dir, 'moon.pkg.json')
      if (fs.existsSync(legacy)) {
        throw moonbitError(
          `Found legacy moon.pkg.json (package "${pkgPath}"); run "moon -C ${normalizePath(this.moonRoot)} fmt" to migrate first`,
        )
      }
      throw moonbitError(`Package "${pkgPath}" does not exist or is missing moon.pkg (relative to ${normalizePath(this.moonRoot)})`)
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

  /** §5.4 校验规则。返回需要打印的 warning 列表。 */
  validatePackage(pkgPath: string, backend: 'js' | 'wasm' | 'wasm-gc'): string[] {
    const meta = this.packageMeta(pkgPath)
    const warnings: string[] = []
    if (meta.kind === 'library') {
      throw moonbitError(
        `Package "${pkgPath}" is a library and cannot produce a standalone artifact; use pkgtype(kind: "foreign_library") instead`,
      )
    }
    if (meta.kind === 'executable') {
      throw moonbitError(
        `Package "${pkgPath}" is an executable; its output contains main and Node built-ins and cannot run in the browser. Create a foreign_library wrapper package`,
      )
    }
    if (backend === 'wasm-gc' && !meta.useJsBuiltinString) {
      warnings.push(
        `Package "${pkgPath}" does not enable use-js-builtin-string; strings will cross the boundary as opaque GC objects. Enable it in moon.pkg`,
      )
    }
    return warnings
  }

  /** 扫描源码根内所有 moon.pkg 包（跳过 _build / .mooncakes / node_modules）。 */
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
        if (rel && !isIgnoredPath(rel)) {
          try {
            packages.push(this.packageMeta(rel))
          } catch {
            // 无法解析的包忽略，等真正 import 时再报错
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

  /** 是否是 MoonBit 源文件（用于 hotUpdate 吞掉与 watch 判断）。 */
  isMoonSource(file: string): boolean {
    const abs = path.resolve(file)
    if (!isInside(abs, this.sourceRoot)) return false
    if (isIgnoredPath(path.relative(this.sourceRoot, abs))) return false
    return abs.endsWith('.mbt')
  }

  /** watch 关注的文件：.mbt / moon.pkg / moon.mod。 */
  isWatchedFile(file: string): boolean {
    const abs = path.resolve(file)
    if (abs === path.join(this.moonRoot, 'moon.mod')) return true
    if (!isInside(abs, this.sourceRoot)) return false
    if (isIgnoredPath(path.relative(this.sourceRoot, abs))) return false
    const base = path.basename(abs)
    return abs.endsWith('.mbt') || base === 'moon.pkg' || base === 'moon.mod'
  }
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

/** moon.mod 的 source（默认 "."），决定包路径的基准目录。 */
function readModuleSource(moonRoot: string): string {
  const text = fs.readFileSync(path.join(moonRoot, 'moon.mod'), 'utf8')
  const source = /^\s*source\s*=\s*"([^"]*)"/m.exec(text)?.[1] ?? '.'
  return path.resolve(moonRoot, source)
}
