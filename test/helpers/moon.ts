import { spawnSync } from 'node:child_process'

/** Raw `moon version` output, or null when the toolchain is missing. */
export function moonVersion(): string | null {
  const result = spawnSync('moon', ['version'], { encoding: 'utf8', windowsHide: true })
  if (result.status !== 0) return null
  return (result.stdout ?? '').trim() || null
}

export function hasMoon(): boolean {
  return moonVersion() !== null
}
