import { resolve } from 'node:path'
import { PREFIX } from './logger.js'

/** Artifact backend, aligned with `moon build --target`: js / wasm (linear memory) / wasm-gc */
export type MoonBitBackend = 'js' | 'wasm' | 'wasm-gc'

export type MoonBitProfile = 'debug' | 'release'

export interface MoonBitWasmOptions {
  /** How the generated module is loaded: tla=top-level await with direct exports; manual=export init() */
  loadMode?: 'tla' | 'manual'
  /** Whether to enable JS String Builtins (maps to use-js-builtin-string in moon.pkg) */
  builtins?: boolean
  /** Module name for imported string constants; must match moon.pkg */
  importedStringConstants?: string
}

export interface MoonBitOptions {
  /**
   * Candidate project roots, relative to the Vite root (absolute paths are also accepted).
   * Defaults to ['.']. Each root is searched upward (bounded by the repository root) for
   * moon.work / moon.mod.
   */
  roots?: string[]

  /** Global default backend, defaults to 'js'; 'auto' = wasm-gc on the client, js for SSR/Node */
  backend?: MoonBitBackend | 'auto'

  /** Compile profile. Defaults to dev='debug', build='release' */
  profile?: MoonBitProfile | { dev?: MoonBitProfile; build?: MoonBitProfile }

  /** moon executable, defaults to 'moon' */
  moonBin?: string
  /** Extra arguments passed to `moon build`, e.g. ["--deny-warn"] */
  extraArgs?: string[]
  /** --target-dir passed to moon (omitted by default, reusing the repo _build incremental cache) */
  targetDir?: string

  /** Type declaration generation, defaults to true */
  types?: boolean | { outFile?: string }

  /** dev watching, defaults to true */
  watch?: boolean | { debounce?: number }

  /** SSR environment strategy, defaults to 'auto' (i.e. js) */
  ssr?: 'auto' | 'js' | 'wasm-gc' | 'error'

  /** wasm-gc loading options */
  wasm?: MoonBitWasmOptions

  /** Build timeout in ms, defaults to 120000 */
  timeout?: number
  /** Log level, defaults to 'info' */
  logLevel?: 'silent' | 'info' | 'debug'
}

export interface NormalizedOptions {
  roots: string[]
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

/** The linear-memory wasm backend (--target wasm) is not implemented yet; fail early with an actionable error. */
function assertImplementedBackend(backend: MoonBitBackend, where: string): void {
  if (backend === 'wasm') {
    throw moonbitError(
      `${where} uses wasm (linear-memory backend, --target wasm), which is planned for P2 and not implemented in this version; use "wasm-gc" or "js"`,
    )
  }
}

/** Synchronous validation and default filling; fail early, and error messages must be actionable. */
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

  const roots = input.roots ?? ['.']
  if (
    !Array.isArray(roots) ||
    roots.length === 0 ||
    roots.some((root) => typeof root !== 'string' || root.trim() === '')
  ) {
    throw moonbitError('options.roots must be a non-empty array of directory paths')
  }

  return {
    roots,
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
