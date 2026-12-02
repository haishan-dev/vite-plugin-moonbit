/** Poll `fn` until `done` returns true, or throw after `timeoutMs`. */
export async function pollUntil<T>(
  fn: () => Promise<T> | T,
  done: (value: T) => boolean,
  options: { timeoutMs?: number; intervalMs?: number; label?: string } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 60_000
  const intervalMs = options.intervalMs ?? 150
  const deadline = Date.now() + timeoutMs
  let last: T | undefined
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      last = await fn()
      if (done(last)) return last
    } catch (error) {
      lastError = error
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  const label = options.label ? ` (${options.label})` : ''
  const detail = lastError ? `: ${String(lastError)}` : last === undefined ? '' : `: ${String(last)}`
  throw new Error(`pollUntil timed out after ${timeoutMs}ms${label}${detail}`)
}
