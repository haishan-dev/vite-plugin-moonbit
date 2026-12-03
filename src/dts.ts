import fs from 'node:fs'
import path from 'node:path'
import type { PackageMeta } from './workspace.js'

export interface ExportedFn {
  /** Export name on the JS side (#export_name) */
  exportName: string
  /** MoonBit function name */
  moonName: string
  params: { name: string; type: string }[]
  ret: string
}

export interface PackageApi {
  exports: ExportedFn[]
  opaqueTypes: string[]
}

interface SourceFn {
  params: { name: string; type: string }[]
  ret: string
}

/** mbti + source #export_name → list of exportable functions and the set of opaque types (§11.2). */
export function analyzePackage(meta: PackageMeta): PackageApi {
  const sources = readPackageSources(meta.dir)
  const joined = sources.join('\n')
  const mbti = fs.existsSync(meta.mbtiFile) ? fs.readFileSync(meta.mbtiFile, 'utf8') : ''
  const mbtiFns = parseMbtiFunctions(mbti)

  const exportMap: { exportName: string; moonName: string }[] = []
  const seen = new Set<string>()
  const re = /#export_name\("([^"]+)"\)\s*(?:pub\s+)?fn\s+([A-Za-z_]\w*)/g
  for (const match of joined.matchAll(re)) {
    const exportName = match[1]
    const moonName = match[2]
    if (seen.has(exportName)) continue
    seen.add(exportName)
    exportMap.push({ exportName, moonName })
  }

  const exports: ExportedFn[] = exportMap.map(({ exportName, moonName }) => {
    const fromMbti = mbtiFns.get(moonName)
    const fromSource = parseSourceFunction(joined, moonName)
    const sourceParams = fromSource?.params ?? []
    const types: string[] = fromMbti
      ? fromMbti.params.map((param) => param.type)
      : sourceParams.map((param) => param.type)
    const params = types.map((type, index) => ({
      name: sourceParams[index]?.name || `arg${index}`,
      type,
    }))
    return {
      exportName,
      moonName,
      params,
      ret: fromMbti?.ret ?? fromSource?.ret ?? 'Unit',
    }
  })

  return { exports, opaqueTypes: collectOpaqueTypes(mbti, joined) }
}

export function isJsIdentifier(name: string): boolean {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)
}

function readPackageSources(dir: string): string[] {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.mbt'))
    .filter((entry) => !/_test\.mbt$|_wbtest\.mbt$/.test(entry.name))
    .map((entry) => {
      try {
        return fs.readFileSync(path.join(dir, entry.name), 'utf8')
      } catch {
        return ''
      }
    })
}

function parseMbtiFunctions(mbti: string): Map<string, SourceFn> {
  const result = new Map<string, SourceFn>()
  for (const line of mbti.split(/\r?\n/)) {
    const match = /^pub fn ([A-Za-z_]\w*)(?:<[^>]*>)?\((.*)\)\s*->\s*(.+)$/.exec(line.trim())
    if (!match) continue
    result.set(match[1], {
      params: splitTopLevel(match[2]).map((param, index) => {
        const withName = /^([A-Za-z_]\w*)\s*:\s*(.+)$/.exec(param.trim())
        return withName
          ? { name: withName[1], type: withName[2].trim() }
          : { name: `arg${index}`, type: param.trim() }
      }),
      ret: match[3].trim(),
    })
  }
  return result
}

function parseSourceFunction(source: string, moonName: string): SourceFn | null {
  const re = new RegExp(`(?:^|[\\s;])(?:pub\\s+)?fn\\s+${moonName}\\s*(?:<[^>]*>)?\\s*\\(`)
  const start = re.exec(source)
  if (!start) return null
  const openIndex = source.indexOf('(', start.index)
  if (openIndex < 0) return null
  let depth = 0
  let closeIndex = -1
  for (let i = openIndex; i < source.length; i += 1) {
    const ch = source[i]
    if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) {
        closeIndex = i
        break
      }
    }
  }
  if (closeIndex < 0) return null
  const rawParams = source.slice(openIndex + 1, closeIndex)
  const rest = source.slice(closeIndex + 1)
  const retMatch = /^\s*->\s*([^{}\n]+)/.exec(rest)
  return {
    params: splitTopLevel(rawParams)
      .map((param) => param.trim())
      .filter(Boolean)
      .map((param, index) => {
        const noDefault = param.split('=')[0]?.trim() ?? param
        const match = /^\??(?:mut\s+)?([A-Za-z_]\w*)\s*:\s*(.+)$/.exec(noDefault)
        return match
          ? { name: match[1], type: match[2].trim() }
          : { name: `arg${index}`, type: noDefault }
      }),
    ret: retMatch ? retMatch[1].trim() : 'Unit',
  }
}

function collectOpaqueTypes(mbti: string, source: string): string[] {
  const names = new Set<string>()
  const re = /\bpub(?:\(all\))?\s+(?:struct|enum)\s+([A-Za-z_]\w*)/g
  for (const text of [mbti, source]) {
    for (const match of text.matchAll(re)) names.add(match[1])
  }
  return [...names].toSorted()
}

function splitTopLevel(text: string): string[] {
  const parts: string[] = []
  let depth = 0
  let current = ''
  for (const ch of text) {
    if (ch === '[' || ch === '(' || ch === '{' || ch === '<') depth += 1
    else if (ch === ']' || ch === ')' || ch === '}' || ch === '>') depth -= 1
    if (ch === ',' && depth === 0) {
      parts.push(current)
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim()) parts.push(current)
  return parts
}

interface GenericType {
  base: string
  args: string[]
}

function parseGeneric(type: string): GenericType {
  const bracket = type.indexOf('[')
  if (bracket < 0 || !type.endsWith(']')) return { base: type.trim(), args: [] }
  const base = type.slice(0, bracket).trim()
  const inner = type.slice(bracket + 1, -1)
  return { base, args: splitTopLevel(inner).map((arg) => arg.trim()) }
}

/** §11.4 mbti → TS mapping table. */
export function tsType(type: string, opaqueTypes: ReadonlySet<string>): string {
  const trimmed = type.trim().replace(/^\?/, '')
  if (!trimmed) return 'unknown'
  const { base, args } = parseGeneric(trimmed)
  const arg = (index: number) => tsType(args[index] ?? '', opaqueTypes)

  switch (base) {
    case 'Int':
    case 'Int32':
    case 'UInt':
    case 'UInt32':
    case 'Int16':
    case 'UInt16':
    case 'Byte':
      return 'number'
    case 'Int64':
    case 'UInt64':
      return 'bigint'
    case 'Double':
    case 'Float':
      return 'number'
    case 'Bool':
      return 'boolean'
    case 'String':
      return 'string'
    case 'Char':
      return 'string'
    case 'Unit':
      return 'void'
    case 'Bytes':
      return 'Uint8Array'
    case 'Array':
    case 'FixedArray':
      return unionWrap(arg(0)) + '[]'
    case 'Option':
      return `${unionWrap(arg(0))} | undefined`
    case 'Result':
      return `{ ok: ${arg(0)} } | { err: ${arg(1)} }`
    case 'Map':
    case 'HashMap':
      return `Map<${arg(0)}, ${arg(1)}>`
    default:
      if (opaqueTypes.has(base)) return base
      return 'unknown'
  }
}

function unionWrap(type: string): string {
  return type.includes(' | ') ? `(${type})` : type
}

export interface DtsEntryBase {
  /** The name in moon.mod, e.g. "itang/vite-moonbit" */
  moduleName: string
  /** Package path relative to the module root */
  pkgPath: string
}

/** The js backend reuses the official d.ts emitted by moon; the wasm-gc backend is generated from mbti. */
export type DtsEntry =
  | (DtsEntryBase & { kind: 'js'; declarations: string })
  | (DtsEntryBase & { kind: 'wasm-gc'; api: PackageApi })

/** Import specifier of a package; the module root package has no path suffix. */
export function packageSpecifier(moduleName: string, pkgPath: string): string {
  return pkgPath ? `${moduleName}/${pkgPath}` : moduleName
}

/** Generate the ambient `.d.ts` (§11.3): declared by bare module name so application code can import directly. */
export function emitDts(entries: DtsEntry[], moonbitDeclarations?: string): string {
  const blocks = entries.flatMap((entry) => {
    const specifier = packageSpecifier(entry.moduleName, entry.pkgPath)
    return [
      entry.kind === 'js'
        ? emitJsPackageBlock(specifier, entry.declarations)
        : emitPackageBlock(specifier, entry.api),
      emitUrlBlock(specifier, '?url'),
      emitUrlBlock(specifier, '?raw'),
    ].filter(Boolean)
  })
  return [
    '// Generated by vite-plugin-moonbit. DO NOT EDIT.',
    '// The js backend reuses the official .d.ts emitted by moon build; the wasm-gc backend is generated from pkg.generated.mbti.',
    '',
    ...(moonbitDeclarations ? [emitMoonbitNamespace(moonbitDeclarations)] : []),
    ...blocks,
    'declare module "virtual:moonbit/env" {',
    '  const env: {',
    '    backend: string',
    '    profile: string',
    '    packages: string[]',
    '    hashes: Record<string, string>',
    '  }',
    '  export default env',
    '}',
    '',
  ].join('\n')
}

/** Wrap the official moonbit.d.ts in a global namespace so package declarations can reference types such as MoonBit.Int. */
function emitMoonbitNamespace(source: string): string {
  const body = source
    .split(/\r?\n/)
    .filter((line) => !/^\s*import\b/.test(line))
    .join('\n')
    .trim()
  return ['declare namespace MoonBit {', indent(body), '}', ''].join('\n')
}

/** Inline the official <pkg>.d.ts into an ambient module after removing moonbit imports. */
function emitJsPackageBlock(specifier: string, declarations: string): string {
  const body = declarations
    .split(/\r?\n/)
    .filter((line) => !/^\s*import\s+type\b/.test(line))
    .join('\n')
    .trim()
  if (!body) return ''
  return [`declare module ${JSON.stringify(specifier)} {`, indent(body), '}', ''].join('\n')
}

function indent(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => (line.trim() ? `  ${line}` : line))
    .join('\n')
}

function emitUrlBlock(specifier: string, query: '?url' | '?raw'): string {
  if (query === '?url') {
    return [
      `declare module ${JSON.stringify(`${specifier}?url`)} {`,
      '  const url: string',
      '  export default url',
      '}',
      '',
    ].join('\n')
  }
  return [
    `declare module ${JSON.stringify(`${specifier}?raw`)} {`,
    '  const source: string',
    '  export default source',
    '}',
    '',
  ].join('\n')
}

function emitPackageBlock(specifier: string, api: PackageApi): string {
  const opaque = new Set(api.opaqueTypes)
  const lines: string[] = []
  lines.push(`declare module ${JSON.stringify(specifier)} {`)
  if (api.opaqueTypes.length > 0) {
    lines.push('  declare const __opaque: unique symbol')
    lines.push('')
  }
  for (const name of api.opaqueTypes) {
    lines.push(`  export interface ${name} { readonly [__opaque]: never }`)
  }
  if (api.opaqueTypes.length > 0 && api.exports.length > 0) lines.push('')
  for (const fn of api.exports) {
    if (!isJsIdentifier(fn.exportName)) {
      lines.push(`  // Skipped export with an invalid JS identifier: ${JSON.stringify(fn.exportName)}`)
      continue
    }
    const params = fn.params
      .map((param, index) => {
        const name = isJsIdentifier(param.name) ? param.name : `arg${index}`
        return `${name}: ${tsType(param.type, opaque)}`
      })
      .join(', ')
    lines.push(`  export function ${fn.exportName}(${params}): ${tsType(fn.ret, opaque)}`)
  }
  if (api.exports.length === 0) {
    lines.push('  // This package has no functions exported with #export_name')
  }
  lines.push('}')
  lines.push('')
  return lines.join('\n')
}

/** Write the file; return false when the content is unchanged. */
export function writeDts(file: string, content: string): boolean {
  if (fs.existsSync(file)) {
    const previous = fs.readFileSync(file, 'utf8')
    if (previous === content) return false
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(temp, content, 'utf8')
  try {
    fs.renameSync(temp, file)
  } catch (error) {
    fs.rmSync(temp, { force: true })
    throw error
  }
  return true
}
