import type { Logger as ViteLogger } from 'vite'
import { isAbsolute, relative, resolve } from 'node:path'

export const PREFIX = '[vite-plugin-moonbit]'

export type LogLevel = 'silent' | 'info' | 'debug'

export interface MooncLogger {
  info(message: string): void
  debug(message: string): void
  warn(message: string): void
  error(message: string): void
}

/** 统一前缀的日志器；dev/build 均可复用，silent 时只保留 error。 */
export function createLogger(level: LogLevel, viteLogger?: ViteLogger): MooncLogger {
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

/** 把 moon 的 diagnostic 格式化为 `file:line:col level[code]: message`。 */
export function formatDiagnostics(
  diagnostics: MoonDiagnostic[],
  baseDirs: string[],
): string {
  if (diagnostics.length === 0) return `${PREFIX} MoonBit 构建失败（无诊断信息）`
  return diagnostics
    .map((d) => {
      const loc = formatLoc(d.loc)
      const code = d.error_code === undefined ? '' : `[${d.error_code}]`
      const level = d.level === 'warning' ? 'warning' : (d.level || 'error')
      const file = shortenPath(d.path, baseDirs)
      const head = `${file}${loc ? `:${loc}` : ''} ${level}${code}: ${d.message}`
      return `${PREFIX} ${head}`
    })
    .join('\n')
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
