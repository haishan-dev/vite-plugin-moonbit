import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
export const exampleRoot = path.join(repoRoot, 'examples', 'vite-react-moonbit')

const EXCLUDED_DIRS = new Set(['node_modules', 'dist', '_build', '.mooncakes', '.vite', '.vite-temp'])
const EXCLUDED_PREFIXES = ['.chrome-profile']

/** Copy the example sources into `dest`, skipping generated outputs. */
export function copyExample(dest: string): void {
  fs.cpSync(exampleRoot, dest, {
    recursive: true,
    filter: (source) => {
      const rel = path.relative(exampleRoot, source)
      if (!rel) return true
      const segments = rel.split(path.sep)
      if (EXCLUDED_DIRS.has(segments[0]!)) return false
      if (EXCLUDED_PREFIXES.some((prefix) => segments[0]!.startsWith(prefix))) return false
      // Generated declaration file: tests assert it is produced again
      if (rel === path.join('src', 'moonbit-env.d.ts')) return false
      return true
    },
  })
}

export interface Fixture {
  dir: string
  cleanup: () => void
}

export interface FixtureOptions {
  /** Skip the prewarmed `.mooncakes` so the fixture exercises a real first dependency install. */
  emptyMooncakes?: boolean
}

/**
 * Copy the example project into a fresh OS temp directory and link the repo's
 * node_modules into it. Generated build outputs are excluded, so every fixture
 * still builds from scratch; dependency archives come from the seed prepared by
 * global-setup (unless `emptyMooncakes` is set).
 */
export function createFixture(options: FixtureOptions = {}): Fixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-moonbit-test-'))
  copyExample(dir)

  if (!options.emptyMooncakes) {
    const seed = process.env.VITE_MOONBIT_MOONCAKES_SEED
    if (seed && fs.existsSync(seed)) {
      fs.cpSync(seed, path.join(dir, '.mooncakes'), { recursive: true })
    }
  }

  fs.symlinkSync(
    path.join(repoRoot, 'node_modules'),
    path.join(dir, 'node_modules'),
    process.platform === 'win32' ? ('junction' as const) : ('dir' as const),
  )

  const cleanup = () => {
    const link = path.join(dir, 'node_modules')
    try {
      fs.unlinkSync(link)
    } catch {
      // Already removed
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
  }
  return { dir, cleanup }
}

export { repoRoot }
