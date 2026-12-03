import fs from 'node:fs'
import path from 'node:path'
import { moonbitError } from './options.js'
import { normalizePath } from './workspace.js'

export interface DiscoveredModule {
  /** Directory containing moon.mod */
  root: string
  /** moon build cwd: the module root, or the workspace root for moon.work members */
  unitRoot: string
  /** Human-readable origin, used for logs and error messages */
  source: string
}

export interface DiscoveryResult {
  modules: DiscoveredModule[]
  warnings: string[]
}

export interface DiscoveryOptions {
  viteRoot: string
  roots: string[]
}

/**
 * Discover MoonBit modules from the configured roots.
 *
 * Each root is searched upward for moon.work / moon.mod, bounded by the repository root
 * (nearest ancestor containing .git) or the filesystem root. A workspace wins over a single
 * module when the nearest moon.mod is one of its members (including "." as the workspace root).
 */
export function discoverModules(options: DiscoveryOptions): DiscoveryResult {
  const modules = new Map<string, DiscoveredModule>()
  const warnings: string[] = []

  for (const raw of options.roots) {
    const start = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(options.viteRoot, raw)
    let stat: fs.Stats
    try {
      stat = fs.statSync(start)
    } catch {
      throw moonbitError(`options.roots contains a path that does not exist: ${normalizePath(start)}`)
    }
    if (!stat.isDirectory()) {
      throw moonbitError(`options.roots must point to directories: ${normalizePath(start)}`)
    }
    for (const found of resolveStart(start, raw, warnings)) {
      const key = canonicalPath(found.root)
      const module = { ...found, root: path.resolve(found.root) }
      const existing = modules.get(key)
      if (!existing) {
        modules.set(key, module)
        continue
      }
      // Prefer the workspace build root when the same module is also discovered as a standalone root
      const existingIsStandalone = samePath(existing.unitRoot, existing.root)
      const foundIsWorkspace = !samePath(module.unitRoot, module.root)
      if (existingIsStandalone && foundIsWorkspace) modules.set(key, module)
    }
  }

  return { modules: [...modules.values()], warnings }
}

function resolveStart(start: string, raw: string, warnings: string[]): DiscoveredModule[] {
  const boundary = repoBoundary(start)
  const { mod, work } = locate(start, boundary)

  if (work) {
    const workspaceModules = readWorkspace(work, raw, warnings)
    const modIsMember =
      mod === undefined || samePath(mod, work) || workspaceModules.some((item) => samePath(item.root, mod))
    if (modIsMember) return workspaceModules
  }

  if (mod) {
    return [{ root: mod, unitRoot: mod, source: `options.roots["${raw}"] → moon.mod` }]
  }

  throw moonbitError(
    `Could not find moon.work or moon.mod from ${normalizePath(start)} up to ${normalizePath(boundary)}; check options.roots`,
  )
}

/** Walk upward from start, collecting the nearest moon.mod and moon.work within the boundary. */
function locate(start: string, boundary: string): { mod?: string; work?: string } {
  let dir = path.resolve(start)
  let mod: string | undefined
  let work: string | undefined
  for (;;) {
    if (!mod && fs.existsSync(path.join(dir, 'moon.mod'))) mod = dir
    if (!work && fs.existsSync(path.join(dir, 'moon.work'))) work = dir
    if (samePath(dir, boundary)) break
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return { mod, work }
}

/** The nearest ancestor containing .git, or the filesystem root when the project is not in a repository. */
function repoBoundary(start: string): string {
  let dir = path.resolve(start)
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) return path.parse(dir).root
    dir = parent
  }
}

function readWorkspace(workDir: string, raw: string, warnings: string[]): DiscoveredModule[] {
  const members = readMembers(path.join(workDir, 'moon.work'))
  const result: DiscoveredModule[] = []
  const seen = new Set<string>()
  let includesRoot = false

  for (const member of members) {
    const dir = path.resolve(workDir, member)
    if (samePath(dir, workDir)) includesRoot = true
    if (!fs.existsSync(path.join(dir, 'moon.mod'))) {
      throw moonbitError(
        `moon.work member "${member}" (${normalizePath(dir)}) does not contain moon.mod`,
      )
    }
    const key = canonicalPath(dir)
    if (seen.has(key)) continue
    seen.add(key)
    result.push({
      root: dir,
      unitRoot: workDir,
      source: `options.roots["${raw}"] → moon.work member "${member}"`,
    })
  }

  if (fs.existsSync(path.join(workDir, 'moon.mod')) && !includesRoot) {
    warnings.push(
      `moon.work does not list "." in members, so the workspace root module (${normalizePath(workDir)}) is not exposed; run "moon work use ." or add "." to members`,
    )
  }

  return result
}

function readMembers(file: string): string[] {
  const text = fs.readFileSync(file, 'utf8')
  const match = /members\s*=\s*\[([\s\S]*?)\]/.exec(text)
  if (!match) {
    throw moonbitError(`Failed to parse ${normalizePath(file)}: expected members = [...]`)
  }
  const members = [...match[1].matchAll(/"([^"]*)"/g)].map((item) => item[1])
  if (members.length === 0) {
    throw moonbitError(`${normalizePath(file)} does not declare any workspace members`)
  }
  return members
}

/** Normalize a path for identity comparisons (resolves symlinks and Windows casing when possible). */
export function canonicalPath(value: string): string {
  const resolved = path.resolve(value)
  try {
    return fs.realpathSync.native(resolved)
  } catch {
    return resolved
  }
}

export function samePath(a: string, b: string): boolean {
  const normalize = (value: string) => {
    const canonical = canonicalPath(value)
    return process.platform === 'win32' ? canonical.toLowerCase() : canonical
  }
  return normalize(a) === normalize(b)
}
