import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { normalizeOptions } from '../../src/options.js'
import { MoonProject, splitSpecifier } from '../../src/project.js'

const dirs: string[] = []
function createProjectDir(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-moonbit-proj-'))
  dirs.push(dir)
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(dir, rel)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
  }
  return dir
}
afterAll(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
})

const baseFiles: Record<string, string> = {
  'moon.mod': 'name = "itang/hello_lib"\nsource = "src"\n',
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

  it('从 moon.mod 自动发现模块（无需 package.json）', () => {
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
    expect(project.allPackages().map((entry) => entry.pkgPath).toSorted()).toEqual([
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
    expect(project.unitRoots()).toEqual([dir])
  })
})

describe('MoonProject workspace 发现', () => {
  it('moon.work 的成员共享 workspace 构建根，根模块通过 "." 注册', () => {
    const dir = createProjectDir({
      'moon.work': 'members = [".", "./mod_b"]\n',
      'moon.mod': 'name = "poc/root"\nsource = "src"\n',
      'src/moon.pkg': 'pkgtype(kind: "foreign_library")\n',
      'mod_b/moon.mod': 'name = "poc/b"\nsource = "src"\n',
      'mod_b/src/foo/moon.pkg': 'pkgtype(kind: "foreign_library")\n',
    })
    const project = new MoonProject({ root: dir, options: normalizeOptions() })
    expect(project.modules.map((module) => module.name).toSorted()).toEqual(['poc/b', 'poc/root'])
    expect(project.unitRoots()).toEqual([dir])
    expect(project.getModule('poc/b')?.workspace.buildArg(dir, 'foo')).toBe('mod_b/src/foo')
    expect(project.getModule('poc/root')?.workspace.buildArg(dir, '')).toBe('src')
  })

  it('workspace 根 moon.mod 未列入 members 时给出警告', () => {
    const dir = createProjectDir({
      'moon.work': 'members = ["./mod_b"]\n',
      'moon.mod': 'name = "poc/root"\nsource = "src"\n',
      'src/moon.pkg': 'pkgtype(kind: "foreign_library")\n',
      'mod_b/moon.mod': 'name = "poc/b"\nsource = "src"\n',
      'mod_b/src/foo/moon.pkg': 'pkgtype(kind: "foreign_library")\n',
    })
    const project = new MoonProject({ root: dir, options: normalizeOptions() })
    expect(project.modules.map((module) => module.name)).toEqual(['poc/b'])
    expect(project.warnings[0]).toMatch(/does not list "\." in members/)
  })
})

describe('MoonProject 多 roots', () => {
  it('合并多个 roots 发现的模块', () => {
    const dir = createProjectDir({
      'moon.mod': 'name = "demo/app"\nsource = "src"\n',
      'src/moon.pkg': 'pkgtype(kind: "foreign_library")\n',
      'external/moon.mod': 'name = "demo/external"\nsource = "src"\n',
      'external/src/extra/moon.pkg': 'pkgtype(kind: "foreign_library")\n',
    })
    const project = new MoonProject({
      root: dir,
      options: normalizeOptions({ roots: ['.', './external'] }),
    })
    expect(project.modules.map((module) => module.name).toSorted()).toEqual([
      'demo/app',
      'demo/external',
    ])
    expect(project.getModule('demo/external')?.unit.root).toBe(path.join(dir, 'external'))
  })

  it('根模块 source="." 时不把成员模块的包算进根模块', () => {
    const dir = createProjectDir({
      'moon.work': 'members = [".", "./mod_b"]\n',
      'moon.mod': 'name = "demo/root"\n',
      'moon.pkg': 'pkgtype(kind: "foreign_library")\n',
      'mod_b/moon.mod': 'name = "demo/b"\nsource = "src"\n',
      'mod_b/src/foo/moon.pkg': 'pkgtype(kind: "foreign_library")\n',
    })
    const project = new MoonProject({ root: dir, options: normalizeOptions() })
    expect(
      project.getModule('demo/root')?.workspace.listPackages().map((pkg) => pkg.path),
    ).toEqual([''])
  })
})

describe('MoonProject 校验', () => {
  it('找不到 moon.work / moon.mod 时报错', () => {
    const dir = createProjectDir({})
    expect(() => new MoonProject({ root: dir, options: normalizeOptions() })).toThrow(
      /Could not find moon.work or moon.mod/,
    )
  })

  it('向上查找不越过仓库根', () => {
    const dir = createProjectDir({ '.git/HEAD': 'ref: refs/heads/main\n' })
    const child = path.join(dir, 'app')
    fs.mkdirSync(child)
    expect(() => new MoonProject({ root: child, options: normalizeOptions() })).toThrow(
      /Could not find moon.work or moon.mod/,
    )
  })

  it('moon.work 成员缺少 moon.mod 时报错', () => {
    const dir = createProjectDir({
      'moon.work': 'members = ["./missing"]\n',
      'moon.mod': 'name = "demo/root"\nsource = "src"\n',
      'src/moon.pkg': 'pkgtype(kind: "foreign_library")\n',
    })
    expect(() => new MoonProject({ root: dir, options: normalizeOptions() })).toThrow(
      /does not contain moon\.mod/,
    )
  })
})
