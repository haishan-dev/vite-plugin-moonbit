import type { Logger as ViteLogger } from 'vite'
import { isAbsolute, relative, resolve } from 'node:path'

export const PREFIX = '[vite-plugin-moonbit]'

export type LogLevel = 'silent' | 'info' | 'debug'

export interface MoonBitLogger {
  info(message: string): void
  debug(message: string): void
  warn(message: string): void
  error(message: string): void
}

/** 统一前缀的日志器；dev/build 均可复用，silent 时只保留 error。 */
export function createLogger(level: LogLevel, viteLogger?: ViteLogger): MoonBitLogger {
  const info = (message: string) => {
    if (level === 'silent') return
    if (viteLogger) viteLogger.info(`${PREFIX} ${message}`)
    else console.log(`${PREFIX} ${message}`)
  }
  return {
    info,
    debug(message: string) {
      if (level !== 'debug') return
      if (viteLogger) viteLogger.info(`${PREFIX} ${message}`)
      else console.log(`${PREFIX} ${message}`)
    },
    warn(message: string) {
      if (level === 'silent') return
      if (viteLogger) viteLogger.warn(`${PREFIX} ${message}`)
      else console.warn(`${PREFIX} ${message}`)
    },
    error(message: string) {
      if (viteLogger) viteLogger.error(`${PREFIX} ${message}`)
      else console.error(`${PREFIX} ${message}`)
    },
  }
}

export interface MoonDiagnostic {
  level: string
  error_code?: number
  path?: string
  loc?: string
  message: string
  context?: string
}

/** 把 moon 的 diagnostic 格式化为 `file:line:col level[code]: message`（不含日志前缀）。 */
export function formatDiagnostics(
  diagnostics: MoonDiagnostic[],
  baseDirs: string[],
): string {
  return diagnostics
    .map((d) => {
      const loc = formatLoc(d.loc)
      const code = d.error_code === undefined ? '' : `[${d.error_code}]`
      const level = d.level === 'warning' ? 'warning' : (d.level || 'error')
      const file = shortenPath(d.path, baseDirs)
      return `${file}${loc ? `:${loc}` : ''} ${level}${code}: ${d.message}`
    })
    .join('\n')
}

export interface BuildFailureLike {
  diagnostics: MoonDiagnostic[]
  stderr: string
  exitCode: number | null
  command: string
}

/**
 * 构建失败的可读信息：优先结构化诊断；moon 的致命错误（依赖下载、路径不存在、
 * 文件锁冲突等）只写 stderr，此时直接透出 stderr，避免只剩“无诊断信息”。
 */
export function formatBuildFailure(result: BuildFailureLike, baseDirs: string[]): string {
  if (result.diagnostics.length > 0) return formatDiagnostics(result.diagnostics, baseDirs)
  const header = `MoonBit build failed (exit ${result.exitCode ?? 'null'}): ${result.command}`
  const detail = result.stderr.trim()
  if (detail) return `${header}\n${detail}`
  return `${header}\nNo moon output was captured; run the command above manually to see the cause`
}

function formatLoc(loc?: string): string {
  if (!loc) return ''
  const first = loc.split('-')[0]?.trim() ?? ''
  return first.replace(/^(\d+):(\d+)$/, '$1:$2')
}

function shortenPath(file: string | undefined, baseDirs: string[]): string {
  if (!file) return '<unknown>'
  const abs = isAbsolute(file) ? file : resolve(file)
  for (const base of baseDirs) {
    const rel = relative(base, abs)
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel.replace(/\\/g, '/')
  }
  return abs.replace(/\\/g, '/')
}
