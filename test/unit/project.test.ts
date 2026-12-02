import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { normalizeOptions } from '../../src/options.js'
import { MoonProject, splitSpecifier } from '../../src/project.js'

const roots: string[] = []
function createProjectDir(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-moonbit-proj-'))
  roots.push(dir)
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(dir, rel)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
  }
  return dir
}
afterAll(() => {
  for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true })
})

const baseFiles: Record<string, string> = {
  'moon.mod': 'name = "itang/hello_lib"\nsource = "src"\n',
  'package.json': JSON.stringify({ moonbit: { dependencies: { 'itang/hello_lib': 'local:.' } } }),
  'src/moon.pkg': 'pkgtype(kind: "foreign_library")\n',
  'src/hello_mbt/moon.pkg': 'pkgtype(kind: "foreign_library")\n',
  'src/lib/moon.pkg': '\n',
}

describe('splitSpecifier', () => {
  it('拆分 query 与 hash', () => {
    expect(splitSpecifier('m/pkg')).toEqual({ bare: 'm/pkg', query: '' })
    expect(splitSpecifier('m/pkg?url')).toEqual({ bare: 'm/pkg', query: 'url' })
    expect(splitSpecifier('m/pkg?raw#x')).toEqual({ bare: 'm/pkg', query: 'raw#x' })
  })
})

describe('MoonProject', () => {
  const dir = createProjectDir(baseFiles)
  const project = new MoonProject({ root: dir, options: normalizeOptions() })

  it('注册 package.json 中的本地模块', () => {
    expect(project.modules).toHaveLength(1)
    expect(project.modules[0]?.name).toBe('itang/hello_lib')
    expect(project.modules[0]?.root).toBe(dir)
    expect(project.getModule('itang/hello_lib')).toBe(project.modules[0])
  })

  it('解析裸导入（含 ?url / ?raw）', () => {
    const resolved = project.resolveImport('itang/hello_lib/hello_mbt')
    expect(resolved?.pkgPath).toBe('hello_mbt')
    expect(resolved?.specifier).toBe('itang/hello_lib/hello_mbt')
    expect(project.resolveImport('itang/hello_lib/hello_mbt?url')?.specifier).toBe(
      'itang/hello_lib/hello_mbt',
    )
    expect(project.resolveImport('itang/hello_lib')?.pkgPath).toBe('')
  })

  it('未知模块返回 null，未知包报错', () => {
    expect(project.resolveImport('other/module')).toBeNull()
    expect(() => project.resolveImport('itang/hello_lib/nope')).toThrow(/Package "nope" not found/)
    expect(() => project.resolveImport('itang/hello_lib/')).toThrow(/Import a concrete package/)
  })

  it('allPackages 只包含 foreign_library', () => {
    expect(project.allPackages().map((entry) => entry.pkgPath).sort()).toEqual([
      '',
      'hello_mbt',
    ])
  })

  it('findModuleForFile / isMoonSource', () => {
    expect(project.findModuleForFile(path.join(dir, 'src', 'hello_mbt', 'hello.mbt'))?.name).toBe(
      'itang/hello_lib',
    )
    expect(project.isMoonSource(path.join(dir, 'src', 'hello_mbt', 'hello.mbt'))).toBe(true)
    expect(project.isMoonSource(path.join(dir, 'src', 'App.tsx'))).toBe(false)
    expect(project.moduleRoots()).toEqual([dir])
  })
})

describe('MoonProject 校验', () => {
  it('依赖名与 moon.mod 不一致时报错', () => {
    const dir = createProjectDir({
      'moon.mod': 'name = "actually/other"\nsource = "src"\n',
      'package.json': JSON.stringify({ moonbit: { dependencies: { 'itang/hello_lib': 'local:.' } } }),
      'src/moon.pkg': 'pkgtype(kind: "foreign_library")\n',
    })
    expect(() => new MoonProject({ root: dir, options: normalizeOptions() })).toThrow(
      /must be identical/,
    )
  })

  it('拒绝非本地依赖', () => {
    const dir = createProjectDir({
      'moon.mod': 'name = "itang/hello_lib"\nsource = "src"\n',
      'package.json': JSON.stringify({ moonbit: { dependencies: { 'itang/hello_lib': 'mooncakes:1.0.0' } } }),
      'src/moon.pkg': 'pkgtype(kind: "foreign_library")\n',
    })
    expect(() => new MoonProject({ root: dir, options: normalizeOptions() })).toThrow(
      /only supports local paths/,
    )
  })
})
