import { spawn, type ChildProcess } from 'node:child_process'
import net from 'node:net'

/** Ask the OS for an unused TCP port. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('failed to allocate a port')))
        return
      }
      const { port } = address
      server.close(() => resolve(port))
    })
  })
}

/** Poll a URL until the server answers (any HTTP status) or the timeout elapses. */
export async function waitForHttp(url: string, timeoutMs = 45_000): Promise<Response> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url)
      if (response.ok || response.status === 404) return response
    } catch (error) {
      lastError = error
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error(
    `waitForHttp timed out for ${url}${lastError ? `: ${String(lastError)}` : ''}`,
  )
}

/** Terminate a child process and its descendants. */
export async function stopProcess(child: ChildProcess | null | undefined): Promise<void> {
  if (!child || child.exitCode !== null) return
  if (process.platform === 'win32') {
    await new Promise<void>((resolve) => {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
        stdio: 'ignore',
      })
      killer.on('close', () => resolve())
      killer.on('error', () => resolve())
    })
    return
  }
  child.kill('SIGKILL')
}
