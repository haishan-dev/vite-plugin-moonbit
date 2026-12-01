import { resolve } from 'node:path'
import { PREFIX } from './logger.js'

/** 产物后端，与 `moon build --target` 对齐：js / wasm（线性内存）/ wasm-gc */
export type MooncBackend = 'js' | 'wasm' | 'wasm-gc'

export type MooncProfile = 'debug' | 'release'

export interface MooncWasmOptions {
  /** 生成模块的加载方式：tla=顶层 await 直接导出；manual=导出 init() */
  loadMode?: 'tla' | 'manual'
  /** 是否启用 JS String Builtins（对应 moon.pkg 的 use-js-builtin-string） */
  builtins?: boolean
  /** imported string constants 的模块名，必须与 moon.pkg 一致 */
  importedStringConstants?: string
}

export interface MooncOptions {
  /** moon 模块根（含 moon.mod）。默认从 Vite root 向上查找 */
  projectRoot?: string

  /** 全局默认后端，默认 'js'；'auto' = 客户端 wasm-gc、SSR/Node 用 js */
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

export interface NormalizedOptions {
  projectRoot?: string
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

function assertBackend(backend: string, where: string): asserts backend is MooncBackend {
  if (backend !== 'js' && backend !== 'wasm' && backend !== 'wasm-gc') {
    throw mooncError(`Invalid backend "${backend}" in ${where}; expected 'js' | 'wasm' | 'wasm-gc'`)
  }
}

/** 线性内存 wasm 后端（--target wasm）尚未实现，尽早给出可操作错误。 */
function assertImplementedBackend(backend: MooncBackend, where: string): void {
  if (backend === 'wasm') {
    throw mooncError(
      `${where} uses wasm (linear-memory backend, --target wasm), which is planned for P2 and not implemented in this version; use "wasm-gc" or "js"`,
    )
  }
}

/** 同步校验与默认值填充；尽早失败，错误信息必须可操作。 */
export function normalizeOptions(raw: MooncOptions | undefined): NormalizedOptions {
  if (!raw) throw mooncError('Missing plugin options')
  const backend = raw.backend ?? 'js'
  if (backend !== 'auto') {
    assertBackend(backend, 'options.backend')
    assertImplementedBackend(backend, 'options.backend')
  }

  if (raw.ssr === 'wasm-gc') {
    throw mooncError('Node cannot instantiate js-string wasm (see design doc §2.3); use the js backend for SSR')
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
    throw mooncError('options.watch.debounce must not be negative')
  }

  return {
    projectRoot: raw.projectRoot ? raw.projectRoot : undefined,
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
