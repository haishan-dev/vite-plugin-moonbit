import { resolve } from 'node:path'
import { PREFIX } from './logger.js'

/** 产物后端，与 `moon build --target` 对齐：js / wasm（线性内存）/ wasm-gc */
export type MooncBackend = 'js' | 'wasm' | 'wasm-gc'

export type MooncProfile = 'debug' | 'release'

export interface MooncPackageSpec {
  /** 相对源码根（moon.mod 的 source，默认 "."）的包路径，如 "hello_mbt" */
  path: string
  /** 覆盖包级后端 */
  backend?: MooncBackend
}

export interface MooncWasmOptions {
  /** 生成模块的加载方式：tla=顶层 await 直接导出；manual=导出 init() */
  loadMode?: 'tla' | 'manual'
  /** 是否启用 JS String Builtins（对应 moon.pkg 的 use-js-builtin-string） */
  builtins?: boolean
  /** imported string constants 的模块名，必须与 moon.pkg 一致 */
  importedStringConstants?: string
}

export interface MooncOptions {
  /** moon 模块根（含 moon.mod）。默认从 Vite root 向上查找；声明了 package.json moonbit 依赖时可省略 */
  projectRoot?: string

  /**
   * 显式参与构建的 MoonBit 包（相对 moon 模块根的包路径）。
   * 新用法可省略：直接在 ts/tsx/js 中 import "<module>/<pkg>"，
   * 并在 package.json 的 moonbit.dependencies 中声明模块依赖。
   */
  packages?: (string | MooncPackageSpec)[]

  /** 全局默认后端，默认 'wasm-gc'；'auto' = 客户端 wasm-gc、SSR/Node 用 js */
  backend?: MooncBackend | 'auto'

  /** 编译 profile。默认 dev='debug'、build='release' */
  profile?: MooncProfile | { dev?: MooncProfile; build?: MooncProfile }

  /** moon 可执行文件，默认 'moon' */
  moonBin?: string
  /** 追加给 `moon build` 的参数，如 ["--deny-warn"] */
  extraArgs?: string[]
  /** 传给 moon 的 --target-dir（默认不传，复用仓库 _build 增量缓存） */
  targetDir?: string

  /** 类型声明生成，默认 true */
  types?: boolean | { outFile?: string }

  /** dev 监听，默认 true */
  watch?: boolean | { debounce?: number }

  /** SSR 环境策略，默认 'auto'（即 js） */
  ssr?: 'auto' | 'js' | 'wasm-gc' | 'error'

  /** wasm-gc 加载参数 */
  wasm?: MooncWasmOptions

  /** 构建超时（ms），默认 120000 */
  timeout?: number
  /** 日志级别，默认 'info' */
  logLevel?: 'silent' | 'info' | 'debug'
}

export interface NormalizedPackageSpec {
  path: string
  backend?: MooncBackend
}

export interface NormalizedOptions {
  projectRoot?: string
  packages: NormalizedPackageSpec[]
  backend: MooncBackend | 'auto'
  profile: { dev: MooncProfile; build: MooncProfile }
  moonBin: string
  extraArgs: string[]
  targetDir?: string
  types: false | { outFile?: string }
  watch: false | { debounce: number }
  ssr: 'auto' | 'js' | 'wasm-gc' | 'error'
  wasm: {
    loadMode: 'tla' | 'manual'
    builtins: boolean
    importedStringConstants: string
  }
  timeout: number
  logLevel: 'silent' | 'info' | 'debug'
}

export function mooncError(message: string): Error {
  return new Error(`${PREFIX} ${message}`)
}

/** 包路径规范化：统一正斜杠、去掉 ./ 与尾部斜杠；不做大小写宽容。 */
export function normalizePackagePath(pkgPath: string): string {
  return pkgPath.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
}

function assertBackend(backend: string, where: string): asserts backend is MooncBackend {
  if (backend !== 'js' && backend !== 'wasm' && backend !== 'wasm-gc') {
    throw mooncError(`${where} 的 backend "${backend}" 无效，可选 'js' | 'wasm' | 'wasm-gc'`)
  }
}

/** 线性内存 wasm 后端（--target wasm）尚未实现，尽早给出可操作错误。 */
function assertImplementedBackend(backend: MooncBackend, where: string): void {
  if (backend === 'wasm') {
    throw mooncError(
      `${where} 使用 wasm（线性内存后端，--target wasm）为 P2 规划项，本版本未实现；请使用 "wasm-gc" 或 "js"`,
    )
  }
}

/** 同步校验与默认值填充；尽早失败，错误信息必须可操作。 */
export function normalizeOptions(raw: MooncOptions | undefined): NormalizedOptions {
  if (!raw) throw mooncError('缺少插件配置')
  const rawPackages = raw.packages ?? []
  if (!Array.isArray(rawPackages)) {
    throw mooncError('options.packages 必须是数组')
  }

  const seen = new Set<string>()
  const packages: NormalizedPackageSpec[] = rawPackages.map((item) => {
    const spec: NormalizedPackageSpec = typeof item === 'string' ? { path: item } : { ...item }
    if (!spec.path || typeof spec.path !== 'string') {
      throw mooncError('options.packages 中存在空包路径')
    }
    spec.path = normalizePackagePath(spec.path)
    if (!spec.path) throw mooncError('options.packages 中存在空包路径')
    if (seen.has(spec.path)) throw mooncError(`options.packages 中包 "${spec.path}" 重复声明`)
    seen.add(spec.path)
    if (spec.backend !== undefined) {
      assertBackend(spec.backend, `包 "${spec.path}"`)
      assertImplementedBackend(spec.backend, `包 "${spec.path}"`)
    }
    return spec
  })

  const backend = raw.backend ?? 'wasm-gc'
  if (backend !== 'auto') {
    assertBackend(backend, 'options.backend')
    assertImplementedBackend(backend, 'options.backend')
  }

  if (raw.ssr === 'wasm-gc') {
    throw mooncError('Node 无法实例化 js-string wasm（见设计文档 §2.3），SSR 请使用 js 后端')
  }

  const profile =
    typeof raw.profile === 'string'
      ? { dev: raw.profile, build: raw.profile }
      : { dev: raw.profile?.dev ?? 'debug', build: raw.profile?.build ?? 'release' }

  const types =
    raw.types === false
      ? false
      : {
          outFile:
            raw.types && typeof raw.types === 'object' && raw.types.outFile
              ? raw.types.outFile
              : undefined,
        }

  const watch =
    raw.watch === false
      ? false
      : { debounce: (raw.watch && typeof raw.watch === 'object' && raw.watch.debounce) || 80 }

  if (watch && watch.debounce < 0) {
    throw mooncError('options.watch.debounce 不能为负数')
  }

  return {
    projectRoot: raw.projectRoot ? raw.projectRoot : undefined,
    packages,
    backend,
    profile,
    moonBin: raw.moonBin ?? 'moon',
    extraArgs: raw.extraArgs ?? [],
    targetDir: raw.targetDir ? resolve(raw.targetDir) : undefined,
    types,
    watch,
    ssr: raw.ssr ?? 'auto',
    wasm: {
      loadMode: raw.wasm?.loadMode ?? 'tla',
      builtins: raw.wasm?.builtins ?? true,
      importedStringConstants: raw.wasm?.importedStringConstants ?? '_',
    },
    timeout: raw.timeout ?? 120_000,
    logLevel: raw.logLevel ?? 'info',
  }
}

export function findPackageSpec(
  options: NormalizedOptions,
  pkgPath: string,
): NormalizedPackageSpec | undefined {
  return options.packages.find((p) => p.path === pkgPath)
}
