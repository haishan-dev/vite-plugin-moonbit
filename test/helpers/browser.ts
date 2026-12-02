import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { freePort, stopProcess } from './process.js'

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter((candidate): candidate is string => Boolean(candidate))

/** Locate a headless-capable Chrome/Edge binary, or null when none is installed. */
export function findChrome(): string | null {
  return CHROME_CANDIDATES.find((candidate) => fs.existsSync(candidate)) ?? null
}

export interface BrowserSession {
  /** Evaluate an expression in the page and return its JSON value. */
  evaluate: (expression: string) => Promise<unknown>
  /** Number of CDP events of a given method observed since navigation. */
  countEvent: (method: string) => number
}

export type BrowserResult<T> = { skipped: string } | { value: T }

/**
 * Minimal zero-dependency CDP client: launch headless Chrome/Edge, navigate to `url`,
 * then run `checks`. Returns `{ skipped }` when no browser is available so callers can skip.
 */
export async function withBrowser<T>(
  url: string,
  checks: (session: BrowserSession) => Promise<T>,
): Promise<BrowserResult<T>> {
  const chrome = findChrome()
  if (!chrome) return { skipped: '未找到 Chrome/Edge 浏览器' }
  if (typeof WebSocket === 'undefined') return { skipped: '当前 Node 缺少全局 WebSocket' }

  const port = await freePort()
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-moonbit-chrome-'))
  const proc = spawn(
    chrome,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--remote-allow-origins=*',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      'about:blank',
    ],
    { stdio: 'ignore', windowsHide: true },
  )

  try {
    const target = await waitForTarget(port)
    const ws = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true })
      ws.addEventListener('error', () => reject(new Error('Chrome CDP WebSocket failed')), {
        once: true,
      })
    })

    let nextId = 0
    const pending = new Map<
      number,
      { resolve: (result: unknown) => void; reject: (error: Error) => void }
    >()
    const listeners = new Map<string, ((params: unknown) => void)[]>()
    const counters = new Map<string, number>()

    ws.addEventListener('message', (event) => {
      const message = JSON.parse(
        typeof event.data === 'string' ? event.data : String(event.data),
      ) as {
        id?: number
        result?: unknown
        error?: { message: string }
        method?: string
        params?: unknown
      }
      if (message.id && pending.has(message.id)) {
        const { resolve, reject } = pending.get(message.id)!
        pending.delete(message.id)
        if (message.error) reject(new Error(message.error.message))
        else resolve(message.result)
        return
      }
      if (!message.method) return
      counters.set(message.method, (counters.get(message.method) ?? 0) + 1)
      for (const listener of listeners.get(message.method) ?? []) listener(message.params)
    })

    const send = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<unknown>((resolve, reject) => {
        const id = ++nextId
        pending.set(id, { resolve, reject })
        ws.send(JSON.stringify({ id, method, params }))
      })
    const once = (method: string, timeoutMs = 20_000) =>
      new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`等待 CDP 事件 ${method} 超时`)),
          timeoutMs,
        )
        const listener = (params: unknown) => {
          clearTimeout(timer)
          listeners.set(
            method,
            (listeners.get(method) ?? []).filter((item) => item !== listener),
          )
          resolve(params)
        }
        listeners.set(method, [...(listeners.get(method) ?? []), listener])
      })

    await send('Page.enable')
    await send('Runtime.enable')
    const loaded = once('Page.loadEventFired')
    await send('Page.navigate', { url })
    await loaded

    const evaluate = async (expression: string): Promise<unknown> => {
      const result = (await send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      })) as { exceptionDetails?: { text?: string }; result: { value?: unknown } }
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.text ?? '页面脚本执行异常')
      }
      return result.result.value
    }

    const value = await checks({
      evaluate,
      countEvent: (method) => counters.get(method) ?? 0,
    })
    return { value }
  } finally {
    await stopProcess(proc)
    await new Promise((resolve) => setTimeout(resolve, 300))
    fs.rmSync(profile, { recursive: true, force: true })
  }
}

async function waitForTarget(
  port: number,
  timeoutMs = 20_000,
): Promise<{ webSocketDebuggerUrl: string }> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, {
        method: 'PUT',
      })
      if (response.ok) return (await response.json()) as { webSocketDebuggerUrl: string }
    } catch {
      // Chrome is not ready yet
    }
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  throw new Error('无法创建 Chrome 调试目标')
}

/** Re-exported so tests can allocate their own CDP port when needed. */
export { freePort } from './process.js'
