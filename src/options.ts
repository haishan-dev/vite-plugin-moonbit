import { resolve } from 'node:path'
import { PREFIX } from './logger.js'

/** 产物后端，与 `moon build --target` 对齐：js / wasm（线性内存）/ wasm-gc */
export type MoonBitBackend = 'js' | 'wasm' | 'wasm-gc'

export type MoonBitProfile = 'debug' | 'release'

export interface MoonBitWasmOptions {
  /** 生成模块的加载方式：tla=顶层 await 直接导出；manual=导出 init() */
  loadMode?: 'tla' | 'manual'
  /** 是否启用 JS String Builtins（对应 moon.pkg 的 use-js-builtin-string） */
  builtins?: boolean
  /** imported string constants 的模块名，必须与 moon.pkg 一致 */
  importedStringConstants?: string
}

export interface MoonBitOptions {
  /** moon 模块根（含 moon.mod）。默认从 Vite root 向上查找 */
  projectRoot?: string

  /** 全局默认后端，默认 'js'；'auto' = 客户端 wasm-gc、SSR/Node 用 js */
  backend?: MoonBitBackend | 'auto'

  /** 编译 profile。默认 dev='debug'、build='release' */
  profile?: MoonBitProfile | { dev?: MoonBitProfile; build?: MoonBitProfile }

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
  wasm?: MoonBitWasmOptions

  /** 构建超时（ms），默认 120000 */
  timeout?: number
  /** 日志级别，默认 'info' */
  logLevel?: 'silent' | 'info' | 'debug'
}

export interface NormalizedOptions {
  projectRoot?: string
  backend: MoonBitBackend | 'auto'
  profile: { dev: MoonBitProfile; build: MoonBitProfile }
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

export function moonbitError(message: string): Error {
  return new Error(`${PREFIX} ${message}`)
}

function assertBackend(backend: string, where: string): asserts backend is MoonBitBackend {
  if (backend !== 'js' && backend !== 'wasm' && backend !== 'wasm-gc') {
    throw moonbitError(`Invalid backend "${backend}" in ${where}; expected 'js' | 'wasm' | 'wasm-gc'`)
  }
}

/** 线性内存 wasm 后端（--target wasm）尚未实现，尽早给出可操作错误。 */
function assertImplementedBackend(backend: MoonBitBackend, where: string): void {
  if (backend === 'wasm') {
    throw moonbitError(
      `${where} uses wasm (linear-memory backend, --target wasm), which is planned for P2 and not implemented in this version; use "wasm-gc" or "js"`,
    )
  }
}

/** 同步校验与默认值填充；尽早失败，错误信息必须可操作。 */
export function normalizeOptions(raw?: MoonBitOptions): NormalizedOptions {
  const input = raw ?? {}
  const backend = input.backend ?? 'js'
  if (backend !== 'auto') {
    assertBackend(backend, 'options.backend')
    assertImplementedBackend(backend, 'options.backend')
  }

  if (input.ssr === 'wasm-gc') {
    throw moonbitError('Node cannot instantiate js-string wasm (see design doc §2.3); use the js backend for SSR')
  }

  const profile =
    typeof input.profile === 'string'
      ? { dev: input.profile, build: input.profile }
      : { dev: input.profile?.dev ?? 'debug', build: input.profile?.build ?? 'release' }

  const types =
    input.types === false
      ? false
      : {
          outFile:
            input.types && typeof input.types === 'object' && input.types.outFile
              ? input.types.outFile
              : undefined,
        }

  const watch =
    input.watch === false
      ? false
      : { debounce: (input.watch && typeof input.watch === 'object' && input.watch.debounce) || 80 }

  if (watch && watch.debounce < 0) {
    throw moonbitError('options.watch.debounce must not be negative')
  }

  return {
    projectRoot: input.projectRoot ? input.projectRoot : undefined,
    backend,
    profile,
    moonBin: input.moonBin ?? 'moon',
    extraArgs: input.extraArgs ?? [],
    targetDir: input.targetDir ? resolve(input.targetDir) : undefined,
    types,
    watch,
    ssr: input.ssr ?? 'auto',
    wasm: {
      loadMode: input.wasm?.loadMode ?? 'tla',
      builtins: input.wasm?.builtins ?? true,
      importedStringConstants: input.wasm?.importedStringConstants ?? '_',
    },
    timeout: input.timeout ?? 120_000,
    logLevel: input.logLevel ?? 'info',
  }
}
