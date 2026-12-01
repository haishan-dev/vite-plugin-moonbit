import fs from 'node:fs'
import path from 'node:path'
import type { PackageMeta } from './workspace.js'

export interface ExportedFn {
  /** JS 侧导出名（#export_name） */
  exportName: string
  /** MoonBit 函数名 */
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

/** mbti + 源码 #export_name → 可导出的函数列表与不透明类型集合（§11.2）。 */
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
  return [...names].sort()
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

/** §11.4 mbti → TS 映射表。 */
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
  /** moon.mod 的 name，如 "itang/vite-moonc" */
  moduleName: string
  /** 相对模块根的包路径 */
  pkgPath: string
  /** 旧 API `virtual:moonbit/<pkg>` 的包路径（仅主模块） */
  legacyPkgPath?: string
}

/** js 后端复用 moon 产出的官方 d.ts；wasm-gc 后端由 mbti 生成。 */
export type DtsEntry =
  | (DtsEntryBase & { kind: 'js'; declarations: string })
  | (DtsEntryBase & { kind: 'wasm-gc'; api: PackageApi })

/** 生成 ambient `.d.ts`（§11.3）：按裸模块名声明，业务代码可直接 import。 */
export function emitDts(entries: DtsEntry[], moonbitDeclarations?: string): string {
  const blocks = entries.flatMap((entry) => {
    const specifier = `${entry.moduleName}/${entry.pkgPath}`
    const legacySpecifier = entry.legacyPkgPath
      ? `virtual:moonbit/${entry.legacyPkgPath}`
      : ''
    const list =
      entry.kind === 'js'
        ? [
            emitJsPackageBlock(specifier, entry.declarations),
            legacySpecifier ? emitJsPackageBlock(legacySpecifier, entry.declarations) : '',
          ]
        : [
            emitPackageBlock(specifier, entry.api),
            legacySpecifier ? emitPackageBlock(legacySpecifier, entry.api) : '',
          ]
    list.push(emitUrlBlock(specifier, '?url'))
    list.push(emitUrlBlock(specifier, '?raw'))
    return list.filter(Boolean)
  })
  return [
    '// Generated by vite-plugin-moonbit. DO NOT EDIT.',
    '// js 后端复用 moon build 产出的官方 .d.ts；wasm-gc 后端由 pkg.generated.mbti 生成。',
    '',
    ...(moonbitDeclarations ? [emitMoonbitNamespace(moonbitDeclarations)] : []),
    ...blocks,
    'declare module "virtual:moonbit/*?url" {',
    '  const url: string',
    '  export default url',
    '}',
    '',
    'declare module "virtual:moonbit/*?raw" {',
    '  const source: string',
    '  export default source',
    '}',
    '',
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

/** 官方 moonbit.d.ts 作为全局命名空间，供各包声明引用 MoonBit.Int 等类型。 */
function emitMoonbitNamespace(source: string): string {
  const body = source
    .split(/\r?\n/)
    .filter((line) => !/^\s*import\b/.test(line))
    .join('\n')
    .trim()
  return ['declare namespace MoonBit {', indent(body), '}', ''].join('\n')
}

/** 官方 <pkg>.d.ts 去掉 moonbit 引用后内联到 ambient module 中。 */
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
      lines.push(`  // 跳过非法 JS 标识符导出名：${JSON.stringify(fn.exportName)}`)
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
    lines.push('  // 该包没有 #export_name 导出的函数')
  }
  lines.push('}')
  lines.push('')
  return lines.join('\n')
}

/** 写入文件，内容未变化时返回 false。 */
export function writeDts(file: string, content: string): boolean {
  if (fs.existsSync(file)) {
    const previous = fs.readFileSync(file, 'utf8')
    if (previous === content) return false
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content, 'utf8')
  return true
}
