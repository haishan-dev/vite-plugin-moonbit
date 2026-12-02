import fs from 'node:fs'
import type { PackageMeta } from './workspace.js'
import type { ArtifactRecord } from './scheduler.js'
import type { MoonBitBackend, NormalizedOptions } from './options.js'
import { moonbitError } from './options.js'
import { isJsIdentifier, packageSpecifier, type PackageApi } from './dts.js'

export const PUBLIC_ARTIFACT_PREFIX = 'virtual:moonbit-artifact/'
export const INTERNAL_PREFIX = '\0moonbit:'

export type InternalKind = 'api' | 'url' | 'raw' | 'env'

export interface InternalId {
  kind: InternalKind
  moduleName?: string
  pkgPath?: string
}

/** Id segment encoding: base64url contains no `/`, `:`, or `|`, so it can be safely embedded in a Vite virtual module id. */
export function encodePart(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url')
}

export function decodePart(value: string): string {
  return Buffer.from(value, 'base64url').toString('utf8')
}

function internalPackageId(kind: 'api' | 'url' | 'raw', moduleName: string, pkgPath: string): string {
  return `${INTERNAL_PREFIX}${kind}:${encodePart(moduleName)}:${encodePart(pkgPath)}`
}

export function internalApiId(moduleName: string, pkgPath: string): string {
  return internalPackageId('api', moduleName, pkgPath)
}

export function internalUrlId(moduleName: string, pkgPath: string): string {
  return internalPackageId('url', moduleName, pkgPath)
}

export function internalRawId(moduleName: string, pkgPath: string): string {
  return internalPackageId('raw', moduleName, pkgPath)
}

export function internalEnvId(): string {
  return `${INTERNAL_PREFIX}env`
}

export function parseInternalId(id: string): InternalId | null {
  if (!id.startsWith(INTERNAL_PREFIX)) return null
  const rest = id.slice(INTERNAL_PREFIX.length)
  if (rest === 'env') return { kind: 'env' }
  const colon = rest.indexOf(':')
  if (colon < 0) return null
  const kind = rest.slice(0, colon)
  if (kind !== 'api' && kind !== 'url' && kind !== 'raw') return null
  const parts = rest.slice(colon + 1).split(':')
  if (parts.length !== 2) return null
  return { kind, moduleName: decodePart(parts[0]), pkgPath: decodePart(parts[1]) }
}

export function artifactPublicId(moduleName: string, pkgPath: string): string {
  // The module root package has an empty path; encode it as "." to keep the id segment non-empty
  return `${PUBLIC_ARTIFACT_PREFIX}${encodePart(moduleName)}/${encodePart(pkgPath || '.')}`
}

export function parseArtifactPublicId(id: string): { moduleName: string; pkgPath: string } | null {
  if (!id.startsWith(PUBLIC_ARTIFACT_PREFIX)) return null
  const rest = id.slice(PUBLIC_ARTIFACT_PREFIX.length)
  const slash = rest.indexOf('/')
  if (slash < 0) return null
  const pkgPath = decodePart(rest.slice(slash + 1))
  if (!pkgPath) return null
  return {
    moduleName: decodePart(rest.slice(0, slash)),
    pkgPath: pkgPath === '.' ? '' : pkgPath,
  }
}

export interface RenderContext {
  command: 'serve' | 'build'
  envName: string
  base: string
  options: NormalizedOptions
  moduleName: string
  meta: PackageMeta
  artifact: ArtifactRecord
  api: PackageApi
  hash: string
  /** One per environment, used to dedupe emitFile */
  emitCache: Map<string, string>
  emitFile: (file: { type: 'asset'; name: string; source: Uint8Array }) => string
}

function exportedNames(api: PackageApi): string[] {
  return api.exports.map((fn) => fn.exportName).filter(isJsIdentifier)
}

/** js backend: plain re-export; wasm-gc backend: inline loader (§6.2 / §6.3 / §6.4). */
export function renderApiModule(ctx: RenderContext): string {
  const backend = ctx.artifact.backend
  if (backend === 'js') {
    return [
      `// vite-plugin-moonbit: js backend for ${packageSpecifier(ctx.moduleName, ctx.meta.path)}`,
      `export * from "${artifactPublicId(ctx.moduleName, ctx.meta.path)}"`,
      '',
    ].join('\n')
  }
  if (backend === 'wasm') {
    throw moonbitError(
      `Package "${packageSpecifier(ctx.moduleName, ctx.meta.path)}" uses wasm (linear-memory backend): this backend is planned for P2 and is not implemented in this version`,
    )
  }
  return renderWasmLoader(ctx)
}

export function renderUrlModule(ctx: RenderContext): string {
  if (ctx.artifact.backend !== 'wasm-gc') {
    throw moonbitError(
      `"${packageSpecifier(ctx.moduleName, ctx.meta.path)}?url" is only available for the wasm-gc backend (current: ${ctx.artifact.backend})`,
    )
  }
  return `${renderWasmUrl(ctx)}\nconst url = __url\nexport default url\n`
}

export function renderRawModule(ctx: RenderContext): string {
  const source = fs.readFileSync(ctx.artifact.path)
  if (ctx.artifact.backend === 'js') {
    return `export default ${JSON.stringify(source.toString('utf8'))}\n`
  }
  return `export default ${JSON.stringify(source.toString('base64'))}\n`
}

export function renderEnvModule(info: {
  backend: MoonBitBackend
  profile: string
  packages: string[]
  hashes: Record<string, string>
}): string {
  return `export default ${JSON.stringify(info, null, 2)}\n`
}

function sanitizeName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, '_')
}

function wasmFileName(ctx: RenderContext): string {
  return `moonbit-${sanitizeName(ctx.moduleName)}-${ctx.meta.artifactName}-${ctx.hash}.wasm`
}

function encodeWasmKey(moduleName: string, pkgPath: string): string {
  return Buffer.from(`${moduleName}\n${pkgPath}`, 'utf8').toString('base64url')
}

function devWasmUrl(moduleName: string, pkgPath: string, hash: string, base: string): string {
  const encoded = encodeWasmKey(moduleName, pkgPath)
  const prefix = base && base !== '/' ? `/${base.replace(/^\/+|\/+$/g, '')}` : ''
  return `${prefix}/__moonbit/wasm/${encoded}.wasm?v=${hash || '0'}`
}

/** Middleware URL in dev; emitFile + ROLLUP_FILE_URL in build (§6.5). */
function renderWasmUrl(ctx: RenderContext): string {
  if (ctx.command === 'serve') {
    return `const __url = ${JSON.stringify(devWasmUrl(ctx.moduleName, ctx.meta.path, ctx.hash, ctx.base))}`
  }
  const cacheKey = `${ctx.envName}|${ctx.moduleName}|${ctx.meta.path}|${ctx.hash}`
  let ref = ctx.emitCache.get(cacheKey)
  if (!ref) {
    ref = ctx.emitFile({
      type: 'asset',
      name: wasmFileName(ctx),
      source: new Uint8Array(fs.readFileSync(ctx.artifact.path)),
    })
    ctx.emitCache.set(cacheKey, ref)
  }
  return `const __url = import.meta.ROLLUP_FILE_URL_${ref}`
}

function renderWasmLoader(ctx: RenderContext): string {
  const names = exportedNames(ctx.api)
  const { builtins, importedStringConstants, loadMode } = ctx.options.wasm
  const compileOptions = builtins
    ? `{ builtins: ["js-string"], importedStringConstants: ${JSON.stringify(importedStringConstants)} }`
    : 'undefined'
  const urlLine = renderWasmUrl(ctx)
  const urlExpr = urlLine.replace(/^const __url = /, '')
  const header = [
    `// vite-plugin-moonbit: wasm-gc backend for ${packageSpecifier(ctx.moduleName, ctx.meta.path)} (${ctx.artifact.profile})`,
    `const __WASM_URL = ${urlExpr};`,
    'const __IMPORTS = {};',
  ]
  const initBody = [
    'async function __instantiate() {',
    '  const __resp = await fetch(__WASM_URL);',
    '  try {',
    `    return (await WebAssembly.instantiateStreaming(__resp, __IMPORTS, ${compileOptions})).instance;`,
    '  } catch (e) {',
    '    const __bytes = await (await fetch(__WASM_URL)).arrayBuffer();',
    `    return (await WebAssembly.instantiate(__bytes, __IMPORTS, ${compileOptions})).instance;`,
    '  }',
    '}',
  ]

  if (loadMode === 'manual') {
    const body = [
      ...header,
      ...initBody,
      '',
      'let __instance;',
      'let __exports;',
      'export async function init() {',
      '  if (!__instance) {',
      '    __instance = await __instantiate();',
      '    __exports = __instance.exports;',
      '  }',
      '  return __exports;',
      '}',
      'function __get(name) {',
      '  if (!__exports) {',
      '    throw new Error("[vite-plugin-moonbit] call await init() before using " + name);',
      '  }',
      '  return __exports[name];',
      '}',
      '',
      ...names.map(
        (name) => `export function ${name}(...args) { return __get(${JSON.stringify(name)})(...args); }`,
      ),
      '',
    ]
    return body.join('\n')
  }

  const body = [
    ...header,
    ...initBody,
    '',
    'const __exports = (await __instantiate()).exports;',
    ...names.map((name) => `export const ${name} = __exports[${JSON.stringify(name)}];`),
    '',
  ]
  return body.join('\n')
}
